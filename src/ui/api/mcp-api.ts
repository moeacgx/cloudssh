import { agentApi } from "@/main-axios";
import type { AgentScope, AgentProjectOption } from "./agent-admin-api";

const prefix = "/agent/admin/v1/mcp";
export interface McpOwner {
  userId: string | null;
  username: string | null;
  isCurrentUser: boolean;
}
export interface McpKey {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: AgentScope[];
  projectIds: string[];
  /** 创建时的来源项目；鉴权始终视其为已授权，编辑时不能移除。 */
  originProjectId?: string;
  accessMode?: "all" | "selected";
  maxConcurrentSessions?: number;
  isActive: number;
  expiresAt: string | null;
  lastUsedAt: string | null;
  owner?: McpOwner;
}
export interface McpTool {
  name: string;
  description: string;
  scope: AgentScope | null;
  mutating: boolean;
  inputSchema: Record<string, unknown>;
}
export interface McpRecord {
  id: string;
  tool: string;
  tokenName: string;
  projectId: string | null;
  success: number;
  durationMs: number;
  code: string | null;
  createdAt: string;
  owner?: McpOwner;
}
export function mcpEndpoint() {
  const base = agentApi.defaults.baseURL ?? "";
  return `${new URL(base || "/", window.location.href).href.replace(/\/$/, "")}/agent/mcp`;
}
export function mcpConfiguration(endpoint: string, client: "Codex" | "Cursor") {
  return client === "Codex"
    ? `[mcp_servers.cloudssh]\nurl = ${JSON.stringify(endpoint)}\nbearer_token_env_var = "CLOUDSSH_MCP_KEY"`
    : JSON.stringify(
        {
          mcpServers: {
            cloudssh: {
              url: endpoint,
              headers: { Authorization: "Bearer ${env:CLOUDSSH_MCP_KEY}" },
            },
          },
        },
        null,
        2,
      );
}
export async function loadMcpAccess() {
  return (
    await agentApi.get<{
      projects: AgentProjectOption[];
      tokens: McpKey[];
      isInstanceAdmin?: boolean;
    }>(`${prefix}/tokens`)
  ).data;
}
export async function loadMcpTools() {
  return (await agentApi.get<{ tools: McpTool[] }>(`${prefix}/catalog`)).data
    .tools;
}
export async function createMcpKey(input: {
  name: string;
  projectIds: string[];
  scopes: AgentScope[];
  expiresAt: string | null;
  maxConcurrentSessions: number;
}) {
  return (
    await agentApi.post(`${prefix}/tokens`, {
      ...input,
      accessMode: "selected",
    })
  ).data.token as { token: string };
}
export interface McpKeyUpdate {
  name?: string;
  /** 勾选的工具名；服务端按当前目录换算所需范围。 */
  tools?: string[];
  expiresAt?: string | null;
  maxConcurrentSessions?: number;
  projectIds?: string[];
}
/** 编辑已有密钥；不会轮换密钥，也不会返回密钥明文。 */
export async function updateMcpKey(id: string, input: McpKeyUpdate) {
  return (
    await agentApi.patch<{ token: McpKey }>(
      `${prefix}/tokens/${encodeURIComponent(id)}`,
      input,
    )
  ).data.token;
}
export async function revokeMcpKey(id: string) {
  await agentApi.delete(`${prefix}/tokens/${encodeURIComponent(id)}`);
}
export async function loadMcpHistory(
  page: number,
  tool: string,
  tokenId: string,
  status: string,
) {
  return (
    await agentApi.get<{
      records: McpRecord[];
      total: number;
      isInstanceAdmin?: boolean;
    }>(`${prefix}/history`, { params: { page, tool, tokenId, status } })
  ).data;
}
