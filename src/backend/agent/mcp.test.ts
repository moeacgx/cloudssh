import type { Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AgentFileService } from "./files.js";
import { McpFileTransfers, MCP_FILE_LIMITS } from "./mcp-files.js";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpRouter, type McpInvocation } from "./mcp.js";
import { createMcpTools, type McpServices } from "./mcp-tools.js";
import {
  createAgentAuthMiddleware,
  hashAgentToken,
  MemoryAgentCredentialStore,
} from "./auth.js";
import type { AgentPrincipal } from "./types.js";
import { AgentApiError } from "./errors.js";
import { AgentSessionBroker } from "./broker.js";
import { MemoryAgentStateStore } from "./store.js";
import { UnavailableSessionDriver } from "./drivers.js";

const principal: AgentPrincipal = {
  principalId: "key-1",
  serviceAccountId: "account-1",
  projectId: "project-1",
  name: "Test key",
  scopes: ["jobs:execute"],
  serverIds: ["server-1"],
  maxConcurrentSessions: 1,
};
const createJob = vi.fn(async () => ({
  id: "job-1",
  projectId: "project-1",
  state: "queued",
}));
const services = {
  servers: { list: async () => [{ id: "server-1" }] },
  jobs: { create: createJob },
  sessions: {},
} as unknown as McpServices;
let server: Server | undefined;
let client: Client | undefined;
const transferManagers: McpFileTransfers[] = [];
afterEach(async () => {
  await client?.close();
  client = undefined;
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  for (const manager of transferManagers.splice(0)) await manager.close();
  vi.clearAllMocks();
  createJob.mockReset().mockResolvedValue({
    id: "job-1",
    projectId: "project-1",
    state: "queued",
  });
});

