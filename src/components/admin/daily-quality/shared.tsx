import { createPortal } from "react-dom";
import { ModalShell } from "@/components/ui/modal-shell";
import styles from "./quality.module.css";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PaginationControls } from "@/components/ui/pagination-controls";
import { SelectableButton } from "@/components/ui/selectable-button";

export type Navigate = (patch: Record<string, string | number | null>, anchor?: string) => void;
export type Navigation = { params: URLSearchParams; go: Navigate };
export const stages: Record<string, string> = {
  no_daily_evidence: "缺当日证据",
  current_duplicate: "当期重复",
  recent_duplicate: "历史去重",
  unsampled: "未采样",
  assess_duplicate: "评估重复",
  assess_rejected: "评估未通过",
  plan_unselected: "规划未选",
  section_cut: "栏目上限裁剪",
  global_cut: "总量裁剪",
  cut_unknown: "裁剪原因未知",
  write_omitted: "修复移除",
  retained: "保留未引用",
  cited: "正文引用",
  unknown: "阶段未知",
};
export function stageName(key: string, referencesKnown: boolean) {
  if (key === "retained" && !referencesKnown) return "保留 · 引用未知";
  return stages[key] ?? key;
}

const labels: Record<string, string> = {
  ...stages,
  generated: "已生成",
  partial: "部分成稿",
  cancelled: "已取消",
  failed: "失败",
  skipped: "跳过",
  queued: "排队中",
  running: "运行中",
  succeeded: "成功",
  completed: "完成",
  disabled: "未启用",
  passed: "通过",
  rejected: "未通过",
  unavailable: "不可用",
  linked: "引用有来源",
  missing_source: "引用缺来源行",
  not_cited: "未引用",
  unknown: "未知",
  duplicate: "重复",
  follow_up: "跟进",
  uncertain: "待复核",
  new: "新事件",
  provider: "实测",
  estimated: "估计",
  mixed: "混合",
  "hot-topics": "热点",
  assess: "评估",
  plan: "规划",
  write: "写作",
  repair: "修复",
  review: "审核",
  persist: "保存",
  prepare: "准备",
  merge: "合并",
  validate: "校验",
  plan_validate: "规划校验",
  persist_publish: "保存与发布",
  generate: "生成",
  task_finished: "任务结束",
  pending: "待执行",
};
export function label(key?: string | null) {
  return key ? (labels[key] ?? labels[key.replace(/^daily_report_/, "")] ?? key) : "未知";
}
export function duration(ms?: number | null) {
  return ms == null ? "未知" : (ms / 1000).toFixed(1) + " 秒";
}
export function percent(n: number, d: number) {
  return d ? Number(((100 * n) / d).toFixed(1)) + "%" : "不适用";
}
export function ratio(pair?: number[] | null) {
  return pair ? percent(pair[0], pair[1]) + " · " + pair.join("/") : "未知";
}
/** Drops the year when both dates share it. */
export function shortDate(date: string, reference?: string) {
  return reference && date.slice(0, 5) === reference.slice(0, 5) ? date.slice(5) : date;
}

type Loaded<T> = { query: string; revision: number; data?: T; error?: string; auth?: boolean };

/** Fetches one quality query; the result is tied to the query string so stale data never shows. */
export function useQuality<T>(query: string | null, revision = 0) {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Loaded<T>>();
  const targetRevision = revision + retry;
  useEffect(() => {
    if (query == null) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await fetch("/api/admin/quality/daily?" + query, { signal, cache: "no-store" });
        const data = await response.json();
        if (signal.aborted) return;
        if (response.ok) setResult({ query: query!, revision: targetRevision, data });
        else
          setResult({
            query: query!,
            revision: targetRevision,
            error: response.status === 400 ? data.error : "查询失败",
            auth: [401, 403].includes(response.status),
          });
      } catch {
        if (!signal.aborted) setResult({ query: query!, revision: targetRevision, error: "无法加载日报质量记录" });
      }
    }
    void load();
    return () => controller.abort();
  }, [query, targetRevision]);
  const current = query != null && result?.query === query ? result : undefined;
  const loading = query != null && (result?.query !== query || result.revision !== targetRevision);
  return {
    data: current?.data,
    state: current,
    loading,
    reload: () => {
      if (loading) return;
      setRetry((n) => n + 1);
    },
  };
}

