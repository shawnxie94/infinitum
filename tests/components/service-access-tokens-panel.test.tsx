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

  it("reuses shared filters, hides revoked filter, deletes both active and expired tokens, and keeps details on demand", async () => {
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

    const expiredToken = {
      id: "tok-expired",
      caller: "archive-reader",
      name: "历史归档读取",
      tokenPrefix: "inf_pat_Ex56...Pq12",
      scopes: ["daily:read"],
      status: "expired",
      expiresAt: "2026-12-01T00:00:00.000Z",
      revokedAt: null as string | null,
      lastUsedAt: null as string | null,
      createdAt: "2026-11-01T08:00:00.000Z",
      updatedAt: "2026-11-01T08:00:00.000Z",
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

    let listState = [sameNameToken, expiredToken];

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.startsWith("/api/admin/settings/access-tokens?") && method === "GET") {
        const parsed = new URL(url, "http://localhost");
        const status = parsed.searchParams.get("status");
        const search = parsed.searchParams.get("search")?.toLowerCase() ?? "";
        const visible = listState.filter((item) => item.status !== "revoked");
        const filtered = visible.filter((item) => {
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
              total: visible.length,
              active: visible.filter((t) => t.status === "active").length,
              revoked: 0,
              expired: visible.filter((t) => t.status === "expired").length,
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

      const revokeMatch = url.match(/^\/api\/admin\/settings\/access-tokens\/([^/]+)\/revoke$/);
      if (revokeMatch && method === "POST") {
        const id = decodeURIComponent(revokeMatch[1]!);
        listState = listState.map((t) =>
          t.id === id
            ? { ...t, status: "revoked", revokedAt: "2026-12-28T10:00:00.000Z" }
            : t,
        );
        return new Response(
          JSON.stringify({ token: listState.find((t) => t.id === id) }),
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
    expect(screen.getByText("历史归档读取")).toBeInTheDocument();
    expect(screen.queryByText("inf_pat_Ab12...Yz90")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "筛选" })).not.toBeInTheDocument();

    // Status filter has no "已撤销" option; "已过期" remains filterable
    const statusSelect = screen.getByLabelText("令牌状态");
    expect(within(statusSelect).queryByRole("option", { name: "已撤销" })).not.toBeInTheDocument();
    expect(within(statusSelect).getByRole("option", { name: "已过期" })).toBeInTheDocument();

    // Open on-demand detail modal to inspect masked prefix and timestamps
    await user.click(screen.getByRole("button", { name: "查看详情：report-reader" }));
    const detailDialog = screen.getByRole("dialog", { name: "令牌详情" });
    expect(within(detailDialog).getByText("inf_pat_Ab12...Yz90")).toBeInTheDocument();
    expect(within(detailDialog).getByRole("button", { name: "删除令牌" })).toBeInTheDocument();
    await user.click(within(detailDialog).getAllByRole("button", { name: "关闭" }).at(-1)!);

    // Test labeled FilterSelect ("已过期") + 清空筛选
    const clearBtn = screen.getByRole("button", { name: "清空筛选" });
    expect(clearBtn).toBeDisabled();
    await user.selectOptions(statusSelect, "expired");
    await waitFor(() => {
      expect(screen.queryByText("report-reader")).not.toBeInTheDocument();
    });
    expect(screen.getByText("历史归档读取")).toBeInTheDocument();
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
    expect(within(createDialog).getByLabelText("流水线汇总")).not.toBeChecked();
    expect(within(createDialog).getAllByRole("checkbox").filter((box) => (box as HTMLInputElement).checked)).toHaveLength(0);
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

    // Delete active token: confirmation clearly warns immediate invalidation and removes it from list
    await user.click(screen.getByRole("button", { name: "删除令牌：资讯同步" }));
    const activeDeleteDialog = screen.getByRole("dialog", { name: "确认删除令牌" });
    expect(within(activeDeleteDialog).getByText(/立即失效/)).toBeInTheDocument();
    await user.click(within(activeDeleteDialog).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.queryByText("资讯同步")).not.toBeInTheDocument();
    });

    // Delete expired token: confirmation does NOT claim still valid and removes it from list
    await user.click(screen.getByRole("button", { name: "删除令牌：历史归档读取" }));
    const expiredDeleteDialog = screen.getByRole("dialog", { name: "确认删除令牌" });
    expect(within(expiredDeleteDialog).getByText(/该令牌已过期/)).toBeInTheDocument();
    expect(within(expiredDeleteDialog).queryByText(/立即失效/)).not.toBeInTheDocument();
    await user.click(within(expiredDeleteDialog).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.queryByText("历史归档读取")).not.toBeInTheDocument();
    });
    expect(screen.getByText("report-reader")).toBeInTheDocument();
  });

  it("steps back to previous page when deleting the last item on the last page, and does not falsely delete on cancel or failure", async () => {
    const user = userEvent.setup();
    const makeToken = (index: number) => ({
      id: `tok-p-${index}`,
      caller: `caller-${index}`,
      name: `令牌 ${index}`,
      tokenPrefix: `inf_pat_p${String(index).padStart(3, "0")}...9999`,
      scopes: ["news:read"],
      status: "active" as const,
      expiresAt: "2027-03-28T00:00:00.000Z",
      revokedAt: null as string | null,
      lastUsedAt: null as string | null,
      createdAt: `2026-12-${String(index).padStart(2, "0")}T08:00:00.000Z`,
      updatedAt: `2026-12-${String(index).padStart(2, "0")}T08:00:00.000Z`,
    });

    // 11 items -> page 1 has 10 items, page 2 has 1 item ("令牌 11")
    let visibleTokens = Array.from({ length: 11 }, (_, idx) => makeToken(idx + 1));
    let failNextRevoke = true;
    const requestedUrls: string[] = [];

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.startsWith("/api/admin/settings/access-tokens?") && method === "GET") {
        requestedUrls.push(url);
        const parsed = new URL(url, "http://localhost");
        const pageSize = Number(parsed.searchParams.get("pageSize") ?? "10");
        const total = visibleTokens.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const page = Math.min(Number(parsed.searchParams.get("page") ?? "1"), totalPages);
        const start = (page - 1) * pageSize;
        return new Response(
          JSON.stringify({
            tokens: visibleTokens.slice(start, start + pageSize),
            pagination: { page, pageSize, total, totalPages },
            summary: { total, active: total, revoked: 0, expired: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const revokeMatch = url.match(/^\/api\/admin\/settings\/access-tokens\/([^/]+)\/revoke$/);
      if (revokeMatch && method === "POST") {
        if (failNextRevoke) {
          failNextRevoke = false;
          return new Response(JSON.stringify({ error: "模拟删除失败" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        const id = decodeURIComponent(revokeMatch[1]!);
        visibleTokens = visibleTokens.filter((item) => item.id !== id);
        return new Response(JSON.stringify({ token: { id, status: "revoked" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });

    render(
      <ToastProvider>
        <ServiceAccessTokensPanel />
      </ToastProvider>,
    );

    expect(await screen.findByText("令牌 1")).toBeInTheDocument();

    // Change sort to created_asc so we can verify sort is preserved after deleting on page 2
    await user.selectOptions(screen.getByLabelText("令牌排序"), "created_asc");
    await user.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("令牌 11")).toBeInTheDocument();

    // 1. Cancel must not delete
    await user.click(screen.getByRole("button", { name: "删除令牌：令牌 11" }));
    const cancelDialog = screen.getByRole("dialog", { name: "确认删除令牌" });
    await user.click(within(cancelDialog).getByRole("button", { name: "取消" }));
    expect(screen.getByText("令牌 11")).toBeInTheDocument();

    // 2. Failed request must not remove token from list
    await user.click(screen.getByRole("button", { name: "删除令牌：令牌 11" }));
    const failDialog = screen.getByRole("dialog", { name: "确认删除令牌" });
    await user.click(within(failDialog).getByRole("button", { name: "确认删除" }));
    expect(await screen.findByText("模拟删除失败")).toBeInTheDocument();
    expect(screen.getByText("令牌 11")).toBeInTheDocument();

    // 3. Successful delete on last page steps back to page 1 and preserves sort=created_asc
    await user.click(within(failDialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByText("令牌 11")).not.toBeInTheDocument();
      expect(screen.getByText("令牌 1")).toBeInTheDocument();
    });
    const lastGetUrl = requestedUrls.at(-1) ?? "";
    expect(lastGetUrl).toContain("page=1");
    expect(lastGetUrl).toContain("sort=created_asc");
  });

  it("ignores stale in-flight list responses after delete and closes detail modal cleanly", async () => {
    const user = userEvent.setup();
    const tokenA = {
      id: "tok-stale",
      caller: "stale-reader",
      name: "延迟竞态令牌",
      tokenPrefix: "inf_pat_st01...0001",
      scopes: ["news:read"],
      status: "active" as const,
      expiresAt: null as string | null,
      revokedAt: null as string | null,
      lastUsedAt: null as string | null,
      createdAt: "2026-12-28T08:00:00.000Z",
      updatedAt: "2026-12-28T08:00:00.000Z",
    };

    let deleted = false;
    let getCount = 0;
    let resolveStaleGet: ((res: Response) => void) | null = null;

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.startsWith("/api/admin/settings/access-tokens?") && method === "GET") {
        getCount += 1;
        // 2nd GET (manual refresh) hangs until after delete completes
        if (getCount === 2) {
          return await new Promise<Response>((resolve) => {
            resolveStaleGet = resolve;
          });
        }
        const visible = deleted ? [] : [tokenA];
        return new Response(
          JSON.stringify({
            tokens: visible,
            pagination: { page: 1, pageSize: 10, total: visible.length, totalPages: 1 },
            summary: { total: visible.length, active: visible.length, revoked: 0, expired: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "/api/admin/settings/access-tokens/tok-stale/revoke" && method === "POST") {
        deleted = true;
        return new Response(JSON.stringify({ token: { ...tokenA, status: "revoked" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    });

    render(
      <ToastProvider>
        <ServiceAccessTokensPanel />
      </ToastProvider>,
    );

    expect(await screen.findByText("延迟竞态令牌")).toBeInTheDocument();

    // Trigger a slow refresh GET that will resolve late with stale pre-delete data
    await user.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(resolveStaleGet).not.toBeNull();
    });

    // Open detail modal and delete from inside it
    await user.click(screen.getByRole("button", { name: "查看详情：延迟竞态令牌" }));
    const detailDialog = screen.getByRole("dialog", { name: "令牌详情" });
    await user.click(within(detailDialog).getByRole("button", { name: "删除令牌" }));
    const confirmDialog = screen.getByRole("dialog", { name: "确认删除令牌" });
    await user.click(within(confirmDialog).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.queryByText("延迟竞态令牌")).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "令牌详情" })).not.toBeInTheDocument();
    });

    // Now resolve the stale pre-delete GET response: it MUST be ignored and not resurrect the token
    resolveStaleGet!(
      new Response(
        JSON.stringify({
          tokens: [tokenA],
          pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
          summary: { total: 1, active: 1, revoked: 0, expired: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("暂无访问令牌。")).toBeInTheDocument();
    });
    expect(screen.queryByText("延迟竞态令牌")).not.toBeInTheDocument();
  });
});
