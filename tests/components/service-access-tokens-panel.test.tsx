import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceAccessTokensPanel } from "@/components/admin/service-access-tokens-panel";
import { ToastProvider } from "@/components/ui/toast";

describe("ServiceAccessTokensPanel", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reuses shared filters, deduplicates identical caller/name, shows details on demand, creates with masked reveal, and revokes", async () => {
    const user = userEvent.setup();
    const sameNameToken = {
      id: "tok-1",
      caller: "report-reader",
      name: "report-reader",
      tokenPrefix: "inf_pat_Ab12...Yz90",
      scopes: ["quality:read", "daily:read"],
      status: "active",
      expiresAt: "2027-03-28T00:00:00.000Z",
      revokedAt: null as string | null,
      lastUsedAt: "2026-12-28T09:30:00.000Z" as string | null,
      createdAt: "2026-12-28T08:00:00.000Z",
      updatedAt: "2026-12-28T08:00:00.000Z",
    };

    const createdToken = {
      id: "tok-2",
      caller: "digest-sync",
      name: "资讯同步",
      tokenPrefix: "inf_pat_Xy34...Mn78",
      scopes: ["news:read"],
      status: "active",
      expiresAt: "2027-03-28T00:00:00.000Z",
      revokedAt: null as string | null,
      lastUsedAt: null as string | null,
      createdAt: "2026-12-28T09:00:00.000Z",
      updatedAt: "2026-12-28T09:00:00.000Z",
    };

    let listState = [sameNameToken];

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.startsWith("/api/admin/settings/access-tokens?") && method === "GET") {
        const parsed = new URL(url, "http://localhost");
        const status = parsed.searchParams.get("status");
        const search = parsed.searchParams.get("search")?.toLowerCase() ?? "";
        const filtered = listState.filter((item) => {
          if (status && status !== "all" && item.status !== status) return false;
          if (
            search &&
            !item.name.toLowerCase().includes(search) &&
            !item.caller.toLowerCase().includes(search) &&
            !item.tokenPrefix.toLowerCase().includes(search)
          ) {
            return false;
          }
          return true;
        });
        return new Response(
          JSON.stringify({
            tokens: filtered,
            pagination: { page: 1, pageSize: 10, total: filtered.length, totalPages: 1 },
            summary: {
              total: listState.length,
              active: listState.filter((t) => t.status === "active").length,
              revoked: listState.filter((t) => t.status === "revoked").length,
              expired: 0,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/admin/settings/access-tokens" && method === "POST") {
        listState = [createdToken, ...listState];
        return new Response(
          JSON.stringify({
            plaintextToken: "inf_pat_Xy34_FAKE_TEST_SECRET_VALUE_Mn78",
            token: createdToken,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/admin/settings/access-tokens/tok-2/revoke" && method === "POST") {
        listState = listState.map((t) =>
          t.id === "tok-2"
            ? { ...t, status: "revoked", revokedAt: "2026-12-28T10:00:00.000Z" }
            : t,
        );
        return new Response(
          JSON.stringify({ token: listState.find((t) => t.id === "tok-2") }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });

    render(
      <ToastProvider>
        <ServiceAccessTokensPanel />
      </ToastProvider>,
    );

    // Identical caller & name appears once, secondary prefix is hidden until detail modal opens
    expect(await screen.findAllByText("report-reader")).toHaveLength(1);
    expect(screen.queryByText("inf_pat_Ab12...Yz90")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "筛选" })).not.toBeInTheDocument();

    // Open on-demand detail modal to inspect masked prefix and timestamps
    await user.click(screen.getByRole("button", { name: "查看详情：report-reader" }));
    const detailDialog = screen.getByRole("dialog", { name: "令牌详情" });
    expect(within(detailDialog).getByText("inf_pat_Ab12...Yz90")).toBeInTheDocument();
    await user.click(within(detailDialog).getAllByRole("button", { name: "关闭" }).at(-1)!);

    // Test labeled FilterSelect + 清空筛选
    const clearBtn = screen.getByRole("button", { name: "清空筛选" });
    expect(clearBtn).toBeDisabled();
    await user.selectOptions(screen.getByLabelText("令牌状态"), "revoked");
    expect(await screen.findByText("暂无匹配的访问令牌。")).toBeInTheDocument();
    expect(clearBtn).toBeEnabled();
    await user.click(clearBtn);
    expect(await screen.findByText("report-reader")).toBeInTheDocument();

    // Open create modal: verify neutral placeholder & concise Chinese scope labels without technical IDs
    await user.click(screen.getByRole("button", { name: "+ 新建令牌" }));
    const createDialog = screen.getByRole("dialog", { name: "新建访问令牌" });
    const callerField = within(createDialog).getByLabelText(/调用方/);
    expect(callerField).toHaveAttribute("placeholder", "例如 report-reader");
    expect(within(createDialog).queryByText("news:read")).not.toBeInTheDocument();
    await user.type(callerField, "digest-sync");
    await user.type(within(createDialog).getByLabelText("名称"), "资讯同步");
    await user.click(within(createDialog).getByLabelText("资讯与速览"));
    await user.click(within(createDialog).getByRole("button", { name: "创建" }));

    // Reveal modal shows masked value by default, never exposes plaintext until toggled
    const tokenEl = await screen.findByTestId("created-token-value");
    expect(tokenEl.textContent).toContain("inf_pat_Xy34...Mn78");
    expect(tokenEl.textContent).not.toContain("FAKE_TEST_SECRET_VALUE");

    await user.click(screen.getByRole("button", { name: "显示令牌" }));
    expect(tokenEl.textContent).toBe("inf_pat_Xy34_FAKE_TEST_SECRET_VALUE_Mn78");

    await user.click(screen.getByRole("button", { name: "我已保存" }));
    expect(screen.queryByTestId("created-token-value")).not.toBeInTheDocument();

    // Distinct caller & name both appear on card
    expect(screen.getByText("资讯同步")).toBeInTheDocument();
    expect(screen.getByText("digest-sync")).toBeInTheDocument();

    // Revoke the newly created token via right-side icon button
    await user.click(screen.getByRole("button", { name: "撤销令牌：资讯同步" }));
    await user.click(screen.getByRole("button", { name: "确认撤销" }));

    await waitFor(() => {
      expect(screen.getByText("已撤销", { selector: "span" })).toBeInTheDocument();
    });
  });
});
