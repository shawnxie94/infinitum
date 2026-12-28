"use client";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import type { QualityDay, QualityRuns } from "@/lib/daily-report/quality-query";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusTag } from "@/components/ui/status-tag";
import { Button } from "@/components/ui/button";
import { Header, Inspector, Pager, Pending, Query, label, useQuality, type Navigate, type Navigation } from "./shared";
import { Trend } from "./trend";
import { Detail } from "./detail";
import { Candidates, ReviewFilters, candidatesQuery, reviewFilter, type CandidatesResult } from "./candidates";
import styles from "./quality.module.css";

// The admin sidebar switches between 单日复核 and 质量趋势; cross-day review is a scope of the former,
// so old view=crossDay links land there.
const reset = {
  search: null,
  id: null,
  runs: null,
  filter: null,
  q: null,
  page: null,
  sort: null,
  number: null,
};
function versionName(run?: QualityRuns["items"][number]) {
  if (!run) return "指定版本";
  if (run.revisionNo != null) return `修订 ${run.revisionNo}`;
  if (run.id.startsWith("legacy:")) return "历史原稿";
  return run.revisionId ? "历史修订" : label(run.outcome) + "运行";
}
export function DailyQuality() {
  const search = useSearchParams();
  const params = new URLSearchParams(search.get("section") === "quality" ? search.toString() : "");
  const needsLatest = !params.has("date") && params.get("view") !== "trend";
  const latestQuery = useQuality<{ latest: string | null }>(needsLatest ? "view=latest" : null);
  if (needsLatest && !latestQuery.data) {
    return (
      <div className={styles.root + " space-y-6"} id="daily-quality">
        <Pending loaded={latestQuery} />
      </div>
    );
  }
  return (
    <Panel
      params={params}
      latest={needsLatest ? latestQuery.data?.latest : undefined}
      reloadLatest={needsLatest ? latestQuery.reload : undefined}
      latestLoading={latestQuery.loading}
    />
  );
}

function Panel({
  params,
  latest,
  reloadLatest,
  latestLoading,
}: {
  params: URLSearchParams;
  latest?: string | null;
  reloadLatest?: () => void;
  latestLoading: boolean;
}) {
  const view = params.get("view") === "crossDay" ? "crossDay" : params.get("view") === "trend" ? "trend" : "day";
  const date = params.get("date") || latest || params.get("to") || getTodayDailyReportDate();
  const go: Navigate = (patch, anchor) => {
    const next = new URLSearchParams(params);
    if (view !== "trend") next.set("date", date);
    next.set("tab", "monitoring");
    next.set("section", "quality");
    for (const [key, value] of Object.entries(patch)) {
      if (value == null || value === "") next.delete(key);
      else next.set(key, String(value));
    }
    window.history.pushState(null, "", "?" + next);
    if (anchor) requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView?.({ block: "start" }));
  };
  const open = (day: string) => go({ ...reset, view: "day", date: day }, "daily-quality");
  return (
    <div className={styles.root + " space-y-6"} id="daily-quality">
      {view === "trend" ? (
        <Trend {...{ params, go, open }} />
      ) : (
        <Review {...{ params, go, date, cross: view === "crossDay", none: latest === null, reloadLatest, latestLoading }} />
      )}
    </div>
  );
}

type DayResult = QualityDay | { missing: true; report?: { status: string } | null };

