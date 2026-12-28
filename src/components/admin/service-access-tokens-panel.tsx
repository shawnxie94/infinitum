"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { checkboxInputClassName } from "@/components/admin/admin-settings-panel.helpers";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { FormField } from "@/components/ui/form-field";
import {
  IconCheck,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconPlus,
  IconRefresh,
} from "@/components/ui/icons";
import { ModalShell } from "@/components/ui/modal-shell";
import { PaginationControls } from "@/components/ui/pagination-controls";
import { SelectNative } from "@/components/ui/select-native";
import { StatusTag } from "@/components/ui/status-tag";
import { TextInput } from "@/components/ui/text-input";
import { useToast } from "@/components/ui/toast";
import {
  SERVICE_ACCESS_SCOPE_CATALOG,
  type ServiceAccessScope,
} from "@/lib/service-access/scopes";
import type {
  ServiceAccessTokenDTO,
  ServiceAccessTokenSort,
  ServiceAccessTokenStatus,
} from "@/lib/service-access/tokens";

type TokenListResponse = {
  tokens: ServiceAccessTokenDTO[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  summary: {
    total: number;
    active: number;
    revoked: number;
    expired: number;
  };
};

type CreateTokenResponse = {
  plaintextToken: string;
  token: ServiceAccessTokenDTO;
};

type ExpiryPreset = "7" | "30" | "90" | "180" | "365" | "custom" | "never";

const SCOPE_LABEL_MAP = new Map(
  SERVICE_ACCESS_SCOPE_CATALOG.map((item) => [item.scope, item.label]),
);

const STATUS_OPTIONS = [
  { value: "all", label: "全部状态" },
  { value: "active", label: "生效中" },
  { value: "revoked", label: "已撤销" },
  { value: "expired", label: "已过期" },
];

const SORT_OPTIONS: Array<{ value: ServiceAccessTokenSort; label: string }> = [
  { value: "created_desc", label: "最新创建" },
  { value: "created_asc", label: "最早创建" },
  { value: "expires_asc", label: "最近到期" },
  { value: "last_used_desc", label: "最近使用" },
];

const EXPIRY_OPTIONS: Array<{ value: ExpiryPreset; label: string }> = [
  { value: "7", label: "7 天" },
  { value: "30", label: "30 天" },
  { value: "90", label: "90 天" },
  { value: "180", label: "180 天" },
  { value: "365", label: "365 天" },
  { value: "custom", label: "自定义日期" },
  { value: "never", label: "长期有效" },
];

function formatDateTime(value: string | null) {
  if (!value) return "—";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(value));
  } catch {
    return value;
  }
}

function getStatusBadge(status: ServiceAccessTokenStatus) {
  if (status === "active") {
    return { label: "生效中", tone: "success" as const };
  }
  if (status === "expired") {
    return { label: "已过期", tone: "warning" as const };
  }
  return { label: "已撤销", tone: "neutral" as const };
}

async function requestJson<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    ...init,
    cache: "no-store",
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(payload.error || "请求失败");
  }
  return payload;
}

