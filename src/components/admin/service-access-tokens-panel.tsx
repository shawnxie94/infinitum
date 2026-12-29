"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { checkboxInputClassName } from "@/components/admin/admin-settings-panel.helpers";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { FilterInput } from "@/components/ui/filter-input";
import { FilterSelect } from "@/components/ui/filter-select";
import { FormField } from "@/components/ui/form-field";
import { IconButton } from "@/components/ui/icon-button";
import {
  IconCheck,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconTrash,
} from "@/components/ui/icons";
import { ModalShell } from "@/components/ui/modal-shell";
import { PaginationControls } from "@/components/ui/pagination-controls";
import { SelectField } from "@/components/ui/select-field";
import { StatusBanner } from "@/components/ui/status-banner";
import { StatusTag } from "@/components/ui/status-tag";
import { TextInput } from "@/components/ui/text-input";
import { useToast } from "@/components/ui/toast";
import type { ServiceAccessScope } from "@/lib/service-access/scopes";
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

type CreatedTokenResponse = {
  plaintextToken: string;
  token: ServiceAccessTokenDTO;
};

type ExpiryPreset = "7" | "30" | "90" | "180" | "365" | "custom" | "never";

const SEARCH_DEBOUNCE_MS = 250;

const SCOPE_OPTIONS: ReadonlyArray<{
  scope: ServiceAccessScope;
  label: string;
  hint: string;
}> = [
  { scope: "news:read", label: "资讯与速览", hint: "检索公开资讯、每日速览与事件时间线" },
  { scope: "daily:read", label: "已刊日报", hint: "读取已刊 AI 日报正文与来源" },
  { scope: "quality:read", label: "日报质量", hint: "读取已刊日报单日质量、候选与趋势" },
  { scope: "sources:read", label: "信源统计", hint: "读取启用信源的健康状态与活跃统计" },
  { scope: "pipeline:summary:read", label: "流水线汇总", hint: "读取运行健康、业务流水与当前积压的脱敏统计" },
];

const SCOPE_LABEL_MAP = new Map<string, string>(
  SCOPE_OPTIONS.map((item) => [item.scope, item.label]),
);

