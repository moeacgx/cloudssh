import Database from "better-sqlite3";
import express from "express";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedRequest } from "../../types/index.js";
import { ensureControlPlaneSchema } from "../control-plane/schema-migration.js";
import {
  AgentTokenAdminRepository,
  createAgentTokenAdminRouter,
} from "./token-admin.js";
import {
  createAgentAuthMiddleware,
  SqliteAgentCredentialStore,
} from "./auth.js";
import { createMcpAdminRouter, McpHistory } from "./mcp-admin.js";
import { mcpToolCatalog, type McpServices } from "./mcp-tools.js";
import type { AgentPrincipal } from "./types.js";
import { createMcpRouter } from "./mcp.js";
import { AgentSecurityStore } from "./security-store.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

let sqlite: Database.Database;
let server: Server | undefined;
beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, totp_enabled INTEGER DEFAULT 1);
    CREATE TABLE webauthn_credentials (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, user_id TEXT, folder TEXT);
    INSERT INTO users (id, username) VALUES ('owner', 'Owner'), ('other', 'Other');`);
  ensureControlPlaneSchema(sqlite);
  sqlite.exec(`INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team', 'Team', 'team', 'owner');
    INSERT INTO projects (id, team_id, owner_user_id, kind, name, slug) VALUES
      ('p1', 'team', 'owner', 'team', 'One', 'one'), ('p2', 'team', 'owner', 'team', 'Two', 'two');`);
});
afterEach(async () => {
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  sqlite.close();
});
const input = {
  createdBy: "owner",
  name: "Key",
  scopes: ["sessions:read"] as const,
  accessMode: "selected" as const,
  projectIds: ["p1", "p2"],
  maxConcurrentSessions: 1,
  expiresAt: null,
};
async function key() {
  return (await new AgentTokenAdminRepository(sqlite).createToken({
    ...input,
    scopes: [...input.scopes],
  }))!;
}

describe("MCP key and history management", () => {
  it.each(["selected", "all"] as const)(
    "重复执行启动迁移后，%s 模式的 MCP 密钥及其作用域保持有效",
    async (accessMode) => {
      const created = (await new AgentTokenAdminRepository(sqlite).createToken({
        ...input,
        accessMode,
        scopes: ["sessions:read", "files:read"],
      }))!;
      const credentials = new SqliteAgentCredentialStore(
        sqlite,
        undefined,
        async () => input.projectIds,
      );
      const before = await credentials.findActiveByPrefix(created.tokenPrefix);
      expect(before).toEqual([
        expect.objectContaining({
          id: created.id,
          projectIds: input.projectIds,
          scopes: ["sessions:read", "files:read"],
        }),
      ]);

      ensureControlPlaneSchema(sqlite);
      ensureControlPlaneSchema(sqlite);

      expect(await credentials.findActiveByPrefix(created.tokenPrefix)).toEqual(
        before,
      );
    },
  );

  it("删除来源项目及密钥后仍保留所有者和管理员的历史访问", async () => {
    sqlite.pragma("foreign_keys = ON");
    const created = await key();
    const history = new McpHistory(sqlite);
    await history.record({
      tokenId: created.id,
      tool: "cloudssh_context",
      projectId: "p2",
      success: true,
      durationMs: 1,
      code: null,
    });
    sqlite.prepare("DELETE FROM projects WHERE id = ?").run("p1");
    expect(
      sqlite
        .prepare("SELECT id FROM agent_access_tokens WHERE id = ?")
        .get(created.id),
    ).toBeUndefined();
    const filters = { page: 1, tool: "", tokenId: "", status: "" };
    expect(history.list("owner", false, filters)).toMatchObject({
      total: 1,
      isInstanceAdmin: false,
      records: [
        expect.objectContaining({
          tokenName: "Key",
          projectId: "p2",
          owner: {
            userId: "owner",
            username: "Owner",
            isCurrentUser: true,
          },
        }),
      ],
    });
    expect(history.list("other", true, filters).records[0]).toMatchObject({
      owner: { userId: "owner", username: "Owner", isCurrentUser: false },
    });
    expect(history.list("other", false, filters).total).toBe(0);
    expect(history.list("other", true, filters).total).toBe(1);
  });
  it("高频认证仅按分钟更新使用时间", async () => {
    const created = await key();
    const save = vi.fn();
    const store = new SqliteAgentCredentialStore(sqlite, save, async () => [
      "p1",
      "p2",
    ]);
    const now = Date.now();
    for (let i = 0; i < 100; i++)
      await store.touch(created.id, new Date(now + i * 100).toISOString());
    expect(save).toHaveBeenCalledTimes(1);
    await store.touch(created.id, new Date(now + 60000).toISOString());
    expect(save).toHaveBeenCalledTimes(2);
  });
  it("使用时间的合并保存与权限扩展的强制保存独立", async () => {
    const created = await new AgentTokenAdminRepository(sqlite).createToken({
      ...input,
      accessMode: "all",
      projectIds: ["p1"],
      scopes: [...input.scopes],
    });
    const securitySave = vi.fn();
    const usageSave = vi.fn();
    const store = new SqliteAgentCredentialStore(
      sqlite,
      securitySave,
      async () => ["p1", "p2"],
      usageSave,
    );
    for (let i = 0; i < 10; i++) {
      await store.findActiveByPrefix(created!.tokenPrefix);
      await store.touch(created!.id, new Date().toISOString());
    }
    expect(securitySave).toHaveBeenCalledTimes(1);
    expect(usageSave).toHaveBeenCalledTimes(1);
  });
  it("启动迁移后原密钥仍可轮询 MCP 且不会触发主数据库强制保存", async () => {
    const created = (await new AgentTokenAdminRepository(sqlite).createToken({
      ...input,
      scopes: ["jobs:execute"],
    }))!;
    ensureControlPlaneSchema(sqlite);
    const securitySave = vi.fn();
    const usageSave = vi.fn();
    const credentials = new SqliteAgentCredentialStore(
      sqlite,
      securitySave,
      async () => ["p1", "p2"],
      usageSave,
    );
    const security = new AgentSecurityStore(":memory:");
    const history = security.createMcpHistory(sqlite);
    const app = express();
    app.use(express.json());
    app.use(
      "/mcp",
      createMcpRouter(
        {
          jobs: { status: async () => ({ id: "job", projectId: "p2" }) },
        } as unknown as McpServices,
        createAgentAuthMiddleware(credentials),
        (entry) => history.record(entry),
      ),
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const address = server!.address();
    if (!address || typeof address === "string")
      throw new Error("No listen address");
    const client = new Client({ name: "poll-test", version: "1.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${address.port}/mcp`),
          {
            requestInit: {
              headers: { Authorization: `Bearer ${created.token}` },
            },
          },
        ),
      );
      for (let i = 0; i < 10; i++) {
        expect(
          (
            await client.callTool({
              name: "cloudssh_jobs_status",
              arguments: { jobId: "job" },
            })
          ).isError,
        ).not.toBe(true);
      }
      expect(securitySave).not.toHaveBeenCalled();
      expect(usageSave).toHaveBeenCalledTimes(1);
      expect(
        history.list("owner", false, {
          page: 1,
          tool: "",
          tokenId: "",
          status: "",
        }),
      ).toMatchObject({
        total: 10,
        records: expect.arrayContaining([
          expect.objectContaining({ projectId: "p2" }),
        ]),
      });
    } finally {
      await client.close();
      security.close();
    }
  });
  it("历史密钥名称与归属不随当前记录修改", async () => {
    const created = await key();
    const history = new McpHistory(sqlite);
    const entry = {
      id: "fixed-invocation",
      tokenId: created.id,
      tool: "cloudssh_context",
      projectId: "p1",
      success: false,
      durationMs: 0,
      code: "PENDING",
    };
    await history.record({ ...entry, stage: "intent" });
    sqlite
      .prepare(
        "UPDATE agent_access_tokens SET name = ?, created_by_user_id = ? WHERE id = ?",
      )
      .run("Renamed", "other", created.id);
    await history.record({
      ...entry,
      stage: "completed",
      success: true,
      code: null,
    });
    const filters = { page: 1, tool: "", tokenId: "", status: "" };
    expect(history.list("owner", false, filters)).toMatchObject({
      total: 1,
      records: [expect.objectContaining({ tokenName: "Key" })],
    });
    expect(history.list("other", false, filters).total).toBe(0);
  });
  it("stores only a hash, restricts keys to owners and checks current project grants", async () => {
    const created = await key();
    const repository = new AgentTokenAdminRepository(sqlite);
    const other = {
      userId: "other",
      manageableProjectIds: ["p1"],
      isInstanceAdmin: false,
    };
    expect(await repository.listTokens(other)).toEqual([]);
    expect(
      await repository.revokeToken({ ...other, tokenId: created.id }),
    ).toBe(false);
    const list = await repository.listTokens({ ...other, userId: "owner" });
    expect(JSON.stringify(list)).not.toContain(created.token);
    expect(list[0].projectIds).toEqual(["p1", "p2"]);
    expect(list[0].owner).toEqual({
      userId: "owner",
      username: "Owner",
      isCurrentUser: true,
    });
    const adminList = await repository.listTokens({
      ...other,
      isInstanceAdmin: true,
    });
    expect(adminList[0].owner).toEqual({
      userId: "owner",
      username: "Owner",
      isCurrentUser: false,
    });
    const store = new SqliteAgentCredentialStore(
      sqlite,
      undefined,
      async () => ["p2"],
    );
    expect(
      (await store.findActiveByPrefix(created.tokenPrefix))[0].projectIds,
    ).toEqual(["p2"]);
    expect(
      await repository.revokeToken({
        ...other,
        userId: "owner",
        tokenId: created.id,
      }),
    ).toBe(true);
    ensureControlPlaneSchema(sqlite);
    expect(await store.findActiveByPrefix(created.tokenPrefix)).toEqual([]);
  });
  it("filters and paginates history without exposing other owners or old events", async () => {
    const created = await key();
    const history = new McpHistory(sqlite);
    for (let i = 0; i < 27; i++)
      await history.record({
        tokenId: created.id,
        tool: "cloudssh_context",
        projectId: null,
        success: i % 2 === 0,
        durationMs: i,
        code: null,
      });
    const filters = { page: 1, tool: "", tokenId: "", status: "" };
    expect(history.list("owner", false, filters)).toMatchObject({
      total: 27,
      records: expect.any(Array),
    });
    expect(history.list("owner", false, filters).records).toHaveLength(25);
    expect(
      history.list("owner", false, { ...filters, page: 2 }).records,
    ).toHaveLength(2);
    expect(history.list("other", false, filters).total).toBe(0);
    expect(
      history.list("other", true, { ...filters, status: "success" }).total,
    ).toBe(14);
    expect(
      history.list("owner", false, { ...filters, tokenId: "absent" }).total,
    ).toBe(0);
    sqlite
      .prepare("UPDATE mcp_invocations SET created_at = ?")
      .run("2000-01-01T00:00:00.000Z");
    expect(history.list("owner", false, filters).total).toBe(0);
  });
  it("requires verified interactive sessions and recent MFA before creating a key", async () => {
    const auth = {
      userId: "owner",
      sessionId: "session",
      mfaVerifiedAt: undefined as number | undefined,
      apiKeyId: undefined as number | undefined,
    };
    const app = express();
    app.use(express.json());
    app.use(
      "/mcp",
      createMcpAdminRouter(
        {
          sqlite,
          authenticate: (req, _res, next) => {
            Object.assign(req as AuthenticatedRequest, auth);
            next();
          },
          listManageableProjects: async () => [{ id: "p1", name: "One" }],
          isInstanceAdmin: async () => false,
        },
        new McpHistory(sqlite),
        {} as McpServices,
      ),
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const address = server!.address();
    if (!address || typeof address === "string")
      throw new Error("No listen address");
    const url = `http://127.0.0.1:${address.port}/mcp/tokens`;
    const create = (projectIds = ["p1"]) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, projectIds }),
      });
    expect(await (await create()).json()).toMatchObject({
      code: "MFA_STEP_UP_REQUIRED",
    });
    auth.mfaVerifiedAt = Math.floor(Date.now() / 1000);
    expect((await create(["p2"])).status).toBe(400);
    const response = await create();
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      token: { token: expect.stringMatching(/^cssh_/) },
    });
    auth.apiKeyId = 1;
    expect((await fetch(url)).status).toBe(401);
  });

  describe("editing an existing key", () => {
    const state = {
      userId: "owner",
      manageable: [
        { id: "p1", name: "One" },
        { id: "p2", name: "Two" },
      ],
      isInstanceAdmin: false,
      mfaVerifiedAt: undefined as number | undefined,
    };
    let base = "";
    let security: AgentSecurityStore | undefined;

    async function start() {
      state.userId = "owner";
      state.isInstanceAdmin = false;
      state.mfaVerifiedAt = Math.floor(Date.now() / 1000);
      state.manageable = [
        { id: "p1", name: "One" },
        { id: "p2", name: "Two" },
      ];
      security = new AgentSecurityStore(":memory:");
      const history = security.createMcpHistory(sqlite);
      const credentials = new SqliteAgentCredentialStore(
        sqlite,
        undefined,
        async () => ["p1", "p2"],
      );
      const app = express();
      app.use(express.json());
      app.use(
        "/admin",
        createMcpAdminRouter(
          {
            sqlite,
            authenticate: (req, _res, next) => {
              Object.assign(req as AuthenticatedRequest, {
                userId: state.userId,
                sessionId: "session",
                mfaVerifiedAt: state.mfaVerifiedAt,
              });
              next();
            },
            listManageableProjects: async () => state.manageable,
            isInstanceAdmin: async () => state.isInstanceAdmin,
          },
          new McpHistory(sqlite),
          {} as McpServices,
        ),
      );
      app.use(
        "/mcp",
        createMcpRouter(
          {} as McpServices,
          createAgentAuthMiddleware(credentials),
          (entry) => history.record(entry),
        ),
      );
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
      });
      const address = server!.address();
      if (!address || typeof address === "string")
        throw new Error("No listen address");
      base = `http://127.0.0.1:${address.port}`;
    }
    afterEach(() => {
      security?.close();
      security = undefined;
    });

    const patch = (id: string, body: unknown) =>
      fetch(`${base}/admin/tokens/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    async function listedTools(secret: string) {
      const client = new Client({ name: "edit-test", version: "1.0" });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${secret}` } },
          }),
        );
        return (await client.listTools()).tools.map((tool) => tool.name).sort();
      } finally {
        await client.close();
      }
    }
    const credentialRow = (id: string) =>
      sqlite
        .prepare(
          `SELECT token_hash, token_salt, token_prefix, is_active, revoked_at,
                  project_id, service_account_id, created_by_user_id, created_at
             FROM agent_access_tokens WHERE id = ?`,
        )
        .get(id) as Record<string, unknown>;
    const scopesOf = (id: string) =>
      JSON.parse(
        (
          sqlite
            .prepare("SELECT scopes FROM agent_access_tokens WHERE id = ?")
            .get(id) as { scopes: string }
        ).scopes,
      ) as string[];

    it("grants a tool added after creation without rotating the secret", async () => {
      await start();
      const created = await key();
      const sibling = (await new AgentTokenAdminRepository(sqlite).createToken({
        ...input,
        name: "Sibling",
        scopes: ["files:read"],
      }))!;
      const history = security!.createMcpHistory(sqlite);
      await history.record({
        tokenId: created.id,
        tool: "cloudssh_context",
        projectId: "p1",
        success: true,
        durationMs: 1,
        code: null,
      });
      const before = credentialRow(created.id);
      const siblingBefore = credentialRow(sibling.id);
      const siblingScopes = scopesOf(sibling.id);
      const invocationsBefore = sqlite
        .prepare("SELECT COUNT(*) AS n FROM mcp_invocations")
        .get();

      const withoutJobs = await listedTools(created.token);
      expect(withoutJobs).toContain("cloudssh_sessions_list");
      expect(withoutJobs).not.toContain("cloudssh_jobs_execute");

      const response = await patch(created.id, {
        tools: [
          "cloudssh_sessions_list",
          "cloudssh_sessions_status",
          "cloudssh_jobs_execute",
        ],
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const body = await response.json();
      expect([...body.token.scopes].sort()).toEqual([
        "jobs:execute",
        "sessions:read",
      ]);
      // 响应与列表都不带密钥、哈希或盐。
      const serialized =
        JSON.stringify(body) +
        JSON.stringify(
          await new AgentTokenAdminRepository(sqlite).listTokens({
            userId: "owner",
            manageableProjectIds: ["p1", "p2"],
            isInstanceAdmin: false,
          }),
        );
      for (const forbidden of [
        created.token,
        before.token_hash as string,
        before.token_salt as string,
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
      expect(body.token).not.toHaveProperty("token");
      expect(body.token).not.toHaveProperty("tokenHash");

      // 密钥材料逐字段未变，原明文仍可鉴权并立即看到新工具。
      expect(credentialRow(created.id)).toEqual(before);
      const afterGrant = await listedTools(created.token);
      expect(afterGrant).toEqual(
        expect.arrayContaining([
          "cloudssh_jobs_cancel",
          "cloudssh_jobs_execute",
          "cloudssh_jobs_list",
          "cloudssh_jobs_status",
          "cloudssh_sessions_list",
        ]),
      );
      expect(afterGrant).not.toContain("cloudssh_files_list");

      // 取消 sessions:read 下的最后一个工具就移除该范围；jobs 工具仍在。
      const trimmed = await patch(created.id, {
        tools: ["cloudssh_jobs_status"],
      });
      expect(trimmed.status).toBe(200);
      expect(scopesOf(created.id)).toEqual(["jobs:execute"]);
      const afterTrim = await listedTools(created.token);
      expect(afterTrim).not.toContain("cloudssh_sessions_list");
      expect(afterTrim).toContain("cloudssh_jobs_execute");

      // 不删除令牌、不清审计、不改其他令牌。
      expect(credentialRow(created.id)).toEqual(before);
      expect(credentialRow(sibling.id)).toEqual(siblingBefore);
      expect(scopesOf(sibling.id)).toEqual(siblingScopes);
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_invocations").get(),
      ).toEqual(invocationsBefore);
    });

    it("rejects unknown scopes, tools and fields, and an empty selection", async () => {
      await start();
      const created = await key();
      const before = credentialRow(created.id);
      const scopesBefore = scopesOf(created.id);
      const cases: Array<[unknown, string]> = [
        [{ scopes: ["jobs:execute", "root:all"] }, "scopes 无效"],
        [{ scopes: [] }, "scopes 无效"],
        [{ tools: [] }, "scopes 无效"],
        [{ tools: ["cloudssh_context"] }, "scopes 无效"],
        [{ tools: ["cloudssh_nope"] }, "tools 包含未知工具"],
        [
          { tools: ["cloudssh_jobs_status"], scopes: ["jobs:execute"] },
          "scopes 与 tools 只能提供一个",
        ],
        [{ rotate: true }, "不支持修改 rotate"],
        [{ token: "cssh_forged" }, "不支持修改 token"],
        [{ tokenHash: "x" }, "不支持修改 tokenHash"],
        [{}, "没有可保存的修改"],
        [{ expiresAt: "2000-01-01T00:00:00.000Z" }, "expiresAt 必须是未来时间"],
        [{ maxConcurrentSessions: 0 }, "maxConcurrentSessions 无效"],
        [{ projectIds: ["unmanaged"] }, "projectIds 包含无权管理的项目"],
      ];
      for (const [body, message] of cases) {
        const response = await patch(created.id, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect((await response.json()).error).toBe(message);
      }
      expect(scopesOf(created.id)).toEqual(scopesBefore);
      expect(credentialRow(created.id)).toEqual(before);
      expect(await listedTools(created.token)).toContain(
        "cloudssh_sessions_list",
      );
    });

    it("keeps scopes outside the catalog when choosing tools", async () => {
      await start();
      const created = await key();
      sqlite
        .prepare("UPDATE agent_access_tokens SET scopes = ? WHERE id = ?")
        .run(JSON.stringify(["sessions:read", "servers:create"]), created.id);
      // servers:create 不在目录里，界面无法勾选，不能因此被悄悄移除。
      expect(
        (await patch(created.id, { tools: ["cloudssh_files_list"] })).status,
      ).toBe(200);
      expect([...scopesOf(created.id)].sort()).toEqual([
        "files:read",
        "servers:create",
      ]);
    });

    it("updates name, expiry, concurrency and projects but never the origin project", async () => {
      await start();
      const created = await key();
      const before = credentialRow(created.id);
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
      const renamed = await patch(created.id, {
        name: "Renamed",
        expiresAt,
        maxConcurrentSessions: 5,
        projectIds: ["p1"],
      });
      expect(renamed.status).toBe(200);
      expect((await renamed.json()).token).toMatchObject({
        name: "Renamed",
        expiresAt,
        maxConcurrentSessions: 5,
        projectIds: ["p1"],
        scopes: ["sessions:read"],
      });
      const grants = () =>
        sqlite
          .prepare(
            "SELECT project_id FROM agent_token_projects WHERE token_id = ? ORDER BY project_id",
          )
          .all(created.id);
      expect(grants()).toEqual([{ project_id: "p1" }]);
      expect(credentialRow(created.id)).toEqual(before);
      expect(
        (await patch(created.id, { projectIds: ["p1", "p2"] })).status,
      ).toBe(200);
      expect(grants()).toEqual([{ project_id: "p1" }, { project_id: "p2" }]);
      expect((await patch(created.id, { projectIds: ["p2"] })).status).toBe(
        400,
      );
      expect(grants()).toEqual([{ project_id: "p1" }, { project_id: "p2" }]);
      expect((await patch(created.id, { expiresAt: null })).status).toBe(200);
      expect(
        (
          sqlite
            .prepare("SELECT expires_at FROM agent_access_tokens WHERE id = ?")
            .get(created.id) as { expires_at: string | null }
        ).expires_at,
      ).toBeNull();
    });

    it("only lets creators edit: owner or instance admin, with recent MFA, never revoked keys", async () => {
      await start();
      const created = await key();
      state.mfaVerifiedAt = undefined;
      expect(
        await (await patch(created.id, { name: "x" })).json(),
      ).toMatchObject({ code: "MFA_STEP_UP_REQUIRED" });
      state.mfaVerifiedAt = Math.floor(Date.now() / 1000);

      state.userId = "other";
      expect((await patch(created.id, { name: "x" })).status).toBe(404);
      state.isInstanceAdmin = true;
      expect((await patch(created.id, { name: "By admin" })).status).toBe(200);
      state.isInstanceAdmin = false;
      state.manageable = [];
      expect((await patch(created.id, { name: "x" })).status).toBe(403);

      state.userId = "owner";
      state.manageable = [{ id: "p1", name: "One" }];
      expect((await patch("missing", { name: "x" })).status).toBe(404);
      await new AgentTokenAdminRepository(sqlite).revokeToken({
        tokenId: created.id,
        userId: "owner",
        manageableProjectIds: ["p1"],
        isInstanceAdmin: false,
      });
      expect((await patch(created.id, { name: "x" })).status).toBe(409);
      expect(
        (
          sqlite
            .prepare("SELECT name FROM agent_access_tokens WHERE id = ?")
            .get(created.id) as { name: string }
        ).name,
      ).toBe("By admin");
    });
  });

  it("grants a tool that only entered the catalog after the key was created", async () => {
    const catalogPrincipal: AgentPrincipal = {
      principalId: "catalog",
      serviceAccountId: "",
      projectId: "",
      name: "",
      scopes: [],
      serverIds: [],
      maxConcurrentSessions: 1,
    };
    const fullCatalog = mcpToolCatalog({} as McpServices, catalogPrincipal);
    // 1. 旧目录里还没有 jobs 工具，密钥就是在这样的目录下创建的。
    let catalog = fullCatalog.filter((tool) => tool.scope !== "jobs:execute");
    expect(catalog.map((tool) => tool.name)).not.toContain(
      "cloudssh_jobs_execute",
    );
    const security = new AgentSecurityStore(":memory:");
    const history = security.createMcpHistory(sqlite);
    const credentials = new SqliteAgentCredentialStore(
      sqlite,
      undefined,
      async () => ["p1", "p2"],
    );
    const app = express();
    app.use(express.json());
    app.use(
      "/admin",
      createAgentTokenAdminRouter(
        {
          sqlite,
          authenticate: (req, _res, next) => {
            Object.assign(req as AuthenticatedRequest, {
              userId: "owner",
              sessionId: "session",
              mfaVerifiedAt: Math.floor(Date.now() / 1000),
            });
            next();
          },
          listManageableProjects: async () => [
            { id: "p1", name: "One" },
            { id: "p2", name: "Two" },
          ],
          isInstanceAdmin: async () => false,
        },
        { toolCatalog: () => catalog },
      ),
    );
    app.use(
      "/mcp",
      createMcpRouter(
        {} as McpServices,
        createAgentAuthMiddleware(credentials),
        (entry) => history.record(entry),
      ),
    );
    let base = "";
    try {
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
      });
      const address = server!.address();
      if (!address || typeof address === "string")
        throw new Error("No listen address");
      base = `http://127.0.0.1:${address.port}`;
      const created = (await (
        await fetch(`${base}/admin/tokens`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Old catalog key",
            projectIds: ["p1", "p2"],
            scopes: ["sessions:read"],
            accessMode: "selected",
            maxConcurrentSessions: 1,
            expiresAt: null,
          }),
        })
      ).json()) as { token: { id: string; token: string } };
      const key = created.token;
      const listed = async () => {
        const client = new Client({ name: "new-tool", version: "1.0" });
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
              requestInit: {
                headers: { Authorization: `Bearer ${key.token}` },
              },
            }),
          );
          return (await client.listTools()).tools.map((tool) => tool.name);
        } finally {
          await client.close();
        }
      };
      expect(await listed()).not.toContain("cloudssh_jobs_execute");
      const before = sqlite
        .prepare(
          `SELECT token_hash, token_salt, token_prefix, is_active, revoked_at,
                  project_id, service_account_id, created_by_user_id, created_at
             FROM agent_access_tokens WHERE id = ?`,
        )
        .get(key.id);
      // 保存前 token_hash/salt 只是比对基准，不能出现在任何响应里。

      // 2. 新工具带着它的范围进入目录；3. 重新加载管理端编辑数据。
      catalog = fullCatalog;
      const reloaded = (await (await fetch(`${base}/admin/tokens`)).json()) as {
        tokens: Array<{ id: string; scopes: string[] }>;
      };
      expect(reloaded.tokens[0]).toMatchObject({
        id: key.id,
        scopes: ["sessions:read"],
      });
      expect(catalog).toContainEqual(
        expect.objectContaining({
          name: "cloudssh_jobs_execute",
          scope: "jobs:execute",
        }),
      );

      // 4. 勾选新工具并保存，只按工具名提交。
      const response = await fetch(`${base}/admin/tokens/${key.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tools: ["cloudssh_sessions_list", "cloudssh_jobs_execute"],
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect([...body.token.scopes].sort()).toEqual([
        "jobs:execute",
        "sessions:read",
      ]);

      // 5. 原密钥字段不变，明文仍能认证，新工具开始出现在 tools/list。
      expect(
        sqlite
          .prepare(
            `SELECT token_hash, token_salt, token_prefix, is_active,
                    revoked_at, project_id, service_account_id,
                    created_by_user_id, created_at
               FROM agent_access_tokens WHERE id = ?`,
          )
          .get(key.id),
      ).toEqual(before);
      const after = await listed();
      expect(after).toContain("cloudssh_jobs_execute");
      expect(after).toContain("cloudssh_sessions_list");
      const serialized =
        JSON.stringify(body) +
        JSON.stringify(reloaded) +
        JSON.stringify(catalog);
      for (const secret of [
        key.token,
        (before as { token_hash: string }).token_hash,
        (before as { token_salt: string }).token_salt,
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      security.close();
    }
  });
});
