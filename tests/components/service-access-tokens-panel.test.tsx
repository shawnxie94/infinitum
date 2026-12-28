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

  it("renders paginated token list, creates a token with one-time masked reveal, and revokes it", async () => {
    const user = userEvent.setup();
    const activeToken = {
      id: "tok-1",
      caller: "report-reader",
      name: "日报质量复核",
      tokenPrefix: "inf_pat_Ab12...Yz90",
      scopes: ["quality:read", "daily:read"],
      status: "active",
      expiresAt: "2027-03-28T00:00:00.000Z",
      revokedAt: null,
      lastUsedAt: null,
      createdAt: "2026-12-28T08:00:00.000Z",
      updatedAt: "2026-12-28T08:00:00.000Z",
    };

    const createdToken = {
      id: "tok-2",
      caller: "reader-bot",
      name: "资讯机器人",
      tokenPrefix: "inf_pat_Xy34...Mn78",
      scopes: ["news:read"],
      status: "active",
      expiresAt: "2027-03-28T00:00:00.000Z",
      revokedAt: null,
      lastUsedAt: null,
      createdAt: "2026-12-28T09:00:00.000Z",
      updatedAt: "2026-12-28T09:00:00.000Z",
    };

    let listState: Array<
      Omit<typeof activeToken, "revokedAt"> & { revokedAt: string | null }
    > = [activeToken];

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url.startsWith("/api/admin/settings/access-tokens?") && method === "GET") {
        return new Response(
          JSON.stringify({
            tokens: listState,
            pagination: { page: 1, pageSize: 10, total: listState.length, totalPages: 1 },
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

    expect(await screen.findByText("日报质量复核")).toBeInTheDocument();
    expect(screen.getByText("inf_pat_Ab12...Yz90")).toBeInTheDocument();

    // Open create modal
    await user.click(screen.getByRole("button", { name: /新建令牌/ }));
    const createDialog = screen.getByRole("dialog", { name: "新建服务访问令牌" });
    await user.type(within(createDialog).getByLabelText(/调用方/), "reader-bot");
    await user.type(within(createDialog).getByLabelText(/令牌名称/), "资讯机器人");
    await user.click(screen.getByLabelText(/资讯只读/));
    await user.click(screen.getByRole("button", { name: "创建" }));

    // One-time reveal modal defaults to masked view until toggled
    expect(await screen.findByText("保存访问令牌")).toBeInTheDocument();
    expect(screen.getByTestId("created-token-value").textContent).toContain("已隐藏");
    await user.click(screen.getByRole("button", { name: "显示令牌" }));
    expect(screen.getByTestId("created-token-value").textContent).toBe(
      "inf_pat_Xy34_FAKE_TEST_SECRET_VALUE_Mn78",
    );

    // Closing clears plaintext
    await user.click(screen.getByRole("button", { name: "我已保存" }));
    await waitFor(() => {
      expect(screen.queryByText("保存访问令牌")).not.toBeInTheDocument();
    });
    expect(screen.queryByText("inf_pat_Xy34_FAKE_TEST_SECRET_VALUE_Mn78")).not.toBeInTheDocument();

    // Revoke newly created token
    const revokeButtons = screen.getAllByRole("button", { name: "撤销" });
    await user.click(revokeButtons[0]!);
    expect(await screen.findByText("确认撤销令牌")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认撤销" }));

    await waitFor(() => {
      expect(screen.getByText("已撤销", { selector: "span" })).toBeInTheDocument();
    });
  });
});