export function ServiceAccessTokensPanel() {
  const { showToast } = useToast();
  const [tokens, setTokens] = useState<ServiceAccessTokenDTO[]>([]);
  const [summary, setSummary] = useState({ total: 0, active: 0, revoked: 0, expired: 0 });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [statusFilter, setStatusFilter] = useState("all");
  const [sort, setSort] = useState<ServiceAccessTokenSort>("created_desc");
  const [searchInput, setSearchInput] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isBusy, setIsBusy] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [callerInput, setCallerInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<ServiceAccessScope[]>([]);
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("90");
  const [customExpiresDate, setCustomExpiresDate] = useState("");

  const [createdReveal, setCreatedReveal] = useState<CreateTokenResponse | null>(null);
  const [revealPlaintext, setRevealPlaintext] = useState(false);
  const [copied, setCopied] = useState(false);

  const [revokeTarget, setRevokeTarget] = useState<ServiceAccessTokenDTO | null>(null);

  const fetchSeqRef = useRef(0);

  const loadTokens = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    setIsLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        sort,
      });
      if (statusFilter !== "all") {
        params.set("status", statusFilter);
      }
      if (appliedSearch) {
        params.set("search", appliedSearch);
      }
      const data = await requestJson<TokenListResponse>(
        `/api/admin/settings/access-tokens?${params.toString()}`,
      );
      if (seq !== fetchSeqRef.current) return;
      setTokens(data.tokens);
      setSummary(data.summary);
      setTotal(data.pagination.total);
      setTotalPages(data.pagination.totalPages);
      if (data.pagination.page !== page) {
        setPage(data.pagination.page);
      }
    } catch (error) {
      if (seq !== fetchSeqRef.current) return;
      showToast(error instanceof Error ? error.message : "加载访问令牌失败", "error");
    } finally {
      if (seq === fetchSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [appliedSearch, page, pageSize, showToast, sort, statusFilter]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  const openCreateModal = () => {
    setCallerInput("");
    setNameInput("");
    setSelectedScopes([]);
    setExpiryPreset("90");
    setCustomExpiresDate("");
    setCreateOpen(true);
  };

  const toggleScope = (scope: ServiceAccessScope) => {
    setSelectedScopes((current) =>
      current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope],
    );
  };

  const handleCreate = async () => {
    const caller = callerInput.trim();
    if (!caller) {
      showToast("请填写调用方标识。", "error");
      return;
    }
    if (selectedScopes.length === 0) {
      showToast("请至少选择一个只读权限范围。", "error");
      return;
    }
    if (expiryPreset === "custom" && !customExpiresDate.trim()) {
      showToast("请选择自定义到期日期。", "error");
      return;
    }

    setIsBusy(true);
    try {
      const payload: Record<string, unknown> = {
        caller,
        name: nameInput.trim() || undefined,
        scopes: selectedScopes,
      };
      if (expiryPreset === "custom") {
        payload.expiresAt = customExpiresDate.trim();
      } else if (expiryPreset === "never") {
        payload.expiresInDays = "never";
      } else {
        payload.expiresInDays = Number.parseInt(expiryPreset, 10);
      }

      const created = await requestJson<CreateTokenResponse>("/api/admin/settings/access-tokens", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setCreateOpen(false);
      setCreatedReveal(created);
      setRevealPlaintext(false);
      setCopied(false);
      setPage(1);
      showToast("访问令牌已创建。", "success");
      await loadTokens();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "创建访问令牌失败", "error");
    } finally {
      setIsBusy(false);
    }
  };

  const handleCopyPlaintext = async () => {
    if (!createdReveal) return;
    try {
      await navigator.clipboard.writeText(createdReveal.plaintextToken);
      setCopied(true);
      showToast("已复制令牌。", "success");
    } catch {
      showToast("复制失败，请手动复制。", "error");
    }
  };

  const closeRevealModal = () => {
    setCreatedReveal(null);
    setRevealPlaintext(false);
    setCopied(false);
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    setIsBusy(true);
    try {
      await requestJson(`/api/admin/settings/access-tokens/${encodeURIComponent(revokeTarget.id)}/revoke`, {
        method: "POST",
      });
      setRevokeTarget(null);
      showToast("令牌已撤销并立即失效。", "success");
      await loadTokens();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "撤销令牌失败", "error");
    } finally {
      setIsBusy(false);
    }
  };

  const applySearch = () => {
    setPage(1);
    setAppliedSearch(searchInput.trim());
  };

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-[var(--foreground)]">访问令牌</h2>
          <span className="rounded-sm bg-[var(--bg-muted)] px-2 py-0.5 text-xs text-[var(--text-2)]">
            生效 {summary.active} / 共 {summary.total}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isLoading || isBusy}
            onClick={() => void loadTokens()}
          >
            <span className="inline-flex items-center gap-1.5">
              <IconRefresh className="h-3.5 w-3.5" />
              <span>刷新</span>
            </span>
          </Button>
          <Button type="button" variant="primary" size="sm" onClick={openCreateModal}>
            <span className="inline-flex items-center gap-1.5">
              <IconPlus className="h-4 w-4" />
              <span>新建令牌</span>
            </span>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="sm:col-span-2 flex gap-2">
          <TextInput
            aria-label="搜索调用方、名称或前缀"
            placeholder="搜索调用方、名称或前缀"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                applySearch();
              }
            }}
            className="flex-1"
          />
          <Button type="button" variant="secondary" size="sm" onClick={applySearch}>
            筛选
          </Button>
        </div>
        <SelectNative
          aria-label="按状态筛选"
          value={statusFilter}
          onChange={(value) => {
            setStatusFilter(String(value));
            setPage(1);
          }}
          options={STATUS_OPTIONS}
        />
        <SelectNative
          aria-label="排序方式"
          value={sort}
          onChange={(value) => {
            setSort(value as ServiceAccessTokenSort);
            setPage(1);
          }}
          options={SORT_OPTIONS}
        />
      </div>

      {isLoading ? (
        <div className="space-y-2 animate-pulse">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="h-20 rounded-sm bg-[var(--bg-muted)]" />
          ))}
        </div>
      ) : tokens.length === 0 ? (
        <EmptyState>
          {summary.total === 0 ? "暂无服务访问令牌。" : "当前筛选条件下无匹配令牌。"}
        </EmptyState>
      ) : (
        <div className="space-y-2">
          {tokens.map((item) => {
            const badge = getStatusBadge(item.status);
            return (
              <div
                key={item.id}
                className="rounded-lg border border-[color:var(--line)] bg-[var(--surface)] px-3 py-3 transition hover:shadow-[0_1px_3px_rgba(0,0,0,0.06)]"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-[var(--text-1)] break-all">
                        {item.name}
                      </h3>
                      <span className="rounded-sm bg-[var(--bg-muted)] px-2 py-0.5 text-xs text-[var(--text-2)]">
                        {item.caller}
                      </span>
                      <StatusTag tone={badge.tone}>{badge.label}</StatusTag>
                      <code className="rounded-sm bg-[var(--bg-muted)] px-2 py-0.5 font-mono text-xs text-[var(--text-2)]">
                        {item.tokenPrefix}
                      </code>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.scopes.map((scope) => (
                        <span
                          key={scope}
                          className="rounded-sm border border-[color:var(--line)] bg-[var(--surface-muted)] px-1.5 py-0.5 text-xs text-[var(--text-2)]"
                        >
                          {SCOPE_LABEL_MAP.get(scope) ?? scope}
                        </span>
                      ))}
                    </div>

                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--text-2)]">
                      <span>创建：{formatDateTime(item.createdAt)}</span>
                      <span>
                        到期：{item.expiresAt ? formatDateTime(item.expiresAt) : "长期有效"}
                      </span>
                      <span>
                        最近使用：{item.lastUsedAt ? formatDateTime(item.lastUsedAt) : "未使用"}
                      </span>
                      {item.revokedAt ? (
                        <span>撤销：{formatDateTime(item.revokedAt)}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {item.status === "active" ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="!text-[var(--danger-ink)] hover:!border-[color:var(--danger-line)] hover:!bg-[var(--danger-surface)] hover:!text-[var(--danger-ink)]"
                        disabled={isBusy}
                        onClick={() => setRevokeTarget(item)}
                      >
                        撤销
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {total > 0 ? (
        <PaginationControls
          totalItems={total}
          page={page}
          totalPages={totalPages}
          pageSize={pageSize}
          pageSizeOptions={[10, 20, 50]}
          onPageChange={setPage}
          onPageSizeChange={(nextSize) => {
            setPageSize(nextSize);
            setPage(1);
          }}
          disabled={isLoading || isBusy}
          itemLabel="个"
          totalLabel="个令牌"
        />
      ) : null}

      <ModalShell
        isOpen={createOpen}
        onClose={() => !isBusy && setCreateOpen(false)}
        title="新建服务访问令牌"
        widthClassName="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={isBusy}
              onClick={() => setCreateOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={isBusy || !callerInput.trim() || selectedScopes.length === 0}
              onClick={() => void handleCreate()}
            >
              创建
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <FormField label="调用方" htmlFor="service-token-caller" required>
            <TextInput
              id="service-token-caller"
              value={callerInput}
              placeholder="如 report-reader、mcp-client"
              maxLength={64}
              onChange={(event) => setCallerInput(event.target.value)}
            />
          </FormField>

          <FormField label="令牌名称" htmlFor="service-token-name">
            <TextInput
              id="service-token-name"
              value={nameInput}
              placeholder="留空则默认同调用方"
              maxLength={80}
              onChange={(event) => setNameInput(event.target.value)}
            />
          </FormField>

          <FormField label="最小只读权限" required>
            <div className="space-y-2 rounded-sm border border-[color:var(--line)] p-3">
              {SERVICE_ACCESS_SCOPE_CATALOG.map((item) => (
                <label
                  key={item.scope}
                  className="flex cursor-pointer items-start gap-2.5 text-sm text-[var(--text-1)]"
                >
                  <input
                    type="checkbox"
                    className={`${checkboxInputClassName} mt-0.5`}
                    checked={selectedScopes.includes(item.scope)}
                    onChange={() => toggleScope(item.scope)}
                  />
                  <span className="min-w-0">
                    <span className="font-medium">{item.label}</span>
                    <span className="ml-1.5 font-mono text-xs text-[var(--text-2)]">
                      {item.scope}
                    </span>
                    <span className="block text-xs text-[var(--text-2)]">
                      {item.description}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </FormField>

          <FormField label="有效期" htmlFor="service-token-expiry">
            <SelectNative
              id="service-token-expiry"
              value={expiryPreset}
              onChange={(value) => setExpiryPreset(value as ExpiryPreset)}
              options={EXPIRY_OPTIONS}
            />
          </FormField>

          {expiryPreset === "custom" ? (
            <FormField label="到期日期" htmlFor="service-token-custom-date" required>
              <TextInput
                id="service-token-custom-date"
                type="date"
                value={customExpiresDate}
                onChange={(event) => setCustomExpiresDate(event.target.value)}
              />
            </FormField>
          ) : null}
        </div>
      </ModalShell>

      <ModalShell
        isOpen={Boolean(createdReveal)}
        onClose={closeRevealModal}
        title="保存访问令牌"
        widthClassName="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" variant="primary" onClick={closeRevealModal}>
              我已保存
            </Button>
          </div>
        }
      >
        {createdReveal ? (
          <div className="space-y-4">
            <p className="text-sm text-[var(--foreground)]">
              明文令牌仅本次展示，关闭后仅保留脱敏标识（{createdReveal.token.tokenPrefix}）。
            </p>
            <div className="flex items-center gap-2 rounded-sm border border-[color:var(--line)] bg-[var(--bg-muted)] px-3 py-2">
              <code
                data-testid="created-token-value"
                className="min-w-0 flex-1 break-all font-mono text-xs text-[var(--foreground)] select-all"
              >
                {revealPlaintext
                  ? createdReveal.plaintextToken
                  : `${createdReveal.token.tokenPrefix}（已隐藏，点击右侧显示或复制）`}
              </code>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-label={revealPlaintext ? "隐藏令牌" : "显示令牌"}
                onClick={() => setRevealPlaintext((current) => !current)}
              >
                {revealPlaintext ? <IconEyeOff className="h-4 w-4" /> : <IconEye className="h-4 w-4" />}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleCopyPlaintext()}
              >
                <span className="inline-flex items-center gap-1">
                  {copied ? <IconCheck className="h-4 w-4" /> : <IconCopy className="h-4 w-4" />}
                  <span>{copied ? "已复制" : "复制"}</span>
                </span>
              </Button>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--text-2)]">
              <span>调用方：{createdReveal.token.caller}</span>
              <span>
                到期：{createdReveal.token.expiresAt ? formatDateTime(createdReveal.token.expiresAt) : "长期有效"}
              </span>
            </div>
          </div>
        ) : null}
      </ModalShell>

      <ModalShell
        isOpen={Boolean(revokeTarget)}
        onClose={() => !isBusy && setRevokeTarget(null)}
        title="确认撤销令牌"
        widthClassName="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={isBusy}
              onClick={() => setRevokeTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="!border-[#991b1b] !bg-[#b91c1c] !text-white hover:!border-[#7f1d1d] hover:!bg-[#991b1b] hover:!text-white active:!bg-[#7f1d1d] focus-visible:!ring-2 focus-visible:!ring-[#ef4444] focus-visible:!ring-offset-2 focus-visible:!ring-offset-[var(--surface)]"
              disabled={isBusy}
              onClick={() => void handleConfirmRevoke()}
            >
              确认撤销
            </Button>
          </div>
        }
      >
        {revokeTarget ? (
          <div className="space-y-3 text-sm">
            <p className="text-[var(--foreground)]">
              即将撤销「{revokeTarget.name}」（{revokeTarget.caller} /{" "}
              <code className="font-mono text-xs">{revokeTarget.tokenPrefix}</code>）。
            </p>
            <p className="rounded-sm border border-[color:var(--danger-line)] bg-[var(--danger-surface)] px-3 py-2 text-[var(--danger-ink)]">
              撤销后该令牌立即失效且不可恢复，所有使用该令牌的 REST 与 MCP 请求将被拒绝。
            </p>
          </div>
        ) : null}
      </ModalShell>
    </section>
  );
}
