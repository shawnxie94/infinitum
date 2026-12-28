"use client";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import type { QualityDay, QualityRuns } from "@/lib/daily-report/quality-query";
import { SelectableButton } from "@/components/ui/selectable-button";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusTag } from "@/components/ui/status-tag";
import { TextInput } from "@/components/ui/text-input";
import { Inspector, Query, Pager, label, type Navigate, type Navigation } from "./shared";
import { Trend } from "./trend";
import { Detail } from "./detail";
import { Candidates } from "./candidates";
import styles from "./quality.module.css";

// Cross-day review is a scope of the single-day tab; old view=crossDay links land there.
const tabs = { day: "单日复核", trend: "质量趋势" };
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
  if (!params.has("date") && params.get("view") !== "trend") {
    return (
      <Query<{ latest: string | null }> query="view=latest">
        {({ latest }) => <Panel params={params} latest={latest} />}
      </Query>
    );
  }
  return <Panel params={params} />;
}

function Panel({ params, latest }: { params: URLSearchParams; latest?: string | null }) {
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
  const id = params.get("id");
  const query = new URLSearchParams({ view: "day", date, ...(id && { id }) });
  return (
    <div className={styles.root} id="daily-quality">
      <div className={styles.head}>
        <h2 className="text-lg font-semibold text-[var(--foreground)]">日报质量</h2>
        {view !== "trend" && (
          <TextInput
            aria-label="日报日期"
            type="date"
            className={styles.date}
            value={date}
            onChange={(e) => {
              if (e.target.value) go({ ...reset, date: e.target.value });
            }}
          />
        )}
      </div>
      <nav aria-label="日报质量视图" className={styles.tabs}>
        {Object.entries(tabs).map(([key, text]) => {
          const active = (view === "trend") === (key === "trend");
          return (
            <SelectableButton
              variant="tab"
              active={active}
              className="!px-5"
              key={key}
              aria-current={active ? "page" : undefined}
              onClick={() => {
                if (active) return;
                go({ view: key, date: latest === null || (view === "trend" && !params.has("date")) ? null : date });
              }}
            >
              {text}
            </SelectableButton>
          );
        })}
      </nav>
      {view === "trend" ? (
        <Trend {...{ params, go, open }} />
      ) : latest === null ? (
        <EmptyState>暂无已刊日报</EmptyState>
      ) : (
        <Query<QualityDay | { missing: true; report?: { status: string } | null }> query={query.toString()}>
          {(data) =>
            "missing" in data ? (
              <EmptyState
                action={
                  <div className={styles.actions}>
                    {data.report?.status === "published" && <a href={`/daily/${date}`}>查看已刊正文 ↗</a>}
                    <RevisionButton {...{ date, params, go }} />
                  </div>
                }
              >
                {data.report?.status === "published" && !id ? "本期已刊，暂无追踪记录" : "此版本暂无追踪记录"}
              </EmptyState>
            ) : (
              <>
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
                <Candidates {...{ data, params, go, cross: view === "crossDay" }} />
                <div className={styles.actions}>
                  {data.effective && <a href={`/daily/${data.date}`}>已刊正文 ↗</a>}
                  <Inspector title="生成详情" wide key={data.id}>
                    {(close) => (
                      <Detail
                        data={data}
                        go={(patch, anchor) => {
                          close();
                          // Stage links in the detail address the whole edition, not the cross-day subset.
                          go({ view: "day", ...patch }, anchor);
                        }}
                      />
                    )}
                  </Inspector>
                  <RevisionButton {...{ date, params, go }} />
                </div>
              </>
            )
          }
        </Query>
      )}
    </div>
  );
}

function RevisionButton(props: Navigation & { date: string }) {
  return (
    <Inspector title="修订记录" key={props.date}>
      {(close) => <Versions {...props} close={close} />}
    </Inspector>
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
