import { useMemo, useState } from "react";
import { Button } from "@/components/button";
import { Input } from "@/components/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/dialog";
import type { AgentProjectOption, AgentScope } from "@/api/agent-admin-api";
import type { McpKey, McpKeyUpdate, McpTool } from "@/api/mcp-api";

type Text = (cn: string, en: string) => string;

interface Props {
  keyData: McpKey;
  tools: McpTool[];
  projects: AgentProjectOption[];
  open: boolean;
  busy: boolean;
  error: string;
  text: Text;
  scopeLabel: (scope: AgentScope) => string;
  onSave: (input: McpKeyUpdate) => void;
  onCancel: () => void;
}

const KEEP_EXPIRY = "keep";
const selectClass =
  "h-9 rounded-md border border-border bg-background px-3 text-sm";

function sameSet(a: Set<string>, b: Set<string>) {
  return a.size === b.size && [...a].every((value) => b.has(value));
}

/**
 * 编辑已有调用密钥。勾选的是当前进程目录里的工具，依赖的范围随勾选自动换算；
 * 保存不会轮换密钥，已保存的 cssh_ 密钥继续有效，这里也不会展示任何密钥内容。
 */
export function McpKeyEditDialog({
  keyData,
  tools,
  projects,
  open,
  busy,
  error,
  text,
  scopeLabel,
  onSave,
  onCancel,
}: Props) {
  const initialTools = useMemo(
    () =>
      new Set(
        tools
          .filter((tool) => tool.scope && keyData.scopes.includes(tool.scope))
          .map((tool) => tool.name),
      ),
    [tools, keyData.scopes],
  );
  const [name, setName] = useState(keyData.name);
  const [expiry, setExpiry] = useState(KEEP_EXPIRY);
  const [concurrency, setConcurrency] = useState(
    keyData.maxConcurrentSessions ?? 1,
  );
  const allProjects = keyData.accessMode === "all";
  const initialProjects = useMemo(
    () => new Set(keyData.projectIds),
    [keyData.projectIds],
  );
  const [selectedProjects, setSelectedProjects] = useState(
    () => new Set(keyData.projectIds),
  );
  const [selectedTools, setSelectedTools] = useState(
    () => new Set(initialTools),
  );

  const groups = useMemo(() => {
    const order: Array<AgentScope | null> = [];
    for (const tool of tools) {
      if (!order.includes(tool.scope)) order.push(tool.scope);
    }
    // 基础工具不需要范围，放在最后，避免挤占需要决策的范围。
    order.sort((a, b) => (a === null ? 1 : b === null ? -1 : 0));
    return order.map((scope) => ({
      scope,
      tools: tools.filter((tool) => tool.scope === scope),
    }));
  }, [tools]);

  const selectedScopes = new Set<AgentScope>();
  for (const tool of tools) {
    if (tool.scope && selectedTools.has(tool.name))
      selectedScopes.add(tool.scope);
  }
  const effectiveCount = tools.filter(
    (tool) => !tool.scope || selectedScopes.has(tool.scope),
  ).length;
  const toolsChanged = !sameSet(selectedTools, initialTools);
  const projectsChanged =
    !allProjects && !sameSet(selectedProjects, initialProjects);
  const trimmedName = name.trim();
  const changed =
    toolsChanged ||
    projectsChanged ||
    trimmedName !== keyData.name ||
    expiry !== KEEP_EXPIRY ||
    concurrency !== (keyData.maxConcurrentSessions ?? 1);
  const noScope = selectedScopes.size === 0;
  const valid =
    Boolean(trimmedName) &&
    !noScope &&
    (allProjects || selectedProjects.size > 0) &&
    Number.isInteger(concurrency) &&
    concurrency >= 1 &&
    concurrency <= 100;

  const save = () => {
    const input: McpKeyUpdate = {};
    if (trimmedName !== keyData.name) input.name = trimmedName;
    if (toolsChanged)
      input.tools = tools
        .filter((tool) => tool.scope && selectedTools.has(tool.name))
        .map((tool) => tool.name);
    if (expiry !== KEEP_EXPIRY)
      input.expiresAt = expiry
        ? new Date(Date.now() + Number(expiry) * 86400000).toISOString()
        : null;
    if (concurrency !== (keyData.maxConcurrentSessions ?? 1))
      input.maxConcurrentSessions = concurrency;
    if (projectsChanged) input.projectIds = [...selectedProjects];
    onSave(input);
  };

  const toggleTool = (toolName: string, checked: boolean) =>
    setSelectedTools((old) => {
      const next = new Set(old);
      if (checked) next.add(toolName);
      else next.delete(toolName);
      return next;
    });

  const currentExpiry = keyData.expiresAt
    ? new Date(keyData.expiresAt).toLocaleString()
    : text("永不过期", "Never");

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <DialogContent className="max-h-[92vh] w-[96vw] overflow-y-auto sm:max-w-3xl">
        <DialogTitle>
          {text("编辑调用密钥", "Edit access key")} · {keyData.name}
        </DialogTitle>
        <DialogDescription>
          {text(
            "保存只更新授权，不会更换密钥。已保存的 cssh_ 密钥继续有效，下一次请求按新授权生效。",
            "Saving updates permissions only and does not rotate the key. The saved cssh_ key stays valid and the next request uses the new permissions.",
          )}
        </DialogDescription>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && valid && changed) save();
          }}
        >
          <fieldset disabled={busy} className="space-y-5">
            <label className="block space-y-2 text-sm">
              <span>{text("名称", "Name")}</span>
              <Input
                required
                maxLength={128}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <fieldset>
              <legend className="mb-2 text-sm">
                {text("授权项目", "Authorized projects")}
              </legend>
              {allProjects ? (
                <p className="text-sm text-muted-foreground">
                  {text(
                    "此密钥授权你可管理的全部项目，随项目变化自动调整。",
                    "This key covers every project you manage and follows project changes.",
                  )}
                </p>
              ) : (
                <div className="flex flex-wrap gap-4">
                  {projects.map((project) => {
                    const origin = project.id === keyData.originProjectId;
                    return (
                      <label key={project.id} className="flex gap-2 text-sm">
                        <input
                          type="checkbox"
                          disabled={origin}
                          checked={selectedProjects.has(project.id)}
                          onChange={(e) =>
                            setSelectedProjects((old) => {
                              const next = new Set(old);
                              if (e.target.checked) next.add(project.id);
                              else next.delete(project.id);
                              return next;
                            })
                          }
                        />
                        {project.name}
                        {origin && (
                          <span className="text-xs text-muted-foreground">
                            {text(
                              "（创建时的项目，不能移除）",
                              "(origin, locked)",
                            )}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>
            <div className="flex flex-wrap gap-4">
              <label className="space-y-2 text-sm">
                <span className="block">{text("有效期", "Expiry")}</span>
                <select
                  className={selectClass}
                  value={expiry}
                  onChange={(e) => setExpiry(e.target.value)}
                >
                  <option value={KEEP_EXPIRY}>
                    {text("保持当前", "Keep current")} ({currentExpiry})
                  </option>
                  {["7", "30", "90"].map((days) => (
                    <option key={days} value={days}>
                      {text(`从现在起 ${days} 天`, `${days} days from now`)}
                    </option>
                  ))}
                  <option value="">{text("永不过期", "Never")}</option>
                </select>
              </label>
              <label className="space-y-2 text-sm">
                <span className="block">
                  {text("并发会话上限", "Concurrent sessions")}
                </span>
                <Input
                  type="number"
                  min={1}
                  max={100}
                  required
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                />
              </label>
            </div>
            <fieldset className="space-y-3">
              <legend className="mb-1 text-sm">
                {text("可用工具", "Available tools")}
              </legend>
              <p className="text-xs text-muted-foreground">
                {text(
                  "勾选工具会授予它所需的权限范围；同一范围下的其他工具会随之开放，取消该范围下最后一个工具才会移除这项权限。",
                  "Checking a tool grants the scope it needs. Other tools under the same scope open with it; the scope is removed only when its last tool is unchecked.",
                )}
              </p>
              {!tools.length && (
                <p role="status" className="text-sm text-muted-foreground">
                  {text(
                    "工具目录未加载，请刷新后重试",
                    "Tool catalog not loaded; refresh and retry",
                  )}
                </p>
              )}
              {groups.map(({ scope, tools: scopeTools }) => {
                const granted = scope === null || selectedScopes.has(scope);
                return (
                  <fieldset
                    key={scope ?? "base"}
                    className="space-y-2 rounded-lg border border-border p-3"
                  >
                    <legend className="px-1 text-sm font-medium">
                      {scope
                        ? scopeLabel(scope)
                        : text("基础查询", "Discovery")}
                      {scope && (
                        <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                          {scope}
                        </span>
                      )}
                      <span
                        className={`ml-2 text-xs font-normal ${granted ? "text-primary" : "text-muted-foreground"}`}
                      >
                        {scope === null
                          ? text("始终可用", "Always available")
                          : granted
                            ? keyData.scopes.includes(scope)
                              ? text("已授予", "Granted")
                              : text("保存后授予", "Granted on save")
                            : keyData.scopes.includes(scope)
                              ? text("保存后移除", "Removed on save")
                              : text("未授予", "Not granted")}
                      </span>
                    </legend>
                    {scopeTools.map((tool) => {
                      const base = tool.scope === null;
                      const checked = base || selectedTools.has(tool.name);
                      const viaScope = !base && !checked && granted;
                      return (
                        <label
                          key={tool.name}
                          className="flex items-start gap-2 text-sm"
                        >
                          <input
                            type="checkbox"
                            className="mt-1"
                            disabled={base}
                            checked={checked}
                            onChange={(e) =>
                              toggleTool(tool.name, e.target.checked)
                            }
                          />
                          <span className="min-w-0">
                            <span className="font-mono text-xs">
                              {tool.name}
                            </span>
                            {viaScope && (
                              <span className="ml-2 text-xs text-muted-foreground">
                                {text("随范围开放", "Opened by scope")}
                              </span>
                            )}
                            <span
                              className="line-clamp-2 block text-xs text-muted-foreground"
                              title={tool.description}
                            >
                              {tool.description}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </fieldset>
                );
              })}
              <p className="text-xs text-muted-foreground" role="status">
                {text(
                  `保存后此密钥可用 ${effectiveCount} 个工具`,
                  `After saving this key can use ${effectiveCount} tools`,
                )}
              </p>
              {noScope && (
                <p role="alert" className="text-sm text-destructive">
                  {text(
                    "至少勾选一个需要权限范围的工具",
                    "Select at least one tool that needs a scope",
                  )}
                </p>
              )}
            </fieldset>
          </fieldset>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onCancel}
            >
              {text("取消", "Cancel")}
            </Button>
            <Button type="submit" disabled={busy || !valid || !changed}>
              {text("保存修改", "Save changes")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