/** Loading, permission and error states shared by every quality request. */
export function Pending<T>({ loaded }: { loaded: ReturnType<typeof useQuality<T>> }) {
  const { state, loading, reload } = loaded;
  if (!state || loading)
    return (
      <p role="status" className={styles.loading}>
        正在加载…
      </p>
    );
  if (state.auth)
    return (
      <EmptyState>
        <span role="alert">
          需要管理员权限。<a href="/login?redirect=/admin">重新登录</a>
        </span>
      </EmptyState>
    );
  return (
    <EmptyState
      action={
        <Button size="sm" onClick={reload}>
          重试
        </Button>
      }
    >
      <span role="alert">{state.error}</span>
    </EmptyState>
  );
}

export function Query<T>({ query, children }: { query: string; children: (data: T) => ReactNode }) {
  const loaded = useQuality<T>(query);
  return loaded.data === undefined ? <Pending loaded={loaded} /> : children(loaded.data);
}

/** Title on the left, light outlined actions on the right, as in the other admin panels. */
export function Header({
  title,
  children,
  refresh,
}: {
  title: string;
  children?: ReactNode;
  refresh?: ReactNode;
}) {
  if (!refresh) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-[var(--foreground)]">{title}</h2>
        {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
      </div>
    );
  }
  return (
    <div className={styles.headerWrap}>
      <div className={styles.pageHeader}>
        <h2 className="text-lg font-semibold text-[var(--foreground)]">{title}</h2>
        {children && <div className={styles.pageActions}>{children}</div>}
        <div className={styles.pageRefresh}>{refresh}</div>
      </div>
    </div>
  );
}

export function Pager({
  data,
  onChange,
}: {
  data: { page: number; pageSize: number; total: number };
  onChange: (page: number, size: number) => void;
}) {
  const { page, pageSize, total } = data;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (page > totalPages)
    return (
      <Button size="sm" className="mt-4" onClick={() => onChange(totalPages, pageSize)}>
        返回第 {totalPages} 页
      </Button>
    );
  return (
    <PaginationControls
      className="mt-4"
      page={page}
      pageSize={pageSize}
      totalItems={total}
      totalPages={totalPages}
      onPageChange={(p) => onChange(p, pageSize)}
      onPageSizeChange={(s) => onChange(1, s)}
    />
  );
}

/** Pill switcher used inside dialogs. */
export function Tabs<K extends string>({
  items,
  value,
  onChange,
  label: name,
}: {
  items: readonly K[];
  value: K;
  onChange: (key: K) => void;
  label: string;
}) {
  return (
    <div className={styles.pills} role="group" aria-label={name}>
      {items.map((key) => (
        <SelectableButton
          key={key}
          variant="pill"
          className="!px-3 !py-1.5"
          active={value === key}
          aria-pressed={value === key}
          onClick={() => onChange(key)}
        >
          {key}
        </SelectableButton>
      ))}
    </div>
  );
}

export function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className={styles.fact}>
      <span>{name}</span>
      <div>{children}</div>
    </div>
  );
}

export function Inspector({
  title,
  trigger,
  children,
  className,
  wide,
  renderTrigger,
}: {
  title: string;
  trigger?: ReactNode;
  className?: string;
  wide?: boolean;
  /** Custom opener, e.g. a header Button; it receives the open callback. */
  renderTrigger?: (open: () => void) => ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <>
      {renderTrigger ? (
        renderTrigger(() => setOpen(true))
      ) : (
        <button
          type="button"
          aria-haspopup="dialog"
          className={className ?? styles.link}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setOpen(true);
          }}
        >
          {trigger ?? title}
        </button>
      )}
      {open &&
        createPortal(
          <div className={styles.root}>
            <ModalShell
              isOpen
              onClose={close}
              title={title}
              widthClassName={wide ? "max-w-4xl" : "max-w-2xl"}
              overlayClassName={styles.overlay}
              panelClassName={styles.panel}
              headerClassName={styles.header}
              bodyClassName={styles.body}
            >
              {children(close)}
            </ModalShell>
          </div>,
          document.body,
        )}
    </>
  );
}
