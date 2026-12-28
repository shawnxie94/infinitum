import { useState } from "react";
import type { QualityTrend } from "@/lib/daily-report/quality-query";
import { addEventBriefingDays } from "@/lib/events/date";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import { Button } from "@/components/ui/button";
import { Query, label, duration, percent, ratio, type Navigation } from "./shared";
import s from "./quality.module.css";

type Open = { open: (date: string) => void };
const metrics = {
  top: "快照前十覆盖",
  hot: "通过评估 · 建议热点 ≥90 覆盖",
  low: "已引用中相关分 <60",
  topics: "正文主题",
};
type Metric = keyof typeof metrics;
type Point = QualityTrend["points"][number];
const changes = {
  template: "模板",
  model: "成稿模型",
  reviewModel: "审核配置模型",
  pipeline: "流水线",
  signature: "生成配置指纹",
  lookback: "回看天数",
  threshold: "准入分",
  capacity: "主题上限",
};

export function Trend({ params, go, open }: Navigation & Open) {
  const key = params.get("metric") ?? "";
  const metric = Object.hasOwn(metrics, key) ? (key as Metric) : "top";
  const to = params.get("to") || getTodayDailyReportDate();
  const from =
    params.get("from") ||
    addEventBriefingDays(getTodayDailyReportDate(), params.get("days") === "30" ? -29 : -6);
  const query = new URLSearchParams({ view: "trend", from, to });
  return (
    <>
      <div className={s.row}>
        <div className={s.group}>
          {[7, 30].map((days) => (
            <button
              key={days}
              aria-pressed={!params.has("from") && Number(params.get("days") || 7) === days}
              onClick={() => go({ days, from: null, to: null, date: null, id: null })}
            >
              近 {days} 日
            </button>
          ))}
        </div>
        <form
          className={s.range}
          key={query.toString()}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            go({ from: String(f.get("from")), to: String(f.get("to")), days: null, date: null, id: null });
          }}
        >
          <input type="date" name="from" required aria-label="开始日期" defaultValue={from} />至
          <input type="date" name="to" required aria-label="结束日期" defaultValue={to} />
          <Button type="submit" size="sm">
            查询
          </Button>
        </form>
      </div>
      <Query<QualityTrend> query={query.toString()}>
        {(data) => <Series {...{ data, open, metric, go }} />}
      </Query>
    </>
  );
}

