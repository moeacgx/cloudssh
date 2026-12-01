import crypto from "crypto";
import type Database from "better-sqlite3";
import express, { type RequestHandler } from "express";
import type { AuthenticatedRequest } from "../../types/index.js";
import { createCurrentProjectRepository } from "../control-plane/factory.js";
import { AuthManager } from "../utils/auth-manager.js";
import { PermissionManager } from "../utils/permission-manager.js";
import { hashAgentToken } from "./auth.js";
import type { AgentScope } from "./types.js";

const ALLOWED_SCOPES = new Set<AgentScope>([
  "sessions:create",
  "sessions:read",
  "sessions:write",
  "sessions:close",
  "jobs:execute",
  "files:read",
  "files:write",
]);

export interface AgentTokenAdminDependencies {
  sqlite: Database.Database;
  authenticate: RequestHandler;
  listManageableProjects(
    userId: string,
  ): Promise<Array<{ id: string; name: string }>>;
  isInstanceAdmin(userId: string): Promise<boolean>;
  onWrite?: () => void | Promise<void>;
}

export function defaultAgentTokenAdminDependencies(
  sqlite: Database.Database,
  onWrite?: () => void | Promise<void>,
): AgentTokenAdminDependencies {
  return {
    sqlite,
    authenticate: AuthManager.getInstance().createAuthMiddleware(),
    listManageableProjects: async (userId) => {
      const instanceAdmin =
        await PermissionManager.getInstance().isAdmin(userId);
      const visible =
        await createCurrentProjectRepository().listVisibleProjects(
          userId,
          instanceAdmin,
        );
      return visible
        .filter(
          (project) =>
            instanceAdmin ||
            project.role === "instance_admin" ||
            project.role === "project_admin",
        )
        .map((project) => ({ id: project.id, name: project.name }));
    },
    isInstanceAdmin: (userId) =>
      PermissionManager.getInstance().isAdmin(userId),
    onWrite,
  };
}