const STATUS_OPTIONS = [
  { value: "all", label: "全部状态" },
  { value: "active", label: "生效中" },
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

function formatDate(value: string | null) {
  if (!value) {
    return "长期有效";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function formatDateTime(value: string | null) {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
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

function getDefaultCustomDate() {
  const date = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const payload = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) {
    throw new Error(payload.error || `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

export function ServiceAccessTokensPanel() {
  const { showToast } = useToast();
  const [tokens, setTokens] = useState<ServiceAccessTokenDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sort, setSort] = useState<ServiceAccessTokenSort>("created_desc");
  const [searchInput, setSearchInput] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Create modal state
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [callerInput, setCallerInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<ServiceAccessScope[]>([]);
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("90");
  const [customExpiresDate, setCustomExpiresDate] = useState(getDefaultCustomDate);

  // One-time reveal modal state (never persisted; cleared on close)
  const [createdReveal, setCreatedReveal] = useState<CreatedTokenResponse | null>(null);
  const [revealPlaintext, setRevealPlaintext] = useState(false);
  const [copied, setCopied] = useState(false);

  // On-demand detail & delete modal state
  const [detailTarget, setDetailTarget] = useState<ServiceAccessTokenDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ServiceAccessTokenDTO | null>(null);

  const loadSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const hasFilters = Boolean(searchInput.trim() || statusFilter !== "all" || sort !== "created_desc");

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch) {
      return;
    }
    const timer = window.setTimeout(() => {
      setAppliedSearch(trimmed);
      setPage(1);
    }, trimmed ? SEARCH_DEBOUNCE_MS : 0);

    return () => window.clearTimeout(timer);
  }, [searchInput, appliedSearch]);

  const loadTokens = useCallback(async () => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = ++loadSeqRef.current;

    setIsLoading(true);
    setErrorMessage(null);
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
        { signal: controller.signal },
      );
      if (seq !== loadSeqRef.current) {
        return;
      }
      setTokens(data.tokens);
      setTotal(data.pagination.total);
      setTotalPages(data.pagination.totalPages);
      if (data.pagination.page !== page) {
        setPage(data.pagination.page);
      }
    } catch (error) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) {
        return;
      }
      setErrorMessage(error instanceof Error ? error.message : "加载访问令牌失败");
    } finally {
      if (seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [appliedSearch, page, pageSize, sort, statusFilter]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleClearFilters = () => {
    setSearchInput("");
    setAppliedSearch("");
    setStatusFilter("all");
    setSort("created_desc");
    setPage(1);
  };

  const openCreateModal = () => {
    setCallerInput("");
    setNameInput("");
    setSelectedScopes([]);
    setExpiryPreset("90");
    setCustomExpiresDate(getDefaultCustomDate());
    setIsCreateOpen(true);
  };

  const toggleScope = (scope: ServiceAccessScope) => {
    setSelectedScopes((current) =>
      current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope],
    );
  };

  const handleCreateSubmit = async () => {
    const trimmedCaller = callerInput.trim();
    if (!trimmedCaller) {
      showToast("请填写调用方标识。", "error");
      return;
    }
    if (selectedScopes.length === 0) {
      showToast("请至少选择一项只读权限。", "error");
      return;
    }

    const payload: Record<string, unknown> = {
      caller: trimmedCaller,
      name: nameInput.trim() || undefined,
      scopes: selectedScopes,
    };

    if (expiryPreset === "never") {
      payload.expiresInDays = null;
    } else if (expiryPreset === "custom") {
      if (!customExpiresDate) {
        showToast("请选择自定义到期日期。", "error");
        return;
      }
      payload.expiresAt = customExpiresDate;
    } else {
      payload.expiresInDays = Number.parseInt(expiryPreset, 10);
    }

    setIsBusy(true);
    try {
      const created = await requestJson<CreatedTokenResponse>("/api/admin/settings/access-tokens", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setIsCreateOpen(false);
      setCreatedReveal(created);
      setRevealPlaintext(false);
      setCopied(false);
      showToast("访问令牌已创建。", "success");
      if (page !== 1) {
        setPage(1);
      } else {
        await loadTokens();
      }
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

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const shouldStepBackPage = tokens.length <= 1 && page > 1;
    setIsBusy(true);
    abortControllerRef.current?.abort();
    loadSeqRef.current += 1;
    try {
      await requestJson(`/api/admin/settings/access-tokens/${encodeURIComponent(target.id)}/revoke`, {
        method: "POST",
      });
      setDeleteTarget(null);
      setDetailTarget((current) => (current?.id === target.id ? null : current));
      showToast(
        target.status === "expired" ? "已删除过期令牌。" : "令牌已删除并立即失效。",
        "success",
      );
      if (shouldStepBackPage) {
        setPage(page - 1);
      } else {
        await loadTokens();
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "删除令牌失败", "error");
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="text-lg font-semibold text-[var(--foreground)]">访问令牌</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={!hasFilters || isBusy}
            onClick={handleClearFilters}
          >
            清空筛选
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={isLoading || isBusy}
            onClick={() => void loadTokens()}
          >
            刷新
          </Button>
          <Button type="button" variant="primary" size="md" onClick={openCreateModal}>
            + 新建令牌
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <FilterInput
          id="access-token-filter-keyword"
          label="关键词"
          ariaLabel="令牌关键词"
          placeholder="名称、调用方或前缀"
          value={searchInput}
          onChange={(value) => {
            setSearchInput(value);
            setPage(1);
          }}
        />
        <FilterSelect
          id="access-token-filter-status"
          label="状态"
          ariaLabel="令牌状态"
          value={statusFilter}
          onChange={(value) => {
            setStatusFilter(value);
            setPage(1);
          }}
          options={STATUS_OPTIONS}
          showSearch={false}
        />
        <FilterSelect
          id="access-token-filter-sort"
          label="排序"
          ariaLabel="令牌排序"
          value={sort}
          onChange={(value) => {
            setSort(value as ServiceAccessTokenSort);
            setPage(1);
          }}
          options={SORT_OPTIONS}
          showSearch={false}
        />
      </div>

      {errorMessage ? <StatusBanner tone="error">{errorMessage}</StatusBanner> : null}

      {isLoading && tokens.length === 0 ? (
        <div className="space-y-2.5" aria-busy="true">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="h-[4.5rem] rounded-lg bg-[var(--bg-muted)]" />
          ))}
        </div>
      ) : tokens.length === 0 ? (
        <EmptyState>
          {appliedSearch || statusFilter !== "all"
            ? "暂无匹配的访问令牌。"
            : "暂无访问令牌。"}
        </EmptyState>
      ) : (
        <div className="space-y-2.5">
          {tokens.map((item) => {
            const badge = getStatusBadge(item.status);
            const showCallerSeparately = item.caller.trim() !== item.name.trim();
            return (
              <div
                key={item.id}
                className="rounded-lg border border-[color:var(--line)] bg-[var(--surface)] px-4 py-3.5 transition hover:shadow-[0_1px_3px_rgba(0,0,0,0.06)]"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-[var(--foreground)] break-all">
                        {item.name}
                      </h3>
                      {showCallerSeparately ? (
                        <span className="text-sm text-[var(--text-2)] break-all">
                          {item.caller}
                        </span>
                      ) : null}
                      <StatusTag tone={badge.tone}>{badge.label}</StatusTag>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.scopes.map((scope) => (
                          <span
                            key={scope}
                            className="rounded-sm border border-[color:var(--line)] bg-[var(--surface-muted)] px-2 py-0.5 text-sm text-[var(--text-2)]"
                          >
                            {SCOPE_LABEL_MAP.get(scope) ?? scope}
                          </span>
                        ))}
                      </div>
                      <span className="text-sm text-[var(--text-2)]">
                        {item.expiresAt ? `到期 ${formatDate(item.expiresAt)}` : "长期有效"}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <IconButton
                      variant="secondary"
                      size="sm"
                      title="详情"
                      aria-label={`查看详情：${item.name}`}
                      onClick={() => setDetailTarget(item)}
                    >
                      <IconEye className="h-4 w-4" />
                    </IconButton>
                    {item.status !== "revoked" ? (
                      <IconButton
                        variant="secondary"
                        size="sm"
                        title="删除"
                        aria-label={`删除令牌：${item.name}`}
                        className="!text-[var(--danger-ink)] hover:!bg-[var(--danger-surface)] hover:!text-[var(--danger-ink)]"
                        disabled={isBusy}
                        onClick={() => setDeleteTarget(item)}
                      >
                        <IconTrash className="h-4 w-4" />
                      </IconButton>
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
          disabled={isLoading || isBusy}
          onPageChange={setPage}
          onPageSizeChange={(nextSize) => {
            setPageSize(nextSize);
            setPage(1);
          }}
        />
      ) : null}

      <ModalShell
        isOpen={isCreateOpen}
        onClose={() => !isBusy && setIsCreateOpen(false)}
        title="新建访问令牌"
        widthClassName="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={isBusy}
              onClick={() => setIsCreateOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={isBusy || !callerInput.trim() || selectedScopes.length === 0}
              onClick={() => void handleCreateSubmit()}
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
              placeholder="例如 report-reader"
              maxLength={64}
              onChange={(event) => setCallerInput(event.target.value)}
            />
          </FormField>

          <FormField label="名称" htmlFor="service-token-name">
            <TextInput
              id="service-token-name"
              value={nameInput}
              placeholder="留空则默认使用调用方"
              maxLength={80}
              onChange={(event) => setNameInput(event.target.value)}
            />
          </FormField>

          <FormField label="只读权限" required>
            <div className="grid grid-cols-1 gap-2 rounded-sm border border-[color:var(--line)] p-3 sm:grid-cols-2">
              {SCOPE_OPTIONS.map((item) => (
                <label
                  key={item.scope}
                  title={item.hint}
                  className="flex cursor-pointer items-center gap-2.5 text-sm text-[var(--foreground)]"
                >
                  <input
                    type="checkbox"
                    className={checkboxInputClassName}
                    checked={selectedScopes.includes(item.scope)}
                    onChange={() => toggleScope(item.scope)}
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
          </FormField>

          <FormField label="有效期" htmlFor="service-token-expiry">
            <SelectField
              id="service-token-expiry"
              aria-label="有效期"
              value={expiryPreset}
              showSearch={false}
              onChange={(value) => setExpiryPreset(String(value) as ExpiryPreset)}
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
              明文仅本次显示，关闭后无法再次查看。
            </p>
            <div className="flex items-center gap-2 rounded-sm border border-[color:var(--line)] bg-[var(--bg-muted)] px-3 py-2">
              <code
                data-testid="created-token-value"
                className="min-w-0 flex-1 break-all font-mono text-sm text-[var(--foreground)] select-all"
              >
                {revealPlaintext
                  ? createdReveal.plaintextToken
                  : `${createdReveal.token.tokenPrefix}（已隐藏）`}
              </code>
              <IconButton
                variant="secondary"
                size="sm"
                title={revealPlaintext ? "隐藏令牌" : "显示令牌"}
                aria-label={revealPlaintext ? "隐藏令牌" : "显示令牌"}
                onClick={() => setRevealPlaintext((current) => !current)}
              >
                {revealPlaintext ? <IconEyeOff className="h-4 w-4" /> : <IconEye className="h-4 w-4" />}
              </IconButton>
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
          </div>
        ) : null}
      </ModalShell>

      <ModalShell
        isOpen={Boolean(detailTarget)}
        onClose={() => setDetailTarget(null)}
        title="令牌详情"
        widthClassName="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            {detailTarget && detailTarget.status !== "revoked" ? (
              <Button
                type="button"
                variant="secondary"
                className="!border-[#991b1b] !bg-[#b91c1c] !text-white hover:!border-[#7f1d1d] hover:!bg-[#991b1b] hover:!text-white active:!bg-[#7f1d1d] focus-visible:!ring-2 focus-visible:!ring-[#ef4444] focus-visible:!ring-offset-2 focus-visible:!ring-offset-[var(--surface)]"
                disabled={isBusy}
                onClick={() => {
                  const target = detailTarget;
                  setDetailTarget(null);
                  if (target) {
                    setDeleteTarget(target);
                  }
                }}
              >
                删除令牌
              </Button>
            ) : null}
            <Button type="button" variant="secondary" onClick={() => setDetailTarget(null)}>
              关闭
            </Button>
          </div>
        }
      >
        {detailTarget ? (
          <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-[var(--text-2)]">名称</dt>
              <dd className="mt-0.5 font-medium text-[var(--foreground)] break-all">{detailTarget.name}</dd>
            </div>
            <div>
              <dt className="text-[var(--text-2)]">调用方</dt>
              <dd className="mt-0.5 text-[var(--foreground)] break-all">{detailTarget.caller}</dd>
            </div>
            <div>
              <dt className="text-[var(--text-2)]">状态</dt>
              <dd className="mt-1">
                <StatusTag tone={getStatusBadge(detailTarget.status).tone}>
                  {getStatusBadge(detailTarget.status).label}
                </StatusTag>
              </dd>
            </div>
            <div>
              <dt className="text-[var(--text-2)]">脱敏标识</dt>
              <dd className="mt-0.5 font-mono text-[var(--foreground)] break-all">{detailTarget.tokenPrefix}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-[var(--text-2)]">只读权限</dt>
              <dd className="mt-1 flex flex-wrap gap-1.5">
                {detailTarget.scopes.map((scope) => (
                  <span
                    key={scope}
                    className="rounded-sm border border-[color:var(--line)] bg-[var(--surface-muted)] px-2 py-0.5 text-sm text-[var(--text-2)]"
                  >
                    {SCOPE_LABEL_MAP.get(scope) ?? scope}
                  </span>
                ))}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--text-2)]">创建时间</dt>
              <dd className="mt-0.5 text-[var(--foreground)]">{formatDateTime(detailTarget.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-[var(--text-2)]">到期时间</dt>
              <dd className="mt-0.5 text-[var(--foreground)]">
                {detailTarget.expiresAt ? formatDateTime(detailTarget.expiresAt) : "长期有效"}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--text-2)]">最近使用</dt>
              <dd className="mt-0.5 text-[var(--foreground)]">
                {detailTarget.lastUsedAt ? formatDateTime(detailTarget.lastUsedAt) : "未使用"}
              </dd>
            </div>
          </dl>
        ) : null}
      </ModalShell>

      <ModalShell
        isOpen={Boolean(deleteTarget)}
        onClose={() => !isBusy && setDeleteTarget(null)}
        title="确认删除令牌"
        widthClassName="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={isBusy}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="!border-[#991b1b] !bg-[#b91c1c] !text-white hover:!border-[#7f1d1d] hover:!bg-[#991b1b] hover:!text-white active:!bg-[#7f1d1d] focus-visible:!ring-2 focus-visible:!ring-[#ef4444] focus-visible:!ring-offset-2 focus-visible:!ring-offset-[var(--surface)]"
              disabled={isBusy}
              onClick={() => void handleConfirmDelete()}
            >
              确认删除
            </Button>
          </div>
        }
      >
        {deleteTarget ? (
          <div className="space-y-3 text-sm">
            <p className="text-[var(--foreground)]">
              即将删除「{deleteTarget.name}」
              {deleteTarget.caller.trim() !== deleteTarget.name.trim()
                ? `（${deleteTarget.caller}）`
                : ""}
              。
            </p>
            {deleteTarget.status === "expired" ? (
              <p className="rounded-sm border border-[color:var(--line)] bg-[var(--surface-muted)] px-3 py-2 text-[var(--text-2)]">
                该令牌已过期，删除后将从列表中移除且不可恢复。
              </p>
            ) : (
              <p className="rounded-sm border border-[color:var(--danger-line)] bg-[var(--danger-surface)] px-3 py-2 text-[var(--danger-ink)]">
                删除后令牌将立即失效，使用该令牌的请求将被拒绝。
              </p>
            )}
          </div>
        ) : null}
      </ModalShell>
    </section>
  );
}
