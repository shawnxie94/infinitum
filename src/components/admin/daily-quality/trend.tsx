import { useState } from "react";
import type { QualityTrend } from "@/lib/daily-report/quality-query";
import { addEventBriefingDays } from "@/lib/events/date";
import { getTodayDailyReportDate } from "@/lib/daily-report/date";
import { SelectNative } from "@/components/ui/select-native";
import { SelectableButton } from "@/components/ui/selectable-button";
import { EmptyState } from "@/components/ui/empty-state";
import { TextInput } from "@/components/ui/text-input";
import { Button } from "@/components/ui/button";
import { Fact, Inspector, Query, Tabs, label, duration, percent, ratio, type Navigation } from "./shared";
import s from "./quality.module.css";

type Open = { open: (date: string) => void };
// Full names stay in accessible labels; the pills use the short form.
const metrics = {
  top: ["前十覆盖", "快照前十覆盖"],
  hot: ["热点覆盖", "通过评估 · 建议热点 ≥90 覆盖"],
  low: ["低相关引用", "已引用中相关分 <60"],
  topics: ["正文主题", "正文主题"],
} as const;
type Metric = keyof typeof metrics;
type Point = QualityTrend["points"][number];
const changes = {
  template: "模板",
  model: "成稿模型",
  reviewModel: "审核模型",
  pipeline: "流水线",
  signature: "配置指纹",
  lookback: "回看天数",
  threshold: "准入分",
  capacity: "主题上限",
};
const tabs = ["分栏与判重", "审核与变更", "运行与用量"] as const;

export function Trend({ params, go, open }: Navigation & Open) {
  const key = params.get("metric") ?? "";
  const metric = Object.hasOwn(metrics, key) ? (key as Metric) : "top";
  const to = params.get("to") || getTodayDailyReportDate();
  const from =
    params.get("from") || addEventBriefingDays(getTodayDailyReportDate(), params.get("days") === "30" ? -29 : -6);
  const query = new URLSearchParams({ view: "trend", from, to });
  const [custom, setCustom] = useState(false);
  const range = params.has("from") || custom ? "custom" : params.get("days") === "30" ? "30" : "7";
  return (
    <>
      <div className={s.toolbar}>
        <div className={s.pills} role="group" aria-label="趋势指标">
          {(Object.keys(metrics) as Metric[]).map((key) => (
            <SelectableButton
              key={key}
              variant="pill"
              className="!px-3 !py-1.5"
              title={metrics[key][1]}
              active={metric === key}
              aria-pressed={metric === key}
              onClick={() => go({ metric: key })}
            >
              {metrics[key][0]}
            </SelectableButton>
          ))}
        </div>
        <div className={s.range}>
          <SelectNative
            aria-label="时间范围"
            compact
            value={range}
            onChange={(value) => {
              if (value === "custom") return setCustom(true);
              setCustom(false);
              go({ days: value, from: null, to: null, date: null, id: null });
            }}
            options={[
              { value: "7", label: "近 7 日" },
              { value: "30", label: "近 30 日" },
              { value: "custom", label: "自定义" },
            ]}
          />
        </div>
      </div>
      {range === "custom" && (
        <form
          className={s.filters + " " + s.dates}
          key={query.toString()}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            go({ from: String(f.get("from")), to: String(f.get("to")), days: null, date: null, id: null });
          }}
        >
          <TextInput compact type="date" name="from" required aria-label="开始日期" defaultValue={from} />
          <TextInput compact type="date" name="to" required aria-label="结束日期" defaultValue={to} />
          <Button type="submit" size="sm">
            查询
          </Button>
        </form>
      )}
      <Query<QualityTrend> query={query.toString()}>{(data) => <Series {...{ data, open, metric }} />}</Query>
    </>
  );
}

