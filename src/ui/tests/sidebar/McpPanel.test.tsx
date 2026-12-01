import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({
  defaults: { baseURL: "/cloudssh/" },
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));
const verification = vi.hoisted(() => ({ post: vi.fn(), passkey: vi.fn() }));
vi.mock("@/main-axios", () => ({
  agentApi: http,
  authApi: { post: verification.post },
  handleApiError: (error: unknown) => error,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }),
}));
vi.mock("@/api/webauthn-api", () => ({
  stepUpWithWebAuthn: verification.passkey,
  getWebAuthnErrorTranslationKey: () => null,
}));
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: vi.fn(async () => true),
}));
import { McpManagementButton, McpPanel } from "../../sidebar/McpPanel";
import { mcpConfiguration, mcpEndpoint } from "../../api/mcp-api";

beforeEach(() => {
  vi.resetAllMocks();
  verification.post.mockResolvedValue({ data: { success: true } });
  verification.passkey.mockResolvedValue({ success: true });
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith("catalog")
      ? {
          tools: [
            {
              name: "cloudssh_context",
              description: "Context",
              scope: null,
              inputSchema: { type: "object" },
            },
          ],
        }
      : url.endsWith("history")
        ? { records: [], total: 0 }
        : { projects: [{ id: "p1", name: "Production" }], tokens: [] },
  }));
  http.post.mockResolvedValue({
    data: { token: { token: "cssh_only_shown_once" } },
  });
});
afterEach(cleanup);

