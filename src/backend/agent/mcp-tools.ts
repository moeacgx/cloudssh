import { z } from "zod";
import type { AgentRouterDependencies } from "./routes.js";
import type { AgentPrincipal, AgentScope } from "./types.js";
import { AgentApiError } from "./errors.js";
import { MCP_WRITE_LEASE_TTL_MS } from "./broker.js";
import { AGENT_FILE_LIMITS } from "./files.js";
import { McpFileTransfers, MCP_FILE_LIMITS } from "./mcp-files.js";

export type McpServices = Pick<
  AgentRouterDependencies,
  "servers" | "sessions" | "jobs" | "files"
> & { transfers?: McpFileTransfers };
const id = z.string().trim().min(1).max(128);
const path = z.string().min(1).max(4096);
const write = {
  request_id: id.describe(
    "请求唯一标识。同一次操作重试时复用原 request_id 和完全相同的参数。",
  ),
};
const server = { serverId: id };
const session = { sessionId: id };
const file = { ...server, path };
const jobsScope = "jobs:execute";
const fileReadRetry =
  `文件操作的并发上限为每个调用方 ${AGENT_FILE_LIMITS.maxConcurrentFileOperationsPerPrincipal} 个、整个服务 ${AGENT_FILE_LIMITS.maxConcurrentFileOperations} 个。` +
  "遇到 FILE_OPERATION_CONCURRENCY_EXCEEDED 时，等待在途请求结束，再用原参数重试被拒绝的读取请求。服务繁忙时请逐个调用。";
const fileWriteConstraints =
  "当前 SSH 用户必须对目标父目录有写权限。整个操作复用同一个 request_id。" +
  "遇到 OUTCOME_UNKNOWN 时立即停止并检查目标，禁止更换 request_id 重试。";
interface McpOperationObserver {
  onCommitted?: () => void;
}

export function isMcpToolAuthorized(
  principal: AgentPrincipal,
  tool: { scope: AgentScope | null },
) {
  return !tool.scope || principal.scopes.includes(tool.scope);
}