export class AgentTokenAdminRepository {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly onWrite?: () => void | Promise<void>,
  ) {}

  async listTokens(input: {
    userId: string;
    manageableProjectIds: string[];
    isInstanceAdmin: boolean;
  }) {
    return this.queryTokens("(? = 1 OR token.created_by_user_id = ?)", [
      input.isInstanceAdmin ? 1 : 0,
      input.userId,
    ]).map((token) => ({
      ...token,
      owner: {
        ...token.owner,
        isCurrentUser: token.owner.userId === input.userId,
      },
    }));
  }

  /** 读取当前范围；Token 不存在时返回 null。 */
  currentScopes(tokenId: string): AgentScope[] | null {
    const row = this.sqlite
      .prepare("SELECT scopes FROM agent_access_tokens WHERE id = ?")
      .get(tokenId) as { scopes: string } | undefined;
    return row ? (JSON.parse(row.scopes) as AgentScope[]) : null;
  }

  private queryTokens(where: string, params: unknown[]) {
    const tokens = this.sqlite
      .prepare(
        `SELECT token.id, token.name, token.token_prefix AS tokenPrefix,
                token.project_id AS originProjectId, token.scopes, token.access_mode AS accessMode,
                token.max_concurrent_sessions AS maxConcurrentSessions,
                token.is_active AS isActive, token.expires_at AS expiresAt,
                token.last_used_at AS lastUsedAt, token.created_at AS createdAt,
                token.revoked_at AS revokedAt,
                token.created_by_user_id AS createdByUserId,
                owner.username AS ownerUsername,
                GROUP_CONCAT(DISTINCT grant_row.project_id) AS projectIds
           FROM agent_access_tokens token
           LEFT JOIN agent_token_projects grant_row ON grant_row.token_id = token.id
           LEFT JOIN users owner ON owner.id = token.created_by_user_id
          WHERE ${where}
          GROUP BY token.id
          ORDER BY token.created_at DESC`,
      )
      .all(...params) as Array<
      Record<string, unknown> & {
        scopes: string;
        accessMode: "all" | "selected";
        projectIds: string | null;
        createdByUserId: string | null;
        ownerUsername: string | null;
      }
    >;
    return tokens.map(
      ({ createdByUserId, ownerUsername, scopes, projectIds, ...token }) => ({
        ...token,
        scopes: JSON.parse(scopes) as AgentScope[],
        projectIds: projectIds ? projectIds.split(",") : [],
        owner: {
          userId: createdByUserId,
          username: ownerUsername,
        },
      }),
    );
  }

  async createToken(input: {
    createdBy: string;
    name: string;
    scopes: AgentScope[];
    accessMode: "all" | "selected";
    projectIds: string[];
    maxConcurrentSessions: number;
    expiresAt: string | null;
  }) {
    const uniqueProjectIds = [...new Set(input.projectIds)];
    if (uniqueProjectIds.length === 0) return null;

    const rawToken = `cssh_${crypto.randomBytes(32).toString("base64url")}`;
    const hashed = await hashAgentToken(rawToken);
    const id = crypto.randomUUID();
    const originProjectId = uniqueProjectIds[0];
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      // 会话和审计仍引用旧 service_account_id 外键，因此每个项目维护一个
      // 完全不可见的兼容身份。用户只创建、查看和撤销 Token。
      const serviceAccounts = new Map<string, string>();
      const createInternalIdentity = (projectId: string) => {
        const serviceAccountId = crypto.randomUUID();
        this.sqlite
          .prepare(
            `INSERT INTO service_accounts (
               id, project_id, name, description, created_by,
               is_active, created_at, updated_at
             ) VALUES (?, ?, ?, NULL, ?, 1, ?, ?)`,
          )
          .run(
            serviceAccountId,
            projectId,
            `__token__:${id}:${projectId}`,
            input.createdBy,
            now,
            now,
          );
        serviceAccounts.set(projectId, serviceAccountId);
        return serviceAccountId;
      };
      const originIdentity = createInternalIdentity(originProjectId);
      this.sqlite
        .prepare(
          `INSERT INTO agent_access_tokens (
             id, project_id, service_account_id, name, token_prefix,
             token_hash, token_salt, scopes, max_concurrent_sessions,
             access_mode, created_by_user_id, is_active, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          originProjectId,
          originIdentity,
          input.name,
          rawToken.slice(0, 13),
          hashed.hash,
          hashed.salt,
          JSON.stringify(input.scopes),
          input.maxConcurrentSessions,
          input.accessMode,
          input.createdBy,
          input.expiresAt,
          now,
        );
      const grant = this.sqlite.prepare(
        `INSERT INTO agent_token_projects
           (token_id, project_id, service_account_id, granted_by)
         VALUES (?, ?, ?, ?)`,
      );
      for (const projectId of uniqueProjectIds) {
        grant.run(
          id,
          projectId,
          serviceAccounts.get(projectId) ?? createInternalIdentity(projectId),
          input.createdBy,
        );
      }
    })();
    await this.onWrite?.();
    return {
      id,
      name: input.name,
      tokenPrefix: rawToken.slice(0, 13),
      token: rawToken,
      scopes: input.scopes,
      accessMode: input.accessMode,
      projectIds: uniqueProjectIds,
      maxConcurrentSessions: input.maxConcurrentSessions,
      expiresAt: input.expiresAt,
      createdAt: now,
    };
  }

  /**
   * 编辑已有 Token。只改名称、范围、过期时间、并发上限和项目授权；
   * 不触碰 token_hash / token_salt / token_prefix，因此 cssh_ 明文保持有效，
   * 也不会生成或返回任何密钥材料。返回 null 表示不存在或无权编辑。
   */
  async updateToken(input: {
    tokenId: string;
    userId: string;
    isInstanceAdmin: boolean;
    name?: string;
    scopes?: AgentScope[];
    expiresAt?: string | null;
    maxConcurrentSessions?: number;
    projectIds?: string[];
  }) {
    const current = this.sqlite
      .prepare(
        `SELECT id, project_id AS originProjectId, access_mode AS accessMode,
                created_by_user_id AS createdByUserId,
                is_active AS isActive, revoked_at AS revokedAt
           FROM agent_access_tokens WHERE id = ?`,
      )
      .get(input.tokenId) as
      | {
          id: string;
          originProjectId: string;
          accessMode: "all" | "selected";
          createdByUserId: string | null;
          isActive: number;
          revokedAt: string | null;
        }
      | undefined;
    if (
      !current ||
      !(input.isInstanceAdmin || current.createdByUserId === input.userId)
    ) {
      return null;
    }
    if (!current.isActive || current.revokedAt) {
      throw Object.assign(new Error("Token 已撤销，不能编辑"), {
        status: 409,
      });
    }
    const projectIds = input.projectIds
      ? [...new Set(input.projectIds)]
      : undefined;
    if (projectIds) {
      if (current.accessMode === "all") {
        throw Object.assign(
          new Error("该 Token 授权全部可管理项目，不能单独修改项目"),
          { status: 400 },
        );
      }
      if (!projectIds.includes(current.originProjectId)) {
        // 鉴权始终把来源项目视为已授权，移除它不会真正收回权限。
        throw Object.assign(new Error("不能移除 Token 的来源项目"), {
          status: 400,
        });
      }
    }

    const assignments: string[] = [];
    const values: unknown[] = [];
    if (input.name !== undefined) {
      assignments.push("name = ?");
      values.push(input.name);
    }
    if (input.scopes !== undefined) {
      assignments.push("scopes = ?");
      values.push(JSON.stringify(input.scopes));
    }
    if (input.expiresAt !== undefined) {
      assignments.push("expires_at = ?");
      values.push(input.expiresAt);
    }
    if (input.maxConcurrentSessions !== undefined) {
      assignments.push("max_concurrent_sessions = ?");
      values.push(input.maxConcurrentSessions);
    }

    this.sqlite.transaction(() => {
      if (assignments.length > 0) {
        this.sqlite
          .prepare(
            `UPDATE agent_access_tokens SET ${assignments.join(", ")}
              WHERE id = ? AND is_active = 1 AND revoked_at IS NULL`,
          )
          .run(...values, input.tokenId);
      }
      if (!projectIds) return;
      const existing = new Set(
        (
          this.sqlite
            .prepare(
              "SELECT project_id AS projectId FROM agent_token_projects WHERE token_id = ?",
            )
            .all(input.tokenId) as Array<{ projectId: string }>
        ).map((row) => row.projectId),
      );
      const wanted = new Set(projectIds);
      for (const projectId of existing) {
        if (wanted.has(projectId)) continue;
        this.sqlite
          .prepare(
            "DELETE FROM agent_token_projects WHERE token_id = ? AND project_id = ?",
          )
          .run(input.tokenId, projectId);
        this.sqlite
          .prepare(
            "DELETE FROM agent_token_project_hosts WHERE token_id = ? AND project_id = ?",
          )
          .run(input.tokenId, projectId);
      }
      const now = new Date().toISOString();
      for (const projectId of wanted) {
        if (existing.has(projectId)) continue;
        // 与 createToken / 鉴权懒授予一致：每个项目一个不可见的兼容身份。
        const internalName = `__token__:${input.tokenId}:${projectId}`;
        this.sqlite
          .prepare(
            `INSERT OR IGNORE INTO service_accounts (
               id, project_id, name, description, created_by,
               is_active, created_at, updated_at
             ) VALUES (?, ?, ?, NULL, ?, 1, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            projectId,
            internalName,
            input.userId,
            now,
            now,
          );
        const identity = this.sqlite
          .prepare(
            "SELECT id FROM service_accounts WHERE project_id = ? AND name = ?",
          )
          .get(projectId, internalName) as { id: string } | undefined;
        if (!identity) throw new Error("Agent internal identity is missing");
        this.sqlite
          .prepare(
            `INSERT OR IGNORE INTO agent_token_projects
               (token_id, project_id, service_account_id, granted_by)
             VALUES (?, ?, ?, ?)`,
          )
          .run(input.tokenId, projectId, identity.id, input.userId);
      }
    })();
    await this.onWrite?.();
    const [token] = this.queryTokens("token.id = ?", [input.tokenId]);
    return token ?? null;
  }

  async revokeToken(input: {
    tokenId: string;
    userId: string;
    manageableProjectIds: string[];
    isInstanceAdmin: boolean;
  }): Promise<boolean> {
    const token = this.sqlite
      .prepare(
        `SELECT token.created_by_user_id AS createdByUserId,
                GROUP_CONCAT(grant_row.project_id) AS projectIds
           FROM agent_access_tokens token
           LEFT JOIN agent_token_projects grant_row ON grant_row.token_id = token.id
          WHERE token.id = ?
          GROUP BY token.id`,
      )
      .get(input.tokenId) as
      | { createdByUserId: string | null; projectIds: string | null }
      | undefined;
    if (!token) return false;
    const allowed =
      input.isInstanceAdmin || token.createdByUserId === input.userId;
    if (!allowed) return false;

    const result = this.sqlite
      .prepare(
        `UPDATE agent_access_tokens
            SET is_active = 0, revoked_at = ?
          WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(new Date().toISOString(), input.tokenId);
    if (result.changes > 0) await this.onWrite?.();
    return result.changes > 0;
  }
}

function bodyString(value: unknown, field: string, maximum = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw Object.assign(new Error(`${field} 无效`), { status: 400 });
  }
  return value.trim();
}

function authenticatedRequest(req: express.Request): AuthenticatedRequest {
  return req as unknown as AuthenticatedRequest;
}

export interface AgentTokenAdminOptions {
  /** 当前进程里的 MCP 工具目录，用于把勾选的工具换算成所需范围。 */
  toolCatalog?: () => ReadonlyArray<{ name: string; scope: AgentScope | null }>;
}

const EDITABLE_FIELDS = new Set([
  "name",
  "scopes",
  "tools",
  "expiresAt",
  "maxConcurrentSessions",
  "projectIds",
]);

function validScopes(value: unknown): AgentScope[] | null {
  const scopes = Array.isArray(value) ? [...new Set(value)] : [];
  if (
    scopes.length === 0 ||
    scopes.some(
      (scope) =>
        typeof scope !== "string" || !ALLOWED_SCOPES.has(scope as AgentScope),
    )
  ) {
    return null;
  }
  return scopes as AgentScope[];
}

function validConcurrency(value: unknown): number | null {
  const concurrency = Number(value);
  return Number.isSafeInteger(concurrency) &&
    concurrency >= 1 &&
    concurrency <= 100
    ? concurrency
    : null;
}

function validFutureExpiry(value: unknown): string | null {
  const expiration = new Date(value as string);
  return Number.isFinite(expiration.getTime()) &&
    expiration.getTime() > Date.now()
    ? expiration.toISOString()
    : null;
}

export function createAgentTokenAdminRouter(
  dependencies: AgentTokenAdminDependencies,
  options: AgentTokenAdminOptions = {},
) {
  const router = express.Router();
  const repository = new AgentTokenAdminRepository(
    dependencies.sqlite,
    dependencies.onWrite,
  );
  router.use(dependencies.authenticate);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  const manageableProjects = (req: AuthenticatedRequest) =>
    dependencies.listManageableProjects(req.userId);

  router.get("/tokens", async (req, res, next) => {
    try {
      const authReq = authenticatedRequest(req);
      const projects = await manageableProjects(authReq);
      const isInstanceAdmin = await dependencies.isInstanceAdmin(
        authReq.userId,
      );
      const tokens = await repository.listTokens({
        userId: authReq.userId,
        manageableProjectIds: projects.map((project) => project.id),
        isInstanceAdmin,
      });
      return res.json({ projects, tokens, isInstanceAdmin });
    } catch (error) {
      next(error);
    }
  });

  router.post("/tokens", async (req, res, next) => {
    try {
      const authReq = authenticatedRequest(req);
      const projects = await manageableProjects(authReq);
      const manageableIds = new Set(projects.map((project) => project.id));
      if (manageableIds.size === 0) {
        return res.status(403).json({ error: "没有可授权的项目" });
      }
      const accessMode = req.body?.accessMode === "all" ? "all" : "selected";
      const requestedProjectIds: string[] = Array.isArray(req.body?.projectIds)
        ? req.body.projectIds.filter(
            (value: unknown): value is string =>
              typeof value === "string" && value.length > 0,
          )
        : [];
      const projectIds: string[] =
        accessMode === "all"
          ? [...manageableIds]
          : [...new Set(requestedProjectIds)];
      if (
        projectIds.length === 0 ||
        projectIds.some((id) => !manageableIds.has(id))
      ) {
        return res.status(400).json({ error: "projectIds 包含无权管理的项目" });
      }
      const scopes = validScopes(req.body?.scopes);
      if (!scopes) {
        return res.status(400).json({ error: "scopes 无效" });
      }
      const concurrency = validConcurrency(
        req.body?.maxConcurrentSessions ?? 1,
      );
      if (concurrency === null) {
        return res.status(400).json({ error: "maxConcurrentSessions 无效" });
      }
      let expiresAt: string | null = null;
      if (req.body?.expiresAt !== undefined && req.body.expiresAt !== null) {
        expiresAt = validFutureExpiry(req.body.expiresAt);
        if (!expiresAt) {
          return res.status(400).json({ error: "expiresAt 必须是未来时间" });
        }
      }
      const token = await repository.createToken({
        createdBy: authReq.userId,
        name: bodyString(req.body?.name, "name"),
        scopes,
        accessMode,
        projectIds,
        maxConcurrentSessions: concurrency,
        expiresAt,
      });
      if (!token) return res.status(400).json({ error: "无法创建 Token" });
      return res.status(201).json({ token });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/tokens/:tokenId", async (req, res, next) => {
    try {
      const authReq = authenticatedRequest(req);
      const projects = await manageableProjects(authReq);
      const manageableIds = new Set(projects.map((project) => project.id));
      // 与创建一致：没有任何可管理项目的账号不能管理 Token。
      if (manageableIds.size === 0) {
        return res.status(403).json({ error: "没有可授权的项目" });
      }
      const body: Record<string, unknown> =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? req.body
          : {};
      const keys = Object.keys(body);
      const unknownKey = keys.find((key) => !EDITABLE_FIELDS.has(key));
      if (unknownKey || keys.length === 0) {
        return res.status(400).json({
          error: unknownKey ? `不支持修改 ${unknownKey}` : "没有可保存的修改",
        });
      }
      if (body.scopes !== undefined && body.tools !== undefined) {
        return res.status(400).json({ error: "scopes 与 tools 只能提供一个" });
      }
      const tokenId = bodyString(req.params.tokenId, "tokenId");
      const update: Parameters<typeof repository.updateToken>[0] = {
        tokenId,
        userId: authReq.userId,
        isInstanceAdmin: await dependencies.isInstanceAdmin(authReq.userId),
      };
      if (body.name !== undefined) update.name = bodyString(body.name, "name");
      if (body.scopes !== undefined) {
        // 与创建共用校验：未知范围、空集合一律拒绝。
        const scopes = validScopes(body.scopes);
        if (!scopes) return res.status(400).json({ error: "scopes 无效" });
        update.scopes = scopes;
      }
      if (body.tools !== undefined) {
        const catalog = options.toolCatalog?.();
        if (!catalog) {
          return res.status(400).json({ error: "当前接口不支持按工具授权" });
        }
        const byName = new Map(catalog.map((tool) => [tool.name, tool.scope]));
        if (
          !Array.isArray(body.tools) ||
          body.tools.some(
            (name: unknown) => typeof name !== "string" || !byName.has(name),
          )
        ) {
          return res.status(400).json({ error: "tools 包含未知工具" });
        }
        const granted = new Set<AgentScope>();
        for (const name of body.tools as string[]) {
          const scope = byName.get(name);
          if (scope) granted.add(scope);
        }
        // 目录之外的旧范围无法在界面勾选，原样保留，避免误删。
        const catalogScopes = new Set(
          catalog.flatMap((tool) => (tool.scope ? [tool.scope] : [])),
        );
        const existing = repository.currentScopes(tokenId);
        if (!existing) return res.status(404).json({ error: "Token 不存在" });
        const preserved = existing.filter((scope) => !catalogScopes.has(scope));
        if (
          [...granted].some((scope) => !ALLOWED_SCOPES.has(scope)) ||
          preserved.length + granted.size === 0
        ) {
          return res.status(400).json({ error: "scopes 无效" });
        }
        update.scopes = [...preserved, ...granted];
      }
      if (body.maxConcurrentSessions !== undefined) {
        const concurrency = validConcurrency(body.maxConcurrentSessions);
        if (concurrency === null) {
          return res.status(400).json({ error: "maxConcurrentSessions 无效" });
        }
        update.maxConcurrentSessions = concurrency;
      }
      if (body.expiresAt !== undefined) {
        if (body.expiresAt === null) {
          update.expiresAt = null;
        } else {
          const expiresAt = validFutureExpiry(body.expiresAt);
          if (!expiresAt) {
            return res.status(400).json({ error: "expiresAt 必须是未来时间" });
          }
          update.expiresAt = expiresAt;
        }
      }
      if (body.projectIds !== undefined) {
        const requested: unknown[] = Array.isArray(body.projectIds)
          ? body.projectIds
          : [];
        const projectIds = [...new Set(requested)];
        if (
          projectIds.length === 0 ||
          projectIds.some(
            (id) => typeof id !== "string" || !manageableIds.has(id),
          )
        ) {
          return res
            .status(400)
            .json({ error: "projectIds 包含无权管理的项目" });
        }
        update.projectIds = projectIds as string[];
      }
      const token = await repository.updateToken(update);
      if (!token) return res.status(404).json({ error: "Token 不存在" });
      return res.json({ token });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/tokens/:tokenId", async (req, res, next) => {
    try {
      const authReq = authenticatedRequest(req);
      const projects = await manageableProjects(authReq);
      const revoked = await repository.revokeToken({
        tokenId: bodyString(req.params.tokenId, "tokenId"),
        userId: authReq.userId,
        manageableProjectIds: projects.map((project) => project.id),
        isInstanceAdmin: await dependencies.isInstanceAdmin(authReq.userId),
      });
      if (!revoked) return res.status(404).json({ error: "Token 不存在" });
      return res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      void _next;
      const shaped = error as {
        status?: number;
        message?: string;
        code?: string;
      };
      res.status(shaped.status ?? 500).json({
        error: shaped.status ? shaped.message : "Token 管理操作失败",
        code: shaped.code ?? "TOKEN_ADMIN_ERROR",
      });
    },
  );
  return router;
}