describe("MCP management", () => {
  function deferredVerification() {
    let resolve!: (value: { data: { success: boolean } }) => void;
    const promise = new Promise<{ data: { success: boolean } }>((done) => {
      resolve = done;
    });
    return { promise, resolve: () => resolve({ data: { success: true } }) };
  }

  async function submitCode() {
    fireEvent.change(
      await screen.findByLabelText("auth.totpAuthenticatorLabel"),
      { target: { value: "123456" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "auth.verifyCode" }));
  }

  function roundTripTabs() {
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Access keys" }));
  }

  async function requestVerification(methods = ["totp"], management = false) {
    http.post.mockRejectedValueOnce({
      code: "ERR_BAD_REQUEST",
      response: {
        data: { code: "MFA_STEP_UP_REQUIRED", methods, error: "Verify first" },
      },
    });
    render(management ? <McpManagementButton /> : <McpPanel />);
    if (management)
      fireEvent.click(screen.getByRole("button", { name: "MCP management" }));
    fireEvent.click(screen.getByRole("button", { name: "Access keys" }));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Local key" },
    });
    fireEvent.click(await screen.findByLabelText("Production"));
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  }

  it("verifies inside the creation form and retries the unchanged request once", async () => {
    await requestVerification();
    const code = await screen.findByLabelText("auth.totpAuthenticatorLabel");
    expect(code.closest("form")).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Local key",
    );
    expect(http.post).toHaveBeenCalledTimes(1);
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.keyDown(code, { key: "Enter" });
    expect(await screen.findByText("cssh_only_shown_once")).toBeTruthy();
    expect(verification.post).toHaveBeenCalledWith("/users/totp/step-up", {
      totp_code: "123456",
    });
    expect(http.post).toHaveBeenCalledTimes(2);
    expect(http.post.mock.calls[1]).toEqual(http.post.mock.calls[0]);
  });

  it("keeps failed verification in the form and cancellation preserves the draft", async () => {
    verification.post.mockRejectedValueOnce(new Error("Invalid code"));
    await requestVerification();
    fireEvent.change(
      await screen.findByLabelText("auth.totpAuthenticatorLabel"),
      { target: { value: "123456" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "auth.verifyCode" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Invalid code",
    );
    expect(http.post).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(screen.queryByLabelText("auth.totpAuthenticatorLabel")).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Local key",
    );
    expect(
      (screen.getByLabelText("Production") as HTMLInputElement).checked,
    ).toBe(true);
  });

  it("supports passkey verification without requesting a TOTP code", async () => {
    await requestVerification(["webauthn"]);
    fireEvent.click(
      await screen.findByRole("button", { name: "auth.verifyWithPasskey" }),
    );
    expect(await screen.findByText("cssh_only_shown_once")).toBeTruthy();
    expect(verification.passkey).toHaveBeenCalledTimes(1);
    expect(verification.post).not.toHaveBeenCalled();
    expect(http.post).toHaveBeenCalledTimes(2);
  });

  it("ignores a pending verification after a tab roundtrip and cancellation", async () => {
    const pending = deferredVerification();
    verification.post.mockReturnValueOnce(pending.promise);
    await requestVerification();
    await submitCode();
    roundTripTabs();
    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    await act(async () => pending.resolve());
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("cssh_only_shown_once")).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Local key",
    );
  });

  it("keeps verification locked across tab remounts and retries creation only once", async () => {
    const pending = deferredVerification();
    verification.post.mockReturnValueOnce(pending.promise);
    await requestVerification();
    await submitCode();
    roundTripTabs();
    expect(
      (
        screen.getByRole("button", {
          name: "auth.verifyCode",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await submitCode();
    expect(verification.post).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve());
    expect(await screen.findByText("cssh_only_shown_once")).toBeTruthy();
    expect(http.post).toHaveBeenCalledTimes(2);
  });

  it.each(["old-first", "new-first"])(
    "consumes only the current operation when two verification responses arrive %s",
    async (order) => {
      const oldRequest = deferredVerification();
      const newRequest = deferredVerification();
      verification.post
        .mockReturnValueOnce(oldRequest.promise)
        .mockReturnValueOnce(newRequest.promise);
      await requestVerification();
      await submitCode();
      roundTripTabs();
      fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
      http.post.mockRejectedValueOnce({
        response: {
          data: { code: "MFA_STEP_UP_REQUIRED", methods: ["totp"] },
        },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create key" }));
      await submitCode();
      expect(verification.post).toHaveBeenCalledTimes(2);
      expect(http.post).toHaveBeenCalledTimes(2);
      const responses =
        order === "old-first"
          ? [oldRequest, newRequest]
          : [newRequest, oldRequest];
      for (const response of responses) {
        await act(async () => response.resolve());
      }
      expect(await screen.findByText("cssh_only_shown_once")).toBeTruthy();
      expect(http.post).toHaveBeenCalledTimes(3);
    },
  );

  it("does not create a key when the panel closes during passkey verification", async () => {
    const pending = deferredVerification();
    verification.passkey.mockReturnValueOnce(pending.promise);
    await requestVerification(["webauthn"], true);
    fireEvent.click(
      await screen.findByRole("button", { name: "auth.verifyWithPasskey" }),
    );
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => pending.resolve());
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it("does not loop if creation still requires verification after a successful challenge", async () => {
    await requestVerification();
    const code = await screen.findByLabelText("auth.totpAuthenticatorLabel");
    http.post.mockRejectedValueOnce({
      code: "ERR_BAD_REQUEST",
      response: {
        data: {
          code: "MFA_STEP_UP_REQUIRED",
          methods: ["totp"],
          error: "Session expired",
        },
      },
    });
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "auth.verifyCode" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Session expired",
    );
    expect(http.post).toHaveBeenCalledTimes(2);
    expect(screen.queryByLabelText("auth.totpAuthenticatorLabel")).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Local key",
    );
  });
  it("keeps reverse-proxy base paths and never embeds a real key in client config", () => {
    expect(mcpEndpoint()).toBe(`${window.location.origin}/cloudssh/agent/mcp`);
    expect(mcpConfiguration("https://ssh.test/agent/mcp", "Codex")).toContain(
      'bearer_token_env_var = "CLOUDSSH_MCP_KEY"',
    );
    expect(
      JSON.parse(mcpConfiguration("https://ssh.test/agent/mcp", "Cursor"))
        .mcpServers.cloudssh.headers.Authorization,
    ).toBe("Bearer ${env:CLOUDSSH_MCP_KEY}");
  });
  it("renders tabs and schemas, creates a scoped key, and clears the one-time secret", async () => {
    render(<McpPanel />);
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith("/agent/admin/v1/mcp/catalog"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(await screen.findByText("cloudssh_context")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Access keys" }));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Codex workstation" },
    });
    fireEvent.click(screen.getByLabelText("Production"));
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    expect(await screen.findByText("cssh_only_shown_once")).toBeTruthy();
    expect(http.post).toHaveBeenCalledWith(
      "/agent/admin/v1/mcp/tokens",
      expect.objectContaining({
        name: "Codex workstation",
        projectIds: ["p1"],
        scopes: ["sessions:read", "files:read"],
        accessMode: "selected",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Saved" }));
    await waitFor(() =>
      expect(screen.queryByText("cssh_only_shown_once")).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("No invocations")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Status filter"), {
      target: { value: "error" },
    });
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith("/agent/admin/v1/mcp/history", {
        params: { page: 1, tool: "", tokenId: "", status: "error" },
      }),
    );
  });
  describe("editing an existing key", () => {
    const catalog = [
      { name: "cloudssh_context", description: "Context", scope: null },
      {
        name: "cloudssh_sessions_list",
        description: "List",
        scope: "sessions:read",
      },
      {
        name: "cloudssh_sessions_status",
        description: "Status",
        scope: "sessions:read",
      },
      {
        name: "cloudssh_jobs_execute",
        description: "Run",
        scope: "jobs:execute",
      },
      {
        name: "cloudssh_jobs_status",
        description: "Poll",
        scope: "jobs:execute",
      },
    ].map((tool) => ({ ...tool, mutating: false, inputSchema: {} }));
    const legacyKey = {
      id: "k1",
      name: "Legacy key",
      tokenPrefix: ["cssh", "legacy0"].join("_"),
      originProjectId: "p1",
      accessMode: "selected",
      maxConcurrentSessions: 2,
      scopes: ["sessions:read"],
      projectIds: ["p1"],
      isActive: 1,
      expiresAt: null,
      lastUsedAt: null,
      owner: { userId: "u", username: "me", isCurrentUser: true },
    };

    function serve(tools = catalog) {
      http.get.mockImplementation(async (url: string) => ({
        data: url.endsWith("catalog")
          ? { tools }
          : url.endsWith("history")
            ? { records: [], total: 0 }
            : {
                projects: [
                  { id: "p1", name: "Production" },
                  { id: "p2", name: "Staging" },
                ],
                tokens: [legacyKey],
              },
      }));
      http.patch.mockResolvedValue({ data: { token: legacyKey } });
    }
    async function openEditor() {
      render(<McpPanel />);
      fireEvent.click(screen.getByRole("button", { name: "Access keys" }));
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      return screen.findByRole("dialog");
    }
    const box = (name: string) =>
      screen.getByRole("checkbox", {
        name: new RegExp(name),
      }) as HTMLInputElement;

    it("pre-checks granted tools, leaves new ones unchecked and grants only on save", async () => {
      serve();
      await openEditor();
      expect(box("cloudssh_sessions_list").checked).toBe(true);
      expect(box("cloudssh_sessions_status").checked).toBe(true);
      expect(box("cloudssh_jobs_execute").checked).toBe(false);
      expect(box("cloudssh_jobs_status").checked).toBe(false);
      expect(box("cloudssh_context").disabled).toBe(true);
      expect(screen.getByText("Not granted")).toBeTruthy();
      expect(
        (
          screen.getByRole("button", {
            name: "Save changes",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      expect(screen.getByRole("dialog").textContent).not.toMatch(
        /cssh_[A-Za-z0-9_-]{20,}/,
      );

      fireEvent.click(box("cloudssh_jobs_execute"));
      expect(screen.getByText("Granted on save")).toBeTruthy();
      expect(screen.getByText("Opened by scope")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(http.patch).toHaveBeenCalledTimes(1));
      // 只提交变化的字段，没有任何密钥、哈希或轮换参数。
      expect(http.patch).toHaveBeenCalledWith("/agent/admin/v1/mcp/tokens/k1", {
        tools: [
          "cloudssh_sessions_list",
          "cloudssh_sessions_status",
          "cloudssh_jobs_execute",
        ],
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(http.post).not.toHaveBeenCalled();
    });

    it("removes a scope only after its last tool is unchecked and blocks an empty selection", async () => {
      serve();
      await openEditor();
      fireEvent.click(box("cloudssh_sessions_list"));
      expect(screen.getByText("Opened by scope")).toBeTruthy();
      expect(screen.queryByText("Removed on save")).toBeNull();
      fireEvent.click(box("cloudssh_sessions_status"));
      expect(screen.getByText("Removed on save")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toContain(
        "Select at least one tool",
      );
      expect(
        (
          screen.getByRole("button", {
            name: "Save changes",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      fireEvent.click(box("cloudssh_jobs_status"));
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() =>
        expect(http.patch).toHaveBeenCalledWith(
          "/agent/admin/v1/mcp/tokens/k1",
          { tools: ["cloudssh_jobs_status"] },
        ),
      );
    });

    it("keeps the draft through MFA step-up and retries the same edit once", async () => {
      serve();
      http.patch.mockRejectedValueOnce({
        response: {
          data: { code: "MFA_STEP_UP_REQUIRED", methods: ["totp"] },
        },
      });
      await openEditor();
      fireEvent.change(
        within(screen.getByRole("dialog")).getByLabelText("Name"),
        {
          target: { value: "Renamed key" },
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      const code = await screen.findByLabelText("auth.totpAuthenticatorLabel");
      expect(http.patch).toHaveBeenCalledTimes(1);
      fireEvent.change(code, { target: { value: "123456" } });
      fireEvent.click(screen.getByRole("button", { name: "auth.verifyCode" }));
      await waitFor(() => expect(http.patch).toHaveBeenCalledTimes(2));
      expect(http.patch.mock.calls[1]).toEqual(http.patch.mock.calls[0]);
      expect(http.patch.mock.calls[0][1]).toEqual({ name: "Renamed key" });
    });

    it("shows server errors inside the dialog and keeps it open", async () => {
      serve();
      http.patch.mockRejectedValueOnce({
        response: { data: { error: "scopes 无效" } },
      });
      await openEditor();
      fireEvent.click(box("cloudssh_jobs_status"));
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      expect(
        await within(screen.getByRole("dialog")).findByText("scopes 无效"),
      ).toBeTruthy();
      expect(screen.getAllByText("scopes 无效")).toHaveLength(1);
    });

    it("offers a tool that only exists in the catalog after the key was created", async () => {
      // 1. 旧目录还没有 jobs 工具，密钥就是在这样的目录下创建和使用的。
      const oldCatalog = catalog.filter(
        (tool) => tool.scope !== "jobs:execute",
      );
      serve(oldCatalog);
      render(<McpPanel />);
      fireEvent.click(screen.getByRole("button", { name: "Access keys" }));
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      const before = await screen.findByRole("dialog");
      expect(within(before).queryByText("cloudssh_jobs_execute")).toBeNull();
      expect(within(before).queryByText("cloudssh_jobs_status")).toBeNull();
      fireEvent.click(within(before).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      // 2. 新工具带着它的范围进入目录；3. 重新加载管理端编辑数据。
      serve(catalog);
      const catalogLoads = () =>
        http.get.mock.calls.filter(([url]) => String(url).endsWith("catalog"))
          .length;
      const loaded = catalogLoads();
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(catalogLoads()).toBeGreaterThan(loaded));

      // 4. 勾选新工具并保存。
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      const dialog = await screen.findByRole("dialog");
      const newTool = within(dialog).getByRole("checkbox", {
        name: /cloudssh_jobs_execute/,
      }) as HTMLInputElement;
      expect(newTool.checked).toBe(false);
      expect(within(dialog).getByText("Not granted")).toBeTruthy();
      fireEvent.click(newTool);
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save changes" }),
      );
      await waitFor(() =>
        expect(http.patch).toHaveBeenCalledWith(
          "/agent/admin/v1/mcp/tokens/k1",
          {
            tools: [
              "cloudssh_sessions_list",
              "cloudssh_sessions_status",
              "cloudssh_jobs_execute",
            ],
          },
        ),
      );
      // 5. 界面与请求都不出现明文、哈希或盐。
      expect(dialog.textContent).not.toMatch(
        /cssh_[A-Za-z0-9_-]{20,}|tokenHash|tokenSalt/,
      );
      expect(JSON.stringify(http.patch.mock.calls)).not.toMatch(
        /cssh_[A-Za-z0-9_-]{20,}|hash|salt/i,
      );
    });
  });
  describe("instance admin view of other-account keys", () => {
    const past = "2020-01-02T03:04:05.000Z";
    const future = "2099-05-06T07:08:09.000Z";
    const owner = (username: string | null, isCurrentUser = false) => ({
      userId: username ? `u-${username}` : null,
      username,
      isCurrentUser,
    });
    const key = (
      id: string,
      name: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      id,
      name,
      tokenPrefix: `cssh_${id}`,
      scopes: ["sessions:read"],
      projectIds: ["p1"],
      isActive: 1,
      expiresAt: future,
      lastUsedAt: null,
      ...overrides,
    });

    function serveTokens(
      tokens: ReturnType<typeof key>[],
      isInstanceAdmin = true,
    ) {
      http.get.mockImplementation(async (url: string) => ({
        data: url.endsWith("catalog")
          ? { tools: [] }
          : url.endsWith("history")
            ? { records: [], total: 0, isInstanceAdmin }
            : {
                projects: [{ id: "p1", name: "Production" }],
                tokens,
                isInstanceAdmin,
              },
      }));
    }

    async function openKeyCard(name: string) {
      fireEvent.click(screen.getByRole("button", { name: "Access keys" }));
      const title = await screen.findByText(name);
      const card = title.closest("h4")?.parentElement?.parentElement;
      if (!card) throw new Error(`Key card for ${name} not found`);
      return card as HTMLElement;
    }

    const adminTokens = () => [
      key("own", "Own key", { owner: owner("admin", true) }),
      key("revoked", "Bob revoked key", {
        isActive: 0,
        owner: owner("bob"),
      }),
      key("expired", "Carol expired key", {
        expiresAt: past,
        owner: owner("carol"),
      }),
      key("active", "Dave active key", { owner: owner("dave") }),
      key("orphan", "Orphan key", { owner: owner(null) }),
    ];

    it("shows owner, status and expiry on a revoked other-account key", async () => {
      serveTokens(adminTokens());
      render(<McpPanel />);
      const card = await openKeyCard("Bob revoked key");
      const section = screen.getByText("Keys from other accounts")
        .parentElement as HTMLElement;
      expect(section.contains(card)).toBe(true);
      expect(within(card).getByText(/bob/)).toBeTruthy();
      expect(within(card).getByText(/Revoked/)).toBeTruthy();
      expect(within(card).queryByText(/Active|Expired/)).toBeNull();
      expect(card.textContent).toContain(
        `Expires: ${new Date(future).toLocaleString()}`,
      );
      expect(card.textContent).toContain(
        "agentIntegration.management.scopeRead",
      );
      const revoke = within(card).getByRole("button", { name: "Revoke" });
      expect((revoke as HTMLButtonElement).disabled).toBe(true);
    });

    it("shows Expired with the past expiry and still allows revoking that key", async () => {
      serveTokens(adminTokens());
      http.delete.mockResolvedValue({});
      render(<McpPanel />);
      const card = await openKeyCard("Carol expired key");
      expect(within(card).getByText(/carol/)).toBeTruthy();
      expect(within(card).getByText(/Expired/)).toBeTruthy();
      expect(within(card).queryByText(/Active|Revoked/)).toBeNull();
      expect(card.textContent).toContain(
        `Expires: ${new Date(past).toLocaleString()}`,
      );
      fireEvent.click(within(card).getByRole("button", { name: "Revoke" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Confirm revoke" }),
      );
      await waitFor(() =>
        expect(http.delete).toHaveBeenCalledWith(
          "/agent/admin/v1/mcp/tokens/expired",
        ),
      );
    });

    it("keeps Active, unknown-owner and own-key cards consistent", async () => {
      serveTokens(adminTokens());
      render(<McpPanel />);
      const active = await openKeyCard("Dave active key");
      expect(within(active).getByText(/dave/)).toBeTruthy();
      expect(within(active).getByText(/Active/)).toBeTruthy();
      const orphan = await openKeyCard("Orphan key");
      expect(within(orphan).getByText(/Unknown account/)).toBeTruthy();
      const own = await openKeyCard("Own key");
      const section = screen.getByText("Keys from other accounts")
        .parentElement as HTMLElement;
      expect(section.contains(own)).toBe(false);
      expect(within(own).getByText(/Active/)).toBeTruthy();
      expect(within(own).queryByText(/admin/)).toBeNull();
      expect(own.textContent).toContain(
        `Expires: ${new Date(future).toLocaleString()}`,
      );
    });

    it("hides the other-account section from non-admin responses", async () => {
      serveTokens([key("own", "Own key", { owner: owner("me", true) })], false);
      render(<McpPanel />);
      await openKeyCard("Own key");
      expect(screen.queryByText("Keys from other accounts")).toBeNull();
    });
  });
});