function Series({
  data,
  open,
  metric,
  go,
}: { data: QualityTrend; metric: Metric; go: Navigation["go"] } & Open) {
  const [focus, setFocus] = useState<string>();
  const { sums, knownDays, points, published, missing } = data;
  const byDate = new Map(points.map((p) => [p.date, p]));
  const dates = Array.from({ length: data.days }, (_, i) => addEventBriefingDays(data.from, i));
  const max = Math.max(1, ...points.map((p) => p.totals?.topics ?? 0));
  const duplicateRate =
    sums.duplicateDenominator == null ? null : [sums.duplicateNumerator, sums.duplicateDenominator];
  const usageSources = ["provider", "estimated", "mixed", "unknown"].filter(
    (key) => knownDays["tokens_" + key],
  );
  const tokenDays = usageSources.reduce((n, key) => n + knownDays["tokens_" + key], 0);
  const sections = new Map<string, number>();
  const reviews = new Map<string, number>();
  for (const { totals: t } of points) {
    const status = label(t?.review);
    reviews.set(status, (reviews.get(status) ?? 0) + 1);
    for (const b of t?.breakdown ?? []) {
      if (t?.topics == null) continue;
      const name = b.title || label(b.key);
      sections.set(name, (sections.get(name) ?? 0) + b.actual);
    }
  }
  function describe(date: string) {
    const p = byDate.get(date);
    if (!p) return "无已刊";
    const t = p.totals;
    if (!t) return "缺追踪";
    return metric === "topics" ? String(t.topics ?? "未知") : ratio(t[metric]);
  }
  const selected = focus && dates.includes(focus) ? focus : points.at(-1)?.date;
  const point = selected ? byDate.get(selected) : undefined;
  const timed = points.flatMap((p) => (p.duration == null ? [] : [p.duration]));
  return (
    <>
      <p>
        上海日期 · 已刊 {published} / {data.days} 天　缺追踪 {missing} 期
      </p>
      {!published ? (
        <p>所选日期暂无已刊日报</p>
      ) : (
        <>
          <div className={s.kpis}>
            {(Object.keys(metrics) as Metric[]).map((key) => {
              const n = sums[key + "Numerator"],
                d = sums[key + "Denominator"];
              const count = knownDays[key === "topics" ? key : key + "Denominator"] ?? 0;
              return (
                <button key={key} aria-pressed={metric === key} onClick={() => go({ metric: key })}>
                  {metrics[key]}
                  <b>{key === "topics" ? (sums.topics ?? "未知") : d == null ? "未知" : percent(n, d)}</b>
                  <small>
                    {d != null && `${n} / ${d} · `}
                    {count} 期可核
                  </small>
                </button>
              );
            })}
          </div>
          <div className={s.row}>
            <h2>{metrics[metric]}</h2>
            <span>
              {selected}　{selected && describe(selected)}
            </span>
          </div>
          <div className={s.chart} data-week={dates.length <= 7} aria-label={metrics[metric]}>
            {dates.map((date) => {
              const t = byDate.get(date)?.totals;
              const pair = metric === "topics" ? null : t?.[metric];
              const v =
                metric === "topics"
                  ? t?.topics == null
                    ? null
                    : t.topics / max
                  : pair?.[1]
                    ? pair[0] / pair[1]
                    : null;
              const info = date + " " + metrics[metric] + " " + describe(date);
              return (
                <button
                  key={date}
                  title={info}
                  aria-label={info}
                  onMouseEnter={() => setFocus(date)}
                  onFocus={() => setFocus(date)}
                  onClick={() => open(date)}
                  data-selected={date === selected}
                >
                  <span>
                    {v == null
                      ? describe(date).split(" · ")[0]
                      : metric === "topics"
                        ? t?.topics
                        : Math.round(v * 100) + "%"}
                  </span>
                  <span className={s.track}>{v != null && <i style={{ height: v * 100 + "%" }} />}</span>
                  <span>{date.slice(5)}</span>
                </button>
              );
            })}
          </div>
          <small className={s.facts} aria-live="polite">
            {point?.totals ? (
              <>
                <span>审核{label(point.totals.review)}</span>
                <span>耗时 {duration(point.duration)}</span>
                <span>调用 {point.calls ?? "未知"}</span>
                <span>历史去重 {point.totals.counts.recent_duplicate ?? "未知"}</span>
              </>
            ) : (
              describe(selected ?? "")
            )}
          </small>
          <section>
            <h2>重复候选与分栏</h2>
            <div className={s.facts}>
              <strong title="评估重复候选数 / 已评估候选数">评估判重率 {ratio(duplicateRate)}</strong>
              <span>{knownDays.duplicateDenominator ?? 0} 期可核</span>
            </div>
            <p className={s.facts}>
              {["current_duplicate", "recent_duplicate"].map((k) => (
                <span key={k}>
                  {label(k)} {sums["stage_" + k] ?? "未知"} · {knownDays["stage_" + k] ?? 0} 期
                </span>
              ))}
            </p>
            {[...sections].map(([key, n]) => (
              <div className={s.bar} key={key}>
                <span>{key}</span>
                <meter value={n} max={sums.topics || 1} />
                {n} · {percent(n, sums.topics)}
              </div>
            ))}
          </section>
          <section>
            <h2>审核与配置变更</h2>
            <p className={s.facts}>
              {[...reviews].map(([key, n]) => (
                <span key={key}>
                  {key} {n} 期
                </span>
              ))}
            </p>
            <p className={s.facts}>
              {Object.entries({
                reviewAttempts: "审核尝试",
                reviewRetries: "审核重试",
                writeRetries: "写作重试",
                repairs: "写作修复",
              }).map(([key, text]) => (
                <span key={key}>
                  {text} {sums[key] == null ? "未知" : `${sums[key]} 次 · ${knownDays[key]} 期`}
                </span>
              ))}
            </p>
            {points.flatMap((p, i) => {
              const prev: Point | undefined = points[i - 1];
              if (!prev) return [];
              return (Object.keys(changes) as (keyof typeof changes)[]).flatMap((k) => {
                const a = prev[k],
                  b = p[k];
                if (a == null || b == null || a === b) return [];
                const short = (v: string) => (v.length > 30 ? v.slice(0, 12) + "…" : v);
                return (
                  <button
                    className={s.version}
                    key={p.date + k}
                    onClick={() => open(p.date)}
                    title={a + " → " + b}
                  >
                    {prev.date} → {p.date}　{changes[k]}　{short(String(a))} → {short(String(b))}
                  </button>
                );
              });
            })}
          </section>
        </>
      )}
      <section>
        <h2>运行与用量</h2>
        <p className={s.facts}>
          <span>生成任务</span>
          {data.runs.length
            ? data.runs.map((r) => (
                <span key={r.status}>
                  {label(r.status)} {r._count}
                </span>
              ))
            : "无记录"}
          <span>
            实际调用{" "}
            {data.runs.length && data.runs.every((r) => r._sum.aiCallCountActual != null)
              ? data.runs.reduce((n, r) => n + r._sum.aiCallCountActual!, 0)
              : "未知"}
          </span>
        </p>
        <p className={s.facts}>
          <span>
            已刊平均耗时 {duration(timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : null)} ·{" "}
            {timed.length} 期
          </span>
        </p>
        <p className={s.facts}>
          <span>已刊 Token 用量{tokenDays ? "" : "未知"}</span>
          {usageSources.map((k) => (
            <span key={k}>
              {k === "unknown" ? "来源未知" : label(k)} {sums["tokens_" + k].toLocaleString("zh-CN")} ·{" "}
              {knownDays["tokens_" + k]} 期
            </span>
          ))}
          {tokenDays > 0 && published > tokenDays && <span>缺记录 {published - tokenDays} 期</span>}
        </p>
        {!!data.outcomes.length && (
          <p>未成稿追踪　{data.outcomes.map((o) => label(o.outcome) + " " + o._count).join("　")}</p>
        )}
      </section>
    </>
  );
}