export function createMcpTools(
  services: McpServices,
  principal: AgentPrincipal,
) {
  const files = () => {
    if (!services.files)
      throw new AgentApiError(
        503,
        "FILE_SERVICE_UNAVAILABLE",
        "File service unavailable",
      );
    return services.files;
  };
  const transfers = () => {
    const fileService = files();
    return (services.transfers ??= new McpFileTransfers(fileService));
  };
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    scope: AgentScope | null,
    shape: S,
    run: (
      args: z.output<z.ZodObject<S>>,
      observer: McpOperationObserver,
    ) => Promise<unknown>,
    mutating = false,
    commitObserved = false,
  ) {
    const schema = z.object(shape).strict();
    return {
      name,
      description,
      scope,
      mutating,
      commitObserved,
      schema,
      resolveProjectId: async (args: unknown): Promise<string | null> => {
        const target = schema.parse(args) as Record<string, unknown>;
        if (typeof target.sessionId === "string") {
          return (
            await services.sessions.resolveAuthorizedAuditContext(
              principal,
              target.sessionId,
            )
          ).projectId;
        }
        if (typeof target.jobId === "string") {
          return (await services.jobs.status(principal, target.jobId))
            .projectId;
        }
        if (typeof target.serverId === "string") {
          if (
            !principal.serverIds.includes("*") &&
            !principal.serverIds.includes(target.serverId)
          )
            throw new AgentApiError(403, "SERVER_DENIED", "无权访问此服务器");
          const projectId =
            principal.serverProjectIds?.[target.serverId] ??
            principal.projectId;
          if (
            !(principal.projectIds ?? [principal.projectId]).includes(projectId)
          )
            throw new AgentApiError(403, "SERVER_DENIED", "无权访问此服务器");
          return projectId;
        }
        return null;
      },
      execute: async (args: unknown, observer: McpOperationObserver = {}) => {
        if (scope && !principal.scopes.includes(scope))
          throw new AgentApiError(
            403,
            "SCOPE_DENIED",
            `Missing scope: ${scope}`,
          );
        return run(schema.parse(args), observer);
      },
    };
  }
  return [
    tool(
      "cloudssh_context",
      "首次使用 CloudSSH 时先调用此工具，查看当前服务、已授权项目、权限范围和执行规则。",
      null,
      {},
      async () => ({
        service: "CloudSSH",
        projectIds: principal.projectIds ?? [principal.projectId],
        scopes: principal.scopes,
        rules: [
          "写操作必须提供 request_id。重试时复用原 request_id 和完全相同的参数。",
          ...(isMcpToolAuthorized(principal, { scope: jobsScope })
            ? [
                "执行单条远程命令时，带上 request_id 调用 cloudssh_jobs_execute。将返回的 job.id 作为 jobId，轮询 cloudssh_jobs_status 获取标准输出、标准错误和退出码。重新提交时复用原 request_id 和参数。",
              ]
            : []),
          "禁止索取已有的 SSH 凭据。审计仅记录元数据。",
        ],
      }),
    ),
    tool(
      "cloudssh_servers_list",
      "查询 CloudSSH 已授权的服务器列表。按项目和返回的显示名称或地址定位 serverId，显示名称优先使用项目别名。结果不含登录凭据。",
      null,
      {},
      async () => ({ servers: await services.servers.list(principal) }),
    ),
    tool(
      "cloudssh_jobs_execute",
      "在指定的 CloudSSH 服务器上通过 SSH 异步执行远程命令。将返回的 job.id 作为 jobId，调用 cloudssh_jobs_status 查询结果。",
      jobsScope,
      {
        ...server,
        ...write,
        command: z.string().trim().min(1).max(65536),
        timeoutMs: z.number().int().min(1000).max(900000).default(30000),
      },
      async (a) => ({
        job: await services.jobs.create(principal, a, a.request_id),
      }),
      true,
    ),
    tool(
      "cloudssh_jobs_list",
      "列出当前 CloudSSH 密钥提交的远程命令任务。",
      jobsScope,
      {},
      async () => ({ jobs: await services.jobs.list(principal) }),
    ),
    tool(
      "cloudssh_jobs_status",
      "按 jobId 查询 CloudSSH 远程命令的任务状态、标准输出、标准错误和退出码。",
      jobsScope,
      { jobId: id },
      async (a) => ({ job: await services.jobs.status(principal, a.jobId) }),
    ),
    tool(
      "cloudssh_jobs_cancel",
      "按 jobId 取消 CloudSSH 远程命令任务。",
      jobsScope,
      { jobId: id, ...write },
      async (a) => ({ job: await services.jobs.cancel(principal, a.jobId) }),
      true,
    ),
    tool(
      "cloudssh_sessions_create",
      "在指定的 CloudSSH 服务器上创建持久 SSH 会话，用于交互式终端操作。",
      "sessions:create",
      {
        ...server,
        ...write,
        cols: z.number().int().min(20).max(500).default(120),
        rows: z.number().int().min(5).max(300).default(30),
        pinned: z.boolean().default(false),
        runtimeMode: z.enum(["platform", "tmux"]).optional(),
      },
      async (a) => ({
        session: await services.sessions.create(principal, a, a.request_id),
      }),
      true,
    ),
    tool(
      "cloudssh_sessions_list",
      "列出当前有权访问的 CloudSSH 持久 SSH 会话。",
      "sessions:read",
      {},
      async () => ({ sessions: await services.sessions.list(principal) }),
    ),
    tool(
      "cloudssh_sessions_status",
      "按 sessionId 查询 CloudSSH 持久 SSH 会话的状态。",
      "sessions:read",
      session,
      async (a) => ({
        session: await services.sessions.status(principal, a.sessionId),
      }),
    ),
    tool(
      "cloudssh_sessions_attach",
      "附着到已有的 CloudSSH 持久 SSH 会话。默认只读，read-write 模式需要 sessions:write 权限，并返回终端写入租约，默认有效期为 5 分钟。" +
        "接受新输入并保存结果时，仍有效的租约会自动续期。租约过期后，使用新的 request_id 重新附着。仅在明确需要接管当前写入者时设置 takeover=true。",
      "sessions:read",
      {
        ...session,
        ...write,
        mode: z.enum(["read-only", "read-write"]).default("read-only"),
        takeover: z.boolean().default(false),
        leaseTtlMs: z
          .number()
          .int()
          .min(MCP_WRITE_LEASE_TTL_MS.min)
          .max(MCP_WRITE_LEASE_TTL_MS.max)
          .optional()
          .describe(
            "仅适用于 read-write 模式。租约时长为 30000 至 300000 毫秒，默认 300000 毫秒。",
          ),
      },
      async (a) =>
        services.sessions.attach(
          principal,
          a.sessionId,
          a.mode,
          a.takeover,
          a.request_id,
          { ttlMs: a.leaseTtlMs },
        ),
      true,
    ),
    tool(
      "cloudssh_sessions_read",
      "读取 CloudSSH 会话的终端输出。后续读取时将上次返回的游标传入 cursor。",
      "sessions:read",
      {
        ...session,
        cursor: z.string().max(1024).optional(),
        limitBytes: z.number().int().min(1).max(262144).optional(),
        attachmentId: id.optional(),
      },
      async (a) =>
        services.sessions.read(
          principal,
          a.sessionId,
          a.cursor,
          a.limitBytes,
          a.attachmentId,
        ),
    ),
    tool(
      "cloudssh_sessions_write",
      "向 CloudSSH 会话的终端发送输入，需提供附着标识 attachmentId 和有效的写入租约 leaseId。读取输出和查询状态不会续期。",
      "sessions:write",
      {
        ...session,
        ...write,
        attachmentId: id,
        leaseId: id,
        data: z.string().min(1).max(65536),
      },
      async (a) =>
        services.sessions.write(
          principal,
          a.sessionId,
          a.attachmentId,
          a.leaseId,
          a.data,
          a.request_id,
        ),
      true,
    ),
    tool(
      "cloudssh_sessions_close",
      "按 sessionId 关闭 CloudSSH 持久 SSH 会话。",
      "sessions:close",
      { ...session, ...write },
      async (a) => ({
        session: await services.sessions.close(principal, a.sessionId),
      }),
      true,
    ),
    tool(
      "cloudssh_files_list",
      `通过 CloudSSH 的 SFTP 服务列出远程目录中的文件和子目录。${fileReadRetry}`,
      "files:read",
      { ...server, path: path.default(".") },
      async (a) => files().list(principal, a.serverId, a.path),
    ),
    tool(
      "cloudssh_files_read",
      `通过 CloudSSH 读取远程 UTF-8 文本文件，最多读取 4 MiB。检查返回的 truncated 判断内容是否被截断。${fileReadRetry}`,
      "files:read",
      file,
      async (a) => files().read(principal, a.serverId, a.path),
    ),
    tool(
      "cloudssh_files_upload",
      "通过 CloudSSH 分块上传二进制文件，提交时覆盖远程目标文件。文件最大 64 MiB，每块解码后最大 256 KiB。" +
        "同一文件的所有分块共用 size 和小写十六进制 sha256。按连续的字节偏移量 offset 发送 dataBase64，重试时原样发送该分块。" +
        "全部字节暂存完成后才能设置 finalize=true。空闲 10 分钟或服务重启后暂存失效，须沿用原 request_id 从 offset=0 重新上传，确保幂等提交。" +
        fileWriteConstraints,
      "files:write",
      {
        ...file,
        ...write,
        size: z.number().int().min(0).max(MCP_FILE_LIMITS.fileBytes),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        offset: z.number().int().min(0).max(MCP_FILE_LIMITS.fileBytes),
        dataBase64: z
          .string()
          .max(Math.ceil(MCP_FILE_LIMITS.chunkBytes / 3) * 4),
        finalize: z.boolean().default(false),
      },
      async (a, observer) =>
        transfers().upload(principal, a, observer.onCommitted),
      true,
      true,
    ),
    tool(
      "cloudssh_files_download",
      "通过 CloudSSH 分块下载远程二进制文件，文件最大 64 MiB，每块最大 256 KiB。首次调用传 offset=0 并省略 transferId，以创建文件快照。" +
        "后续复用返回的 transferId，将 nextOffset 作为下一次的 offset，直到 eof=true。空闲 10 分钟或服务重启后快照失效。" +
        "工具不接收本地路径。客户端需解码并拼接 Base64 分块，核对总大小和 SHA-256 后再保存。除非明确要求覆盖，否则以独占方式新建文件。",
      "files:read",
      {
        ...file,
        transferId: id.optional(),
        offset: z
          .number()
          .int()
          .min(0)
          .max(MCP_FILE_LIMITS.fileBytes)
          .default(0),
        length: z
          .number()
          .int()
          .min(1)
          .max(MCP_FILE_LIMITS.chunkBytes)
          .default(MCP_FILE_LIMITS.chunkBytes),
      },
      async (a) => transfers().download(principal, a),
    ),
    tool(
      "cloudssh_files_mkdir",
      `通过 CloudSSH 创建远程目录，设置 recursive=true 可一并创建缺失的父目录。${fileWriteConstraints}`,
      "files:write",
      { ...file, ...write, recursive: z.boolean().default(false) },
      async (a, observer) =>
        files().mkdir(
          principal,
          a.serverId,
          a.path,
          a.recursive,
          a.request_id,
          undefined,
          observer.onCommitted,
        ),
      true,
    ),
    tool(
      "cloudssh_files_rename",
      "通过 CloudSSH 移动或重命名远程文件。",
      "files:write",
      { ...server, ...write, sourcePath: path, destinationPath: path },
      async (a, observer) =>
        files().rename(
          principal,
          a.serverId,
          a.sourcePath,
          a.destinationPath,
          a.request_id,
          undefined,
          observer.onCommitted,
        ),
      true,
    ),
    tool(
      "cloudssh_files_delete",
      "通过 CloudSSH 删除远程文件或目录。这是破坏性操作，设置 recursive=true 会递归删除目录内容。",
      "files:write",
      { ...file, ...write, recursive: z.boolean().default(false) },
      async (a, observer) =>
        files().delete(
          principal,
          a.serverId,
          a.path,
          a.recursive,
          a.request_id,
          undefined,
          observer.onCommitted,
        ),
      true,
    ),
  ];
}

export function mcpToolCatalog(
  services: McpServices,
  principal: AgentPrincipal,
) {
  return createMcpTools(services, principal).map(
    ({ name, description, scope, mutating, schema }) => ({
      name,
      description,
      scope,
      mutating,
      inputSchema: z.toJSONSchema(schema, { io: "input" }),
    }),
  );
}