async function start(
  record?: (entry: McpInvocation) => Promise<void>,
  activePrincipal = principal,
  activeServices = services,
) {
  const token = "cssh_test_token_for_mcp_protocol_integration";
  const hashed = await hashAgentToken(token);
  const store = new MemoryAgentCredentialStore([
    {
      ...activePrincipal,
      id: "key-1",
      tokenPrefix: token.slice(0, 13),
      tokenHash: hashed.hash,
      tokenSalt: hashed.salt,
      active: true,
    },
  ]);
  const audit: McpInvocation[] = [];
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(
    "/agent/mcp",
    createMcpRouter(
      activeServices,
      createAgentAuthMiddleware(store),
      async (entry) => {
        await record?.(entry);
        audit.push(entry);
      },
    ),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server!.address();
  if (!address || typeof address === "string")
    throw new Error("No listen address");
  const url = new URL(`http://127.0.0.1:${address.port}/agent/mcp`);
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return { token, store, audit, url, client };
}

describe("CloudSSH HTTP MCP", () => {
  it("documents write constraints on mkdir and upload", () => {
    const tools = createMcpTools(services, principal);
    for (const name of ["cloudssh_files_mkdir", "cloudssh_files_upload"]) {
      const description = tools.find((tool) => tool.name === name)?.description;
      expect(description, name).toContain("writable by the connected SSH user");
      expect(description, name).toContain("reuse the same request_id");
      expect(description, name).toContain("OUTCOME_UNKNOWN");
      expect(description, name).toContain("never retry with a new request_id");
    }
  });
  it("rejects unavailable file service before using an existing transfer manager", async () => {
    const upload = vi.fn().mockResolvedValue({ complete: false });
    const download = vi.fn().mockResolvedValue({ eof: true });
    const { client, audit } = await start(
      undefined,
      { ...principal, scopes: ["files:read", "files:write"] },
      {
        ...services,
        files: undefined,
        transfers: { upload, download } as unknown as McpFileTransfers,
      },
    );
    const args = {
      serverId: "server-1",
      path: "/tmp/file",
      request_id: "unavailable",
      size: 0,
      sha256: createHash("sha256").digest("hex"),
      offset: 0,
      dataBase64: "",
    };
    for (const finalize of [false, true]) {
      const result = await client.callTool({
        name: "cloudssh_files_upload",
        arguments: { ...args, finalize },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("FILE_SERVICE_UNAVAILABLE");
    }
    const result = await client.callTool({
      name: "cloudssh_files_download",
      arguments: { serverId: args.serverId, path: args.path },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("FILE_SERVICE_UNAVAILABLE");
    expect(upload).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(
      audit
        .filter((entry) => entry.stage === "completed")
        .every(
          (entry) =>
            !entry.operationCommitted &&
            entry.code === "FILE_SERVICE_UNAVAILABLE",
        ),
    ).toBe(true);
  });
  it("roundtrips maximum-size binary chunks through real SDK requests without leaking content into audit", async () => {
    const bytes = randomBytes(MCP_FILE_LIMITS.chunkBytes + 11);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let stored = Buffer.alloc(0);
    const upload = vi.fn<AgentFileService["upload"]>(
      async (_p, serverId, path, source, _id, _signal, committed) => {
        const chunks: Buffer[] = [];
        for await (const chunk of Buffer.isBuffer(source)
          ? Readable.from([source])
          : source.openStream())
          chunks.push(Buffer.from(chunk));
        stored = Buffer.concat(chunks);
        committed?.();
        return { serverId, path, size: stored.length };
      },
    );
    const download: AgentFileService["download"] = async (
      _p,
      serverId,
      path,
      open,
    ) => {
      const info = { serverId, path, size: stored.length };
      await pipeline(Readable.from([stored]), open(info));
      return info;
    };
    const files = { upload, download } as unknown as AgentFileService;
    const transfers = new McpFileTransfers(files);
    transferManagers.push(transfers);
    const { client, audit } = await start(
      undefined,
      { ...principal, scopes: ["files:read", "files:write"] },
      { ...services, files, transfers },
    );
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).not.toBe(true);
      return JSON.parse((response.content as { text: string }[])[0].text);
    };
    const target = { serverId: "server-1", path: "/private/binary.dat" };
    const common = {
      ...target,
      request_id: "binary-http",
      size: bytes.length,
      sha256,
    };
    const first = await call("cloudssh_files_upload", {
      ...common,
      offset: 0,
      dataBase64: bytes
        .subarray(0, MCP_FILE_LIMITS.chunkBytes)
        .toString("base64"),
    });
    expect(first.nextOffset).toBe(MCP_FILE_LIMITS.chunkBytes);
    expect(audit.at(-1)).toMatchObject({
      success: true,
      operationCommitted: false,
    });
    const lastArgs = {
      ...common,
      offset: first.nextOffset,
      dataBase64: bytes.subarray(first.nextOffset).toString("base64"),
      finalize: true,
    };
    expect(await call("cloudssh_files_upload", lastArgs)).toMatchObject({
      complete: true,
    });
    await call("cloudssh_files_upload", lastArgs);
    expect(upload).toHaveBeenCalledTimes(1);
    const firstRead = await call("cloudssh_files_download", target);
    const lastRead = await call("cloudssh_files_download", {
      ...target,
      transferId: firstRead.transferId,
      offset: firstRead.nextOffset,
    });
    expect(lastRead).toMatchObject({ eof: true, sha256, size: bytes.length });
    expect(
      Buffer.concat([
        Buffer.from(firstRead.dataBase64, "base64"),
        Buffer.from(lastRead.dataBase64, "base64"),
      ]),
    ).toEqual(bytes);
    const history = JSON.stringify(audit);
    expect(history).not.toContain(target.path);
    expect(history).not.toContain(sha256);
    expect(history).not.toContain(lastArgs.dataBase64);
    expect(
      audit.some(
        (entry) =>
          entry.tool === "cloudssh_files_upload" && entry.operationCommitted,
      ),
    ).toBe(true);
    expect(audit.every((entry) => entry.projectId === "project-1")).toBe(true);
  });
  it("does not stage or dispatch an upload when audit is unavailable", async () => {
    const upload = vi.fn();
    const { client } = await start(
      async () => {
        throw new Error("audit unavailable");
      },
      { ...principal, scopes: ["files:write"] },
      { ...services, transfers: { upload } as unknown as McpFileTransfers },
    );
    const result = await client.callTool({
      name: "cloudssh_files_upload",
      arguments: {
        serverId: "server-1",
        path: "/tmp/file",
        request_id: "fail-closed",
        size: 0,
        sha256: createHash("sha256").digest("hex"),
        offset: 0,
        dataBase64: "",
        finalize: true,
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("AUDIT_UNAVAILABLE");
    expect(upload).not.toHaveBeenCalled();
  });
  it("exposes binary transfer tools only for their authorized scopes", async () => {
    const { client } = await start(undefined, {
      ...principal,
      scopes: ["files:read", "files:write"],
    });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("cloudssh_files_upload");
    expect(names).toContain("cloudssh_files_download");
  });
  it("审计不可用时不下发操作", async () => {
    const { client } = await start(async () => {
      throw new Error("disk full");
    });
    const result = await client.callTool({
      name: "cloudssh_jobs_execute",
      arguments: {
        serverId: "server-1",
        command: "id",
        request_id: "audit-failure",
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("AUDIT_UNAVAILABLE");
    expect(createJob).not.toHaveBeenCalled();
  });
  it("完成审计失败时仍返回已经执行成功的结果", async () => {
    const { client, audit } = await start(async (entry) => {
      if (entry.success) throw new Error("disk full after execution");
    });
    const result = await client.callTool({
      name: "cloudssh_jobs_execute",
      arguments: {
        serverId: "server-1",
        command: "id",
        request_id: "completion-failure",
      },
    });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain("job-1");
    expect(createJob).toHaveBeenCalledTimes(1);
    expect(audit.at(-1)).toMatchObject({
      stage: "dispatched",
      code: "OUTCOME_UNKNOWN",
    });
  });
  it("negotiates with the real SDK, filters tools and records metadata only", async () => {
    const { client, audit } = await start();
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("cloudssh_jobs_execute");
    expect(listed.tools.map((t) => t.name)).not.toContain(
      "cloudssh_files_delete",
    );
    const result = await client.callTool({
      name: "cloudssh_jobs_execute",
      arguments: {
        serverId: "server-1",
        command: "echo private-command",
        request_id: "retry-1",
      },
    });
    expect(result.isError).not.toBe(true);
    expect(createJob).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: "key-1" }),
      expect.objectContaining({ timeoutMs: 30000 }),
      "retry-1",
    );
    expect(audit).toEqual([
      expect.objectContaining({ stage: "intent", operationDispatched: false }),
      expect.objectContaining({
        stage: "dispatched",
        operationDispatched: true,
      }),
      expect.objectContaining({
        tool: "cloudssh_jobs_execute",
        projectId: "project-1",
        success: true,
      }),
    ]);
    expect(JSON.stringify(audit)).not.toContain("private-command");
  });
  it("rejects missing request IDs and inaccessible tools without running commands", async () => {
    const { client } = await start();
    expect(
      (
        await client.callTool({
          name: "cloudssh_jobs_execute",
          arguments: { serverId: "server-1", command: "id" },
        })
      ).isError,
    ).toBe(true);
    expect(
      (await client.callTool({ name: "cloudssh_files_delete", arguments: {} }))
        .isError,
    ).toBe(true);
    expect(createJob).not.toHaveBeenCalled();
  });
  it("reauthenticates every request after revocation and expiry", async () => {
    const { client, store } = await start();
    store.records[0].active = false;
    await expect(client.listTools()).rejects.toThrow();
    store.records[0].active = true;
    store.records[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(client.listTools()).rejects.toThrow();
  });
  it("rejects missing tokens and foreign browser origins", async () => {
    const { url, token } = await start();
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    expect(
      (
        await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: "https://foreign.test",
          },
        })
      ).status,
    ).toBe(403);
  });
  it("enforces scope checks even outside protocol registration", async () => {
    const tool = createMcpTools(services, principal).find(
      (t) => t.name === "cloudssh_files_delete",
    )!;
    await expect(
      tool.execute({ serverId: "server-1", path: "/x", request_id: "r" }),
    ).rejects.toMatchObject({ code: "SCOPE_DENIED" });
  });
  it("propagates service authorization failures and audits errors without arguments", async () => {
    const { client, audit } = await start();
    createJob.mockRejectedValueOnce(
      new AgentApiError(403, "SERVER_DENIED", "Not authorized") as never,
    );
    expect(
      (
        await client.callTool({
          name: "cloudssh_jobs_execute",
          arguments: {
            serverId: "other-project-server",
            command: "id",
            request_id: "r",
          },
        })
      ).isError,
    ).toBe(true);
    expect(audit.at(-1)).toMatchObject({
      success: false,
      code: "SERVER_DENIED",
      projectId: null,
    });
    expect(createJob).not.toHaveBeenCalled();
  });
  it("已授权操作失败时保留目标项目归属", async () => {
    const { client, audit } = await start();
    createJob.mockRejectedValueOnce(
      new AgentApiError(429, "JOB_LIMIT_REACHED", "limit") as never,
    );
    await client.callTool({
      name: "cloudssh_jobs_execute",
      arguments: {
        serverId: "server-1",
        command: "id",
        request_id: "failed-operation",
      },
    });
    expect(audit.at(-1)).toMatchObject({
      success: false,
      code: "JOB_LIMIT_REACHED",
      projectId: "project-1",
    });
  });
  it("下发前的第二次持久化失败也不能执行操作", async () => {
    const { client, audit } = await start(async (entry) => {
      if (entry.stage === "dispatched") throw new Error("disk full");
    });
    const result = await client.callTool({
      name: "cloudssh_jobs_execute",
      arguments: {
        serverId: "server-1",
        command: "id",
        request_id: "dispatch-audit-failure",
      },
    });
    expect(JSON.stringify(result)).toContain("AUDIT_UNAVAILABLE");
    expect(createJob).not.toHaveBeenCalled();
    expect(audit).toHaveLength(1);
  });
  it("会话读取及仅写权限的失败调用均记入目标项目，越权目标不泄露项目", async () => {
    const state = new MemoryAgentStateStore();
    const driver = new UnavailableSessionDriver();
    vi.spyOn(driver, "create").mockResolvedValue({
      runtimeId: "runtime",
      runtimeMode: "platform",
    });
    vi.spyOn(driver, "write").mockResolvedValue();
    const sessions = new AgentSessionBroker(state, driver);
    const sessionPrincipal: AgentPrincipal = {
      ...principal,
      scopes: ["sessions:create", "sessions:read", "sessions:write"],
      projectIds: ["project-1", "project-2"],
      serverProjectIds: { "server-1": "project-2" },
    };
    const session = await sessions.create(
      sessionPrincipal,
      { serverId: "server-1", cols: 120, rows: 30, pinned: false },
      "create-session",
    );
    const { client, audit, store } = await start(undefined, sessionPrincipal, {
      ...services,
      sessions,
    });
    const read = await client.callTool({
      name: "cloudssh_sessions_read",
      arguments: { sessionId: session.id },
    });
    expect(read.isError).not.toBe(true);
    expect(audit.at(-1)).toMatchObject({
      projectId: "project-2",
      success: true,
    });
    const attached = await sessions.attach(
      sessionPrincipal,
      session.id,
      "read-write",
      false,
      "attach-session",
    );
    store.records[0].scopes = ["sessions:write"];
    const write = await client.callTool({
      name: "cloudssh_sessions_write",
      arguments: {
        sessionId: session.id,
        attachmentId: attached.attachmentId,
        leaseId: attached.lease!.id,
        data: "id\n",
        request_id: "write-ok",
      },
    });
    expect(write.isError).not.toBe(true);
    expect(audit.at(-1)).toMatchObject({
      projectId: "project-2",
      success: true,
    });
    const retry = await client.callTool({
      name: "cloudssh_sessions_write",
      arguments: {
        sessionId: session.id,
        attachmentId: attached.attachmentId,
        leaseId: attached.lease!.id,
        data: "id\n",
        request_id: "write-ok",
      },
    });
    expect(retry.isError).not.toBe(true);
    expect(driver.write).toHaveBeenCalledTimes(1);
    await client.callTool({
      name: "cloudssh_sessions_write",
      arguments: {
        sessionId: session.id,
        attachmentId: "bad",
        leaseId: "bad",
        data: "id\n",
        request_id: "write-fails",
      },
    });
    expect(audit.at(-1)).toMatchObject({
      projectId: "project-2",
      code: "WRITE_LEASE_INVALID",
      success: false,
    });
    store.records[0].projectIds = ["project-1"];
    await client.callTool({
      name: "cloudssh_sessions_write",
      arguments: {
        sessionId: session.id,
        attachmentId: "bad",
        leaseId: "bad",
        data: "id\n",
        request_id: "denied",
      },
    });
    expect(audit.at(-1)).toMatchObject({
      projectId: null,
      code: "SESSION_NOT_FOUND",
      operationDispatched: false,
    });
  });
  it("文件操作提交后报错时保留提交标志并明确告知结果不确定", async () => {
    const files = {
      delete: vi.fn(
        async (_p, _server, _path, _recursive, _key, _signal, onCommitted) => {
          onCommitted();
          throw new Error("result persistence failed");
        },
      ),
    } as unknown as McpServices["files"];
    const { client, audit } = await start(
      undefined,
      { ...principal, scopes: ["files:write"] },
      { ...services, files },
    );
    const result = await client.callTool({
      name: "cloudssh_files_delete",
      arguments: {
        serverId: "server-1",
        path: "/tmp/example",
        request_id: "delete-committed",
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("操作已经提交");
    expect(audit.at(-1)).toMatchObject({
      projectId: "project-1",
      operationDispatched: true,
      operationCommitted: true,
      code: "OUTCOME_UNKNOWN",
    });
  });
});
