import type { Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { SFTPWrapper } from "ssh2";
import { PlatformAgentFileService, type AgentFileService } from "./files.js";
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
import { AgentJobManager } from "./jobs.js";
import type { AgentSessionRecorder } from "./recording.js";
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
async function closeMcpConnection() {
  await client?.close();
  client = undefined;
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
}
afterEach(async () => {
  vi.useRealTimers();
  await closeMcpConnection();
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
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const address = server!.address();
    if (!address || typeof address === "string")
      throw new Error("No listen address");
    const url = new URL(`http://127.0.0.1:${address.port}/agent/mcp`);
    client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      return { token, store, audit, url, client };
    } catch (error) {
      // Windows 分配的临时端口可能落入 Fetch 的限制范围。
      if (
        !(error instanceof TypeError) ||
        !(error.cause instanceof Error) ||
        error.cause.message !== "bad port"
      )
        throw error;
      await closeMcpConnection();
    }
  }
  throw new Error("无法为 MCP 测试分配 Fetch 可用的回环端口");
}

async function setupWriteLease() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const driver = new UnavailableSessionDriver();
  vi.spyOn(driver, "create").mockResolvedValue({
    runtimeId: "runtime",
    runtimeMode: "platform",
  });
  const driverWrite = vi.spyOn(driver, "write").mockResolvedValue();
  const recorder = {
    start: vi.fn(async () => undefined),
    recordInput: vi
      .fn<AgentSessionRecorder["recordInput"]>()
      .mockResolvedValue(undefined),
    recordOutput: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
  };
  const state = new MemoryAgentStateStore();
  const sessions = new AgentSessionBroker(state, driver, undefined, recorder);
  const actor: AgentPrincipal = {
    ...principal,
    scopes: ["sessions:create", "sessions:read", "sessions:write"],
  };
  const other = { ...actor, principalId: "key-2" };
  const session = await sessions.create(
    actor,
    {
      serverId: "server-1",
      cols: 120,
      rows: 30,
      pinned: false,
    },
    "create-write-session",
  );
  const attach = (writer = actor, takeover = false) =>
    sessions.attach(writer, session.id, "read-write", takeover, "attach", {});
  const attached = await attach();
  const write = (requestId: string, writer = actor, data = "input") =>
    sessions.write(
      writer,
      session.id,
      attached.attachmentId,
      attached.lease!.id,
      data,
      requestId,
    );
  const lease = async () =>
    (await sessions.status(actor, session.id)).writeLease;
  return {
    now,
    attach,
    attached,
    actor,
    other,
    write,
    lease,
    recorder,
    driverWrite,
    state,
  };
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

  it("上下文只推荐当前令牌可发现的 Jobs 工具", async () => {
    const { client, store } = await start();
    const context = () => client.callTool({ name: "cloudssh_context" });
    expect(JSON.stringify(await context())).toContain("cloudssh_jobs_execute");
    expect(JSON.stringify(await context())).toContain("cloudssh_jobs_status");

    store.records[0].scopes = ["sessions:read"];
    const { tools } = await client.listTools();
    expect(tools.some((tool) => tool.name.startsWith("cloudssh_jobs_"))).toBe(
      false,
    );
    expect(JSON.stringify(await context())).not.toContain("cloudssh_jobs_");
    expect(
      (
        await client.callTool({
          name: "cloudssh_jobs_status",
          arguments: {
            jobId: "job-1",
          },
        })
      ).isError,
    ).toBe(true);
  });

  it("通过 Jobs 查询输出和退出码，相同请求只执行一次", async () => {
    const run = vi.fn(async () => ({
      stdout: "output",
      stderr: "diagnostic",
      exitCode: 3,
    }));
    const jobs = new AgentJobManager(new MemoryAgentStateStore(), { run });
    try {
      const { client } = await start(undefined, principal, {
        ...services,
        jobs,
      });
      const args = {
        serverId: "server-1",
        command: "mock command",
        request_id: "retry-job",
      };
      const submit = (command = args.command) =>
        client.callTool({
          name: "cloudssh_jobs_execute",
          arguments: { ...args, command },
        });
      const first = await submit();
      expect(first.isError).not.toBe(true);
      const { job } = JSON.parse((first.content as { text: string }[])[0].text);
      const status = await client.callTool({
        name: "cloudssh_jobs_status",
        arguments: { jobId: job.id },
      });
      expect(
        JSON.parse((status.content as { text: string }[])[0].text),
      ).toMatchObject({
        job: {
          id: job.id,
          state: "FAILED",
          stdout: "output",
          stderr: "diagnostic",
          exitCode: 3,
        },
      });
      const retry = await submit();
      expect(
        JSON.parse((retry.content as { text: string }[])[0].text),
      ).toMatchObject({ job: { id: job.id } });
      expect(JSON.stringify(await submit("changed"))).toContain(
        "IDEMPOTENCY_CONFLICT",
      );
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await jobs.shutdown();
    }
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

  it("MCP 写租约在模型间隔三分钟后仍有效，读取与状态查询不会续写租约", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const state = new MemoryAgentStateStore();
    const driver = new UnavailableSessionDriver();
    vi.spyOn(driver, "create").mockResolvedValue({
      runtimeId: "runtime",
      runtimeMode: "platform",
    });
    const write = vi.spyOn(driver, "write").mockResolvedValue();
    const sessions = new AgentSessionBroker(state, driver);
    const actor: AgentPrincipal = {
      ...principal,
      scopes: ["sessions:create", "sessions:read", "sessions:write"],
    };
    const session = await sessions.create(
      actor,
      { serverId: "server-1", cols: 120, rows: 30, pinned: false },
      "create-lease-session",
    );
    const { client, store } = await start(undefined, actor, {
      ...services,
      sessions,
    });
    const attachArgs = {
      sessionId: session.id,
      mode: "read-write",
      takeover: true,
      request_id: "attach",
    };
    const attach = () =>
      client.callTool({
        name: "cloudssh_sessions_attach",
        arguments: attachArgs,
      });
    const result = await attach();
    expect(result.isError).not.toBe(true);
    const { attachmentId, lease } = JSON.parse(
      (result.content as { text: string }[])[0].text,
    );
    const sendInput = (request_id: string) =>
      client.callTool({
        name: "cloudssh_sessions_write",
        arguments: {
          sessionId: session.id,
          attachmentId,
          leaseId: lease.id,
          data: "input",
          request_id,
        },
      });

    vi.setSystemTime(now + 180_000);
    await sessions.cleanupExpiredSessions();
    expect((await sendInput("first")).isError).not.toBe(true);
    vi.setSystemTime(now + 360_000);
    await sessions.cleanupExpiredSessions();
    expect((await sendInput("second")).isError).not.toBe(true);

    vi.setSystemTime(now + 600_000);
    store.records[0].scopes = ["sessions:read"];
    expect(
      (
        await client.callTool({
          name: "cloudssh_sessions_read",
          arguments: { sessionId: session.id, attachmentId },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await client.callTool({
          name: "cloudssh_sessions_status",
          arguments: { sessionId: session.id },
        })
      ).isError,
    ).not.toBe(true);
    expect(JSON.stringify(await attach())).toContain("SCOPE_DENIED");
    expect((await sendInput("scope-revoked")).isError).toBe(true);

    store.records[0].scopes = actor.scopes;
    vi.setSystemTime(now + 660_000);
    expect(JSON.stringify(await sendInput("expired"))).toContain(
      "WRITE_LEASE_INVALID",
    );
    expect(JSON.stringify(await attach())).toContain(
      "ATTACHMENT_OUTCOME_EXPIRED",
    );
    expect(Date.parse(lease.expiresAt) - now).toBe(300_000);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("普通附着保留 30 秒租约且重放不会复活旧租约", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const driver = new UnavailableSessionDriver();
    vi.spyOn(driver, "create").mockResolvedValue({
      runtimeId: "runtime",
      runtimeMode: "platform",
    });
    const sessions = new AgentSessionBroker(
      new MemoryAgentStateStore(),
      driver,
    );
    const actor: AgentPrincipal = {
      ...principal,
      scopes: ["sessions:create", "sessions:read", "sessions:write"],
    };
    const session = await sessions.create(
      actor,
      { serverId: "server-1", cols: 120, rows: 30, pinned: false },
      "create-ordinary-session",
    );
    const attach = () =>
      sessions.attach(
        actor,
        session.id,
        "read-write",
        false,
        "ordinary-attach",
      );
    const attached = await attach();
    expect(Date.parse(attached.lease!.expiresAt) - now).toBe(30_000);
    vi.setSystemTime(now + 30_000);
    await expect(attach()).rejects.toMatchObject({
      code: "ATTACHMENT_OUTCOME_EXPIRED",
    });
  });

  it("有效期内重放读写附着只返回当前租约，原有到期时间不变", async () => {
    const { now, attach, attached, other } = await setupWriteLease();
    vi.setSystemTime(now + 240_000);
    await expect(attach()).resolves.toEqual(attached);
    await expect(attach(other)).rejects.toMatchObject({
      code: "WRITE_LEASE_HELD",
    });
    vi.setSystemTime(now + 300_000);
    await expect(attach()).rejects.toMatchObject({
      code: "ATTACHMENT_OUTCOME_EXPIRED",
    });
    await expect(attach(other)).resolves.toMatchObject({ mode: "read-write" });
  });

  it("录像失败的写入可用原请求重试，并且只有成功写入才续期", async () => {
    const { now, actor, other, write, lease, recorder, driverWrite } =
      await setupWriteLease();
    vi.setSystemTime(now + 240_000);
    await expect(write("first")).resolves.toEqual({
      accepted: true,
      duplicate: false,
    });
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(540_000);
    vi.setSystemTime(now + 480_000);
    recorder.recordInput.mockRejectedValueOnce(new Error("recording failed"));
    await expect(write("retry")).rejects.toMatchObject({
      code: "WRITE_NOT_DISPATCHED",
    });
    expect(driverWrite).toHaveBeenCalledTimes(1);
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(540_000);
    await expect(write("retry", actor, "different")).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    await expect(write("retry", other)).rejects.toMatchObject({
      code: "WRITE_LEASE_INVALID",
    });
    await expect(write("retry")).resolves.toEqual({
      accepted: true,
      duplicate: false,
    });
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(780_000);
    vi.setSystemTime(now + 600_000);
    await expect(write("retry")).resolves.toEqual({
      accepted: true,
      duplicate: true,
    });
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(780_000);
    expect(driverWrite).toHaveBeenCalledTimes(2);
  });

  it.each(["到期", "接管"])(
    "未下发的同键写入在租约%s后仍被拒绝",
    async (invalidate) => {
      const { now, attach, actor, other, write, recorder, driverWrite } =
        await setupWriteLease();
      vi.setSystemTime(now + 240_000);
      recorder.recordInput.mockRejectedValueOnce(new Error("recording failed"));
      await expect(write("retry")).rejects.toMatchObject({
        code: "WRITE_NOT_DISPATCHED",
      });
      if (invalidate === "接管") {
        await attach(other, true);
        await expect(attach(actor)).rejects.toMatchObject({
          code: "ATTACHMENT_OUTCOME_EXPIRED",
        });
      } else {
        vi.setSystemTime(now + 300_000);
      }
      await expect(write("retry")).rejects.toMatchObject({
        code: "WRITE_LEASE_INVALID",
      });
      expect(driverWrite).not.toHaveBeenCalled();
    },
  );

  it("在必要录像期间租约到期时不会调用驱动或续期", async () => {
    const { now, write, lease, recorder, driverWrite } =
      await setupWriteLease();
    vi.setSystemTime(now + 240_000);
    recorder.recordInput.mockImplementationOnce(async () => {
      vi.setSystemTime(now + 300_000);
    });
    await expect(write("expired")).rejects.toMatchObject({
      code: "WRITE_LEASE_INVALID",
    });
    expect(driverWrite).not.toHaveBeenCalled();
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(300_000);
  });

  it("驱动失败时保持结果未知，同键重试不会再次调用驱动", async () => {
    const { now, write, lease, driverWrite } = await setupWriteLease();
    vi.setSystemTime(now + 240_000);
    driverWrite.mockRejectedValueOnce(new Error("driver failed"));
    await expect(write("unknown")).rejects.toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
    });
    await expect(write("unknown")).rejects.toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
    });
    expect(driverWrite).toHaveBeenCalledTimes(1);
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(300_000);
  });

  it("驱动成功返回时若租约已到期，回放结果不会恢复租约或重复写入", async () => {
    const { now, write, lease, driverWrite } = await setupWriteLease();
    vi.setSystemTime(now + 240_000);
    driverWrite.mockImplementationOnce(async () => {
      vi.setSystemTime(now + 300_000);
    });
    await expect(write("accepted")).resolves.toEqual({
      accepted: true,
      duplicate: false,
    });
    await expect(write("accepted")).resolves.toEqual({
      accepted: true,
      duplicate: true,
    });
    await expect(write("new")).rejects.toMatchObject({
      code: "WRITE_LEASE_INVALID",
    });
    expect(driverWrite).toHaveBeenCalledTimes(1);
    expect(Date.parse((await lease())!.expiresAt) - now).toBe(300_000);
  });

  it("驱动已经接受输入但结果持久化失败时，明确告知已下发且拦截重发", async () => {
    const { now, write, driverWrite, state } = await setupWriteLease();
    vi.setSystemTime(now + 240_000);
    driverWrite.mockImplementationOnce(async () => {
      vi.spyOn(state, "update").mockRejectedValueOnce(
        new Error("result store failed"),
      );
    });
    await expect(write("dispatched")).rejects.toMatchObject({
      code: "WRITE_DISPATCHED_STATE_UNAVAILABLE",
    });
    await expect(write("dispatched")).rejects.toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
    });
    expect(driverWrite).toHaveBeenCalledTimes(1);
  });

  it("录像永久不可用时保留录像错误，不提示继续同键重试", async () => {
    const { write, recorder, driverWrite } = await setupWriteLease();
    recorder.recordInput.mockRejectedValue(
      new AgentApiError(
        503,
        "SESSION_RECORDING_UNAVAILABLE",
        "团队会话录像不可用",
      ),
    );
    await expect(write("recording-ended")).rejects.toMatchObject({
      code: "SESSION_RECORDING_UNAVAILABLE",
    });
    expect(driverWrite).not.toHaveBeenCalled();
  });

  it("下发标记写入但同步失败后，原键仍可安全重试", async () => {
    const { write, recorder, driverWrite, state } = await setupWriteLease();
    const update = state.update.bind(state);
    recorder.recordInput.mockImplementationOnce(async () => {
      vi.spyOn(state, "update").mockImplementationOnce(async (mutator) => {
        await update(mutator);
        throw new Error("sync failed after sidecar update");
      });
    });
    await expect(write("unsent")).rejects.toMatchObject({
      code: "WRITE_NOT_DISPATCHED",
    });
    expect(driverWrite).not.toHaveBeenCalled();
    await expect(write("unsent")).resolves.toEqual({
      accepted: true,
      duplicate: false,
    });
    expect(driverWrite).toHaveBeenCalledTimes(1);
  });

  it("下发前租约到期时，即使标记恢复失败也告知租约已失效", async () => {
    const { now, write, recorder, driverWrite, state } =
      await setupWriteLease();
    const update = state.update.bind(state);
    recorder.recordInput.mockImplementationOnce(async () => {
      vi.spyOn(state, "update")
        .mockImplementationOnce(async (mutator) => {
          const result = await update(mutator);
          vi.setSystemTime(now + 300_000);
          return result;
        })
        .mockRejectedValueOnce(new Error("reset failed"));
    });
    await expect(write("expired-during-save")).rejects.toMatchObject({
      code: "WRITE_LEASE_INVALID",
    });
    expect(driverWrite).not.toHaveBeenCalled();
  });

  it("长时间在途的写入记录在结果保存前保留，回放不会重复下发", async () => {
    const { now, write, driverWrite } = await setupWriteLease();
    driverWrite.mockImplementationOnce(async () => {
      vi.setSystemTime(now + 8 * 24 * 60 * 60_000);
    });
    await expect(write("slow-driver")).resolves.toEqual({
      accepted: true,
      duplicate: false,
    });
    await expect(write("slow-driver")).resolves.toEqual({
      accepted: true,
      duplicate: true,
    });
    expect(driverWrite).toHaveBeenCalledTimes(1);
  });

  it("MCP 自定义租约仅对读写附着有效，校验归属、互斥、接管和解除附着", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const driver = new UnavailableSessionDriver();
    vi.spyOn(driver, "create").mockResolvedValue({
      runtimeId: "runtime",
      runtimeMode: "platform",
    });
    const write = vi.spyOn(driver, "write").mockResolvedValue();
    const sessions = new AgentSessionBroker(
      new MemoryAgentStateStore(),
      driver,
    );
    const actor: AgentPrincipal = {
      ...principal,
      scopes: ["sessions:create", "sessions:read", "sessions:write"],
    };
    const session = await sessions.create(
      actor,
      { serverId: "server-1", cols: 120, rows: 30, pinned: false },
      "create-isolated-lease",
    );
    const { client, store } = await start(undefined, actor, {
      ...services,
      sessions,
    });
    const attach = (
      request_id: string,
      overrides: Record<string, unknown> = {},
    ) =>
      client.callTool({
        name: "cloudssh_sessions_attach",
        arguments: {
          sessionId: session.id,
          mode: "read-write",
          leaseTtlMs: 180_000,
          request_id,
          ...overrides,
        },
      });
    expect((await attach("too-long", { leaseTtlMs: 300_001 })).isError).toBe(
      true,
    );
    expect(
      JSON.stringify(await attach("read-only", { mode: "read-only" })),
    ).toContain("INVALID_WRITE_LEASE_TTL");
    const attached = await attach("holder");
    expect(attached.isError).not.toBe(true);
    const { attachmentId, lease } = JSON.parse(
      (attached.content as { text: string }[])[0].text,
    );
    expect(Date.parse(lease.expiresAt) - now).toBe(180_000);
    expect(
      JSON.stringify(await attach("holder", { leaseTtlMs: 240_000 })),
    ).toContain("IDEMPOTENCY_CONFLICT");

    const sendOldInput = (
      request_id: string,
      ids = { attachmentId, leaseId: lease.id },
    ) =>
      client.callTool({
        name: "cloudssh_sessions_write",
        arguments: { sessionId: session.id, ...ids, data: "input", request_id },
      });
    vi.setSystemTime(now + 120_000);
    const other = { ...actor, principalId: "key-2" };
    const firstPrincipalId = store.records[0].principalId;
    store.records[0].principalId = other.principalId;
    expect(JSON.stringify(await sendOldInput("wrong-principal"))).toContain(
      "WRITE_LEASE_INVALID",
    );
    expect(JSON.stringify(await attach("in-use"))).toContain(
      "WRITE_LEASE_HELD",
    );
    store.records[0].projectIds = ["other-project"];
    expect(JSON.stringify(await sendOldInput("wrong-project"))).toContain(
      "SESSION_NOT_FOUND",
    );
    store.records[0].projectIds = [actor.projectId];
    const takeover = await attach("takeover", { takeover: true });
    expect(takeover.isError).not.toBe(true);
    const current = JSON.parse(
      (takeover.content as { text: string }[])[0].text,
    );

    store.records[0].principalId = firstPrincipalId;
    expect(JSON.stringify(await sendOldInput("taken-over"))).toContain(
      "WRITE_LEASE_INVALID",
    );
    expect(JSON.stringify(await attach("holder"))).toContain(
      "ATTACHMENT_OUTCOME_EXPIRED",
    );

    store.records[0].principalId = other.principalId;
    await sessions.detach(other, session.id, current.attachmentId);
    expect(
      JSON.stringify(
        await sendOldInput("detached", {
          attachmentId: current.attachmentId,
          leaseId: current.lease.id,
        }),
      ),
    ).toContain("WRITE_LEASE_INVALID");
    expect(
      JSON.stringify(await attach("takeover", { takeover: true })),
    ).toContain("ATTACHMENT_OUTCOME_EXPIRED");
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ["ENOENT", "FILE_PATH_NOT_FOUND"],
    ["EACCES", "FILE_PERMISSION_DENIED"],
    ["ECONNRESET", "TOOL_FAILED"],
  ])(
    "目录读取在 MCP 返回层区分 %s 并隐藏原始错误",
    async (code, expectedCode) => {
      const rawDetail = "/private/path remote-secret";
      const failure = Object.assign(new Error(rawDetail), { code });
      const sftp = {
        opendir: (_path: string, callback: (error: Error) => void) =>
          callback(failure),
      } as unknown as SFTPWrapper;
      const files = new PlatformAgentFileService(
        {
          fileRequestProof: () => "unused",
          withSftp: async (_project, _server, operation) =>
            operation(sftp, new AbortController().signal),
        },
        new MemoryAgentStateStore(),
      );
      const { client } = await start(
        undefined,
        { ...principal, scopes: ["files:read"] },
        { ...services, files },
      );
      const result = await client.callTool({
        name: "cloudssh_files_list",
        arguments: { serverId: "server-1", path: "/private/path" },
      });
      expect(result.isError).toBe(true);
      expect(
        JSON.parse((result.content as { text: string }[])[0].text),
      ).toMatchObject({ code: expectedCode });
      expect(JSON.stringify(result)).not.toContain("/private/path");
      expect(JSON.stringify(result)).not.toContain("remote-secret");
    },
  );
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
