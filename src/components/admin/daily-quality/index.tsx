"use client";
import { useSearchParams } from "next/navigation";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import type { QualityDay, QualityRuns } from "@/lib/daily-report/quality-query";
import { Query, Pager, label, type Navigate, type Navigation } from "./shared";
import { Trend } from "./trend";
import { Detail } from "./detail";
import { Candidates } from "./candidates";
import styles from "./quality.module.css";

const views = { trend: "选稿趋势", day: "单日详情", crossDay: "跨日复核" };
const reset = { id: null, runs: null, filter: null, q: null, page: null, sort: null, number: null };
function versionName(run?: QualityRuns["items"][number]) {
  if (!run) return "指定版本";
  if (run.revisionNo != null) return `修订 ${run.revisionNo}`;
  if (run.id.startsWith("legacy:")) return "历史原稿";
  return run.revisionId ? "历史修订" : label(run.outcome) + "运行";
}
export function DailyQuality() {
  const search = useSearchParams();
  const params = new URLSearchParams(search.get("section") === "quality" ? search.toString() : "");
  const view =
    params.get("view") === "crossDay" ? "crossDay" : params.get("view") === "day" ? "day" : "trend";
  const date = params.get("date") || params.get("to") || getTodayDailyReportDate();
  const go: Navigate = (patch, anchor) => {
    const next = new URLSearchParams(params);
    next.set("tab", "monitoring");
    next.set("section", "quality");
    for (const [key, value] of Object.entries(patch)) {
      if (value == null || value === "") next.delete(key);
      else next.set(key, String(value));
    }
    window.history.pushState(null, "", "?" + next);
    if (anchor)
      requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView?.({ block: "start" }));
  };
  const open = (day: string) => go({ ...reset, view: "day", date: day }, "daily-quality");
  const id = params.get("id");
  const query = new URLSearchParams({ view: "day", date, ...(id && { id }) });
  return (
    <div className={styles.root} id="daily-quality">
      <div className={styles.row}>
        <h1>日报质量</h1>
        {view !== "trend" && (
          <input
            aria-label="日报日期"
            type="date"
            value={date}
            onChange={(e) => {
              if (e.target.value) go({ ...reset, date: e.target.value });
            }}
          />
        )}
      </div>
      <nav aria-label="日报质量视图">
        {Object.entries(views).map(([key, text]) => (
          <button
            key={key}
            aria-current={key === view ? "page" : undefined}
            onClick={() =>
              go({
                view: key,
                date,
                ...(key !== "trend" &&
                  view !== "trend" && { page: null, filter: null, q: null, number: null }),
              })
            }
          >
            {text}
          </button>
        ))}
      </nav>
      {view === "trend" ? (
        <Trend {...{ params, go, open }} />
      ) : (
        <>
          <Versions {...{ date, params, go }} />
          <Query<QualityDay | { missing: true }> query={query.toString()}>
            {(data) =>
              "missing" in data ? (
                <p>此版本暂无追踪记录</p>
              ) : (
                <>
                  <div className={styles.row}>
                    <strong>
                      {data.effective
                        ? "当前已刊"
                        : data.report && !data.id.startsWith("run:")
                          ? "非生效版本"
                          : "未成稿"}{" "}
                      · {label(data.outcome)}
                    </strong>
                    {data.effective && <a href={`/daily/${date}`}>阅读当期正文 ↗</a>}
                  </div>
                  {view === "day" && <Detail {...{ data, go }} />}
                  <Candidates {...{ data, params, go, cross: view === "crossDay" }} />
                </>
              )
            }
          </Query>
        </>
      )}
    </div>
  );
}

function Versions({ date, params, go }: Navigation & { date: string }) {
  const query = new URLSearchParams({
    view: "runs",
    date,
    page: params.get("runs") || "1",
    pageSize: params.get("runSize") || "10",
  });
  const id = params.get("id");
  return (
    <Query<QualityRuns> query={query.toString()}>
      {(data) => (
        <details>
          <summary>
            修订与运行 · {data.total} 条　
            {id || data.current
              ? versionName(data.items.find((r) => r.id === (id || data.current)))
              : "无当前版本"}
          </summary>
          {data.items.map((r) => (
            <button
              key={r.id}
              title={r.id}
              className={styles.version}
              aria-pressed={r.id === (id || data.current)}
              onClick={() => go({ ...reset, runs: data.page, id: r.id })}
            >
              {versionName(r)}
              {r.id === data.current ? "（当前）" : ""}
              <small>{r.id}</small>
            </button>
          ))}
          {(data.total > 10 || data.page > 1) && (
            <Pager data={data} onChange={(runs, runSize) => go({ runs, runSize })} />
          )}
        </details>
      )}
    </Query>
  );
}