function Review({
  params,
  go,
  date,
  cross,
  none,
  reloadLatest,
  latestLoading,
}: Navigation & {
  date: string;
  cross: boolean;
  none: boolean;
  reloadLatest?: () => void;
  latestLoading: boolean;
}) {
  const id = params.get("id");
  const query = new URLSearchParams({ view: "day", date, ...(id && { id }) });
  const [refreshTick, setRefreshTick] = useState(0);
  const loaded = useQuality<DayResult>(none ? null : query.toString(), refreshTick);
  const data = loaded.data && !("missing" in loaded.data) ? loaded.data : undefined;
  const listLoaded = useQuality<CandidatesResult>(candidatesQuery(data, params, cross), refreshTick);
  const f = reviewFilter(params, data, cross);
  const refreshing = latestLoading || loaded.loading || listLoaded.loading;
  const handleRefresh = () => {
    if (refreshing) return;
    if (none) reloadLatest?.();
    else setRefreshTick((n) => n + 1);
  };
  return (
    <>
      <Header
        title="单日复核"
        refresh={
          <Button variant="secondary" disabled={refreshing} aria-busy={refreshing || undefined} onClick={handleRefresh}>
            刷新
          </Button>
        }
      >
        <Inspector
          title="生成详情"
          wide
          key={data?.id}
          renderTrigger={(show) => (
            <Button variant="secondary" aria-haspopup="dialog" disabled={!data} onClick={show}>
              生成详情
            </Button>
          )}
        >
          {(close) =>
            data && (
              <Detail
                data={data}
                go={(patch, anchor) => {
                  close();
                  // Stage links in the detail address the whole edition, not the cross-day subset.
                  go({ view: "day", ...patch }, anchor);
                }}
              />
            )
          }
        </Inspector>
        <Inspector
          title="修订记录"
          key={date}
          renderTrigger={(show) => (
            <Button variant="secondary" aria-haspopup="dialog" disabled={none} onClick={show}>
              修订记录
            </Button>
          )}
        >
          {(close) => <Versions {...{ date, params, go }} close={close} />}
        </Inspector>
        <Button variant="secondary" disabled={!f.active} onClick={() => go(f.cleared)}>
          清空筛选
        </Button>
      </Header>

      <ReviewFilters {...{ date, data, params, go, cross, reset }} />

      {none ? (
        <EmptyState>暂无已刊日报</EmptyState>
      ) : !loaded.data ? (
        <Pending loaded={loaded} />
      ) : !data ? (
        <EmptyState>
          {"missing" in loaded.data && loaded.data.report?.status === "published" && !id
            ? "本期已刊，暂无追踪记录"
            : !id && "missing" in loaded.data && !loaded.data.report
              ? "当日暂无已刊日报"
              : "此版本暂无追踪记录"}
        </EmptyState>
      ) : (
        <div>
          {!data.effective && (
            <div className={styles.notice}>
              <StatusTag tone="info">
                {data.id.startsWith("run:") ? label(data.outcome) + "运行" : "非当前版本"}
              </StatusTag>
              {id && (
                <button type="button" className={styles.link} onClick={() => go({ ...reset })}>
                  返回当前版本
                </button>
              )}
            </div>
          )}
          <Candidates {...{ data, params, go, cross }} loaded={listLoaded} />
        </div>
      )}
    </>
  );
}

function Versions({ date, params, go, close }: Navigation & { date: string; close: () => void }) {
  const [runs, setRuns] = useState(params.get("runs") || "1");
  const [runSize, setSize] = useState(params.get("runSize") || "10");
  const query = new URLSearchParams({
    view: "runs",
    date,
    page: runs,
    pageSize: runSize,
  });
  const id = params.get("id");
  return (
    <Query<QualityRuns> query={query.toString()}>
      {(data) =>
        !data.items.length ? (
          <EmptyState>暂无修订或运行记录</EmptyState>
        ) : (
          <>
            <ul className={styles.versions}>
              {data.items.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    title={r.id}
                    aria-pressed={r.id === (id || data.current)}
                    onClick={() => {
                      close();
                      go({ ...reset, runs, runSize, id: r.id }, "daily-quality");
                    }}
                  >
                    <span>{versionName(r)}</span>
                    {r.id === data.current && <StatusTag tone="success">当前</StatusTag>}
                  </button>
                </li>
              ))}
            </ul>
            {(data.total > 10 || data.page > 1) && (
              <Pager
                data={data}
                onChange={(page, size) => {
                  setRuns(String(page));
                  setSize(String(size));
                }}
              />
            )}
          </>
        )
      }
    </Query>
  );
}