function Series({ data, open, metric }: { data: QualityTrend; metric: Metric } & Open) {
  const [focus, setFocus] = useState<string>();
  const { sums, knownDays, points, published, missing } = data;
  const byDate = new Map(points.map((p) => [p.date, p]));
  const dates = Array.from({ length: data.days }, (_, i) => addEventBriefingDays(data.from, i));
  const max = Math.max(1, ...points.map((p) => p.totals?.topics ?? 0));
  function describe(date: string) {
    const p = byDate.get(date);
    if (!p) return "无已刊";
    const t = p.totals;
    if (!t) return "缺追踪";
    return metric === "topics" ? String(t.topics ?? "未知") : ratio(t[metric]);
  }
  const selected = focus && dates.includes(focus) ? focus : points.at(-1)?.date;
  const total =
    metric === "topics"
      ? null
      : sums[metric + "Denominator"] == null
        ? null
        : [sums[metric + "Numerator"], sums[metric + "Denominator"]];
  return (
    <>
      {!published ? (
        <EmptyState>所选日期暂无已刊日报</EmptyState>
      ) : (
        <>
          <div className={s.headline}>
            <b>{metric === "topics" ? (sums.topics ?? "未知") : total ? percent(total[0], total[1]) : "未知"}</b>
            <span>
              {total && total.join(" / ") + " · "}
              {knownDays[metric === "topics" ? metric : metric + "Denominator"] ?? 0} 期可核
            </span>
            <span className={s.aside}>
              已刊 {published} / {data.days} 天{missing > 0 && ` · 缺追踪 ${missing} 期`}
            </span>
          </div>
          <div className={s.chart} data-week={dates.length <= 7} aria-label={metrics[metric][1]}>
            {dates.map((date) => {
              const t = byDate.get(date)?.totals;
              const pair = metric === "topics" ? null : t?.[metric];
              const v =
                metric === "topics" ? (t?.topics == null ? null : t.topics / max) : pair?.[1] ? pair[0] / pair[1] : null;
              const info = date + " " + metrics[metric][1] + " " + describe(date);
              return (
                <button
                  type="button"
                  key={date}
                  title={info}
                  aria-label={info}
                  onMouseEnter={() => setFocus(date)}
                  onFocus={() => setFocus(date)}
                  onClick={() => open(date)}
                  data-selected={date === selected}
                  data-empty={v == null}
                >
                  <span>
                    {v == null
                      ? describe(date).split(" · ")[0]
                      : metric === "topics"
                        ? t?.topics
                        : Math.round(v * 100) + "%"}
                  </span>
                  <span className={s.track}>{v != null && <i style={{ height: Math.max(v * 100, 2) + "%" }} />}</span>
                  <span>{date.slice(5)}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
      <div className={s.actions}>
        {selected && published > 0 && (
          <button type="button" className={s.link} onClick={() => open(selected)}>
            查看 {selected.slice(5)}
          </button>
        )}
        <Inspector title="统计明细" wide>
          {() => <Stats data={data} open={open} />}
        </Inspector>
      </div>
    </>
  );
}

function Stats({ data, open }: { data: QualityTrend } & Open) {
  const [tab, setTab] = useState<(typeof tabs)[number]>(tabs[0]);
  const { sums, knownDays, points, published } = data;
  const duplicateRate =
    sums.duplicateDenominator == null ? null : [sums.duplicateNumerator, sums.duplicateDenominator];
  const usageSources = ["provider", "estimated", "mixed", "unknown"].filter((key) => knownDays["tokens_" + key]);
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
  const timed = points.flatMap((p) => (p.duration == null ? [] : [p.duration]));
  const count = (key: string, unit = "次") =>
    sums[key] == null ? "未知" : `${sums[key]} ${unit} · ${knownDays[key]} 期`;
  return (
    <>
      <Tabs label="统计明细" items={tabs} value={tab} onChange={setTab} />
      {tab === "分栏与判重" && (
        <>
          <div className={s.facts}>
            <Fact name="评估判重率">
              <span title="评估重复候选数 / 已评估候选数">{ratio(duplicateRate)}</span>
              <span className={s.muted}>{knownDays.duplicateDenominator ?? 0} 期可核</span>
            </Fact>
            {["current_duplicate", "recent_duplicate"].map((k) => (
              <Fact key={k} name={label(k)}>
                {count("stage_" + k, "条")}
              </Fact>
            ))}
          </div>
          <section>
            <h4>分栏主题</h4>
            {sections.size ? (
              [...sections].map(([key, n]) => (
                <div className={s.bar} key={key}>
                  <span>{key}</span>
                  <meter value={n} max={sums.topics || 1} />
                  <span className={s.muted}>
                    {n} · {percent(n, sums.topics)}
                  </span>
                </div>
              ))
            ) : (
              <p className={s.muted}>暂无分栏记录</p>
            )}
          </section>
        </>
      )}
      {tab === "审核与变更" && (
        <>
          <div className={s.facts}>
            <Fact name="审核结果">{[...reviews].map(([key, n]) => `${key} ${n} 期`).join(" · ") || "无记录"}</Fact>
            {Object.entries({
              reviewRetries: "审核重试",
              writeRetries: "写作重试",
              repairs: "写作修复",
            }).map(([key, text]) => (
              <Fact key={key} name={text}>
                {count(key)}
              </Fact>
            ))}
          </div>
          <section>
            <h4>配置变更</h4>
            <ul className={s.rows}>
              {points.flatMap((p, i) => {
                const prev: Point | undefined = points[i - 1];
                if (!prev) return [];
                return (Object.keys(changes) as (keyof typeof changes)[]).flatMap((k) => {
                  const a = prev[k],
                    b = p[k];
                  if (a == null || b == null || a === b) return [];
                  const short = (v: string) => (v.length > 30 ? v.slice(0, 12) + "…" : v);
                  return (
                    <li key={p.date + k}>
                      <button
                        type="button"
                        className={s.rowButton}
                        onClick={() => open(p.date)}
                        title={a + " → " + b}
                      >
                        <span>
                          {p.date.slice(5)} {changes[k]}
                        </span>
                        <span className={s.muted}>
                          {short(String(a))} → {short(String(b))}
                        </span>
                      </button>
                    </li>
                  );
                });
              })}
            </ul>
            {points.every(
              (p, i) =>
                !i || (Object.keys(changes) as (keyof typeof changes)[]).every((k) => {
                  const a = points[i - 1][k],
                    b = p[k];
                  return a == null || b == null || a === b;
                }),
            ) && <p className={s.muted}>相邻已刊期无可比变更</p>}
          </section>
        </>
      )}
      {tab === "运行与用量" && (
        <div className={s.facts}>
          <Fact name="生成任务">
            {data.runs.length ? data.runs.map((r) => `${label(r.status)} ${r._count}`).join(" · ") : "无记录"}
          </Fact>
          <Fact name="实际调用">
            {data.runs.length && data.runs.every((r) => r._sum.aiCallCountActual != null)
              ? data.runs.reduce((n, r) => n + r._sum.aiCallCountActual!, 0)
              : "未知"}
          </Fact>
          <Fact name="平均耗时">
            {duration(timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : null)}
            <span className={s.muted}>{timed.length} 期</span>
          </Fact>
          <Fact name="Token 用量">
            {!tokenDays && "未知"}
            {usageSources.map((k) => (
              <span key={k}>
                {k === "unknown" ? "来源未知" : label(k)} {sums["tokens_" + k].toLocaleString("zh-CN")}
                <span className={s.muted}>{knownDays["tokens_" + k]} 期</span>
              </span>
            ))}
            {tokenDays > 0 && published > tokenDays && <span className={s.muted}>缺记录 {published - tokenDays} 期</span>}
          </Fact>
          {!!data.outcomes.length && (
            <Fact name="未成稿">{data.outcomes.map((o) => label(o.outcome) + " " + o._count).join(" · ")}</Fact>
          )}
        </div>
      )}
    </>
  );
}
