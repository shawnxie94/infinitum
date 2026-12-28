import { useState } from "react";
import type { QualityCandidates, QualityDay } from "@/lib/daily-report/quality-query";
import { StatusTag } from "@/components/ui/status-tag";
import { EmptyState } from "@/components/ui/empty-state";
import { FilterInput } from "@/components/ui/filter-input";
import { FilterSelect } from "@/components/ui/filter-select";
import { ChevronIcon } from "@/components/ui/chevron-icon";
import { Button } from "@/components/ui/button";
import { Fact, Inspector, Pending, label, stages, stageName, shortDate, Pager, useQuality, type Navigation } from "./shared";
import s from "./quality.module.css";

// Keys are part of shareable URLs.
const filters: Record<string, [string, Record<string, string>]> = {
  top: ["快照前十", { top: "1" }],
  topMiss: ["前十未选", { top: "1", citation: "not_cited" }],
  hot: ["通过且建议热点 ≥90", { hot: "1" }],
  hotMiss: ["热点未选", { hot: "1", citation: "not_cited" }],
  review: ["高相关未选 ≥90", { review: "1" }],
  low: ["已引用低相关", { low: "1" }],
  published: ["正文已引用", { cited: "1" }],
  missing: ["引用缺来源行", { citation: "missing_source" }],
};
const quick = ["hotMiss", "topMiss", "all"];
const clear = { page: null, q: null, number: null, sort: null };
type Row = QualityCandidates["items"][number];
export type CandidatesResult = QualityCandidates | { missing: true };
type Scoped = Navigation & { data: QualityDay; cross: boolean };

function relation(row: Row) {
  const h = row.evidence.history;
  const last = [...h.matches].sort((a, b) => b.date.localeCompare(a.date))[0];
  const by = last?.by.includes("item") ? "同条" : last?.by.includes("cluster") ? "同簇" : last ? "标题匹配" : null;
  return { last, date: last?.date || h.matchedDate || null, by };
}

function tone(row: Row) {
  if (row.citation === "missing_source") return "danger" as const;
  return row.cited ? ("success" as const) : ("neutral" as const);
}

/** Review scope and refinements, read from the URL. */
export function reviewFilter(params: URLSearchParams, data: QualityDay | undefined, cross: boolean) {
  const hot = data?.totals.hot;
  const top = data?.totals.top;
  const defaultFilter =
    cross || ["q", "number", "sort", "page"].some((k) => params.has(k))
      ? "all"
      : hot && hot[0] < hot[1]
        ? "hotMiss"
        : top
          ? "topMiss"
          : "all";
  const filter = params.get("filter") || defaultFilter;
  const q = params.get("q") || "";
  const number = params.get("number") || "";
  const sort = params.get("sort") || "";
  const inScope = cross ? filter === "all" : quick.includes(filter);
  // Anything beyond the review scope counts as a filter the reader must be able to see and clear.
  const active = [q, number, sort, inScope ? "" : filter].filter(Boolean).length;
  const cleared = { filter: cross || !inScope ? null : filter, search: null, ...clear };
  return { hot, top, filter, q, number, sort, inScope, active, cleared };
}

export function candidatesQuery(data: QualityDay | undefined, params: URLSearchParams, cross: boolean) {
  if (!data) return null;
  const { filter, q, number, sort } = reviewFilter(params, data, cross);
  return new URLSearchParams({
    view: cross ? "crossDay" : "candidates",
    date: data.date,
    id: data.id,
    page: params.get("page") || "1",
    pageSize: params.get("size") || "10",
    ...(q && { q }),
    ...(number && { number }),
    ...(sort && { sort }),
    ...(filter !== "all" && (filters[filter]?.[1] ?? { stage: filter })),
  }).toString();
}

function names(data?: QualityDay) {
  const hot = data?.totals.hot;
  const top = data?.totals.top;
  const referencesKnown = data?.totals.referencesKnown ?? true;
  const miss: Record<string, number | null | undefined> = {
    hotMiss: hot && hot[1] - hot[0],
    topMiss: top && top[1] - top[0],
  };
  const filterName = (k: string) => filters[k]?.[0] ?? stageName(k, referencesKnown);
  const scope = (k: string) => (k === "all" ? "全部候选" : filterName(k) + (miss[k] == null ? "" : ` · ${miss[k]} 条`));
  return { filterName, scope };
}

/** Always-visible six-field review filter bar: 3x2 on desktop, 2-col or 1-col on narrow screens. */
export function ReviewFilters({
  date,
  data,
  params,
  go,
  cross,
  reset,
}: Navigation & { date: string; data?: QualityDay; cross: boolean; reset: Record<string, null> }) {
  const { filter, q, number, sort, inScope } = reviewFilter(params, data, cross);
  const { filterName, scope } = names(data);
  const [draft, setDraft] = useState({ q, number, text: q, no: number });
  if (draft.q !== q || draft.number !== number) {
    setDraft({ q, number, text: q, no: number });
  }
  const text = draft.q === q && draft.number === number ? draft.text : q;
  const no = draft.q === q && draft.number === number ? draft.no : number;
  const submit = () => go({ filter, q: text.trim(), number: no.trim(), page: null });
  return (
    <form
      className="grid grid-cols-1 gap-4 min-[360px]:grid-cols-2 lg:grid-cols-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FilterInput
        id="daily-quality-date"
        label="日期"
        ariaLabel="日报日期"
        type="date"
        value={date}
        onChange={(value) => {
          if (value) go({ ...reset, date: value });
        }}
      />
      <FilterSelect
        id="daily-quality-scope"
        label="范围"
        ariaLabel="候选范围"
        value={cross ? "crossDay" : filter}
        showSearch={false}
        onChange={(value) =>
          // The date and pinned revision stay; only the scope and its refinements change.
          go(value === "crossDay" ? { view: "crossDay", filter: null, ...clear } : { view: null, filter: value, ...clear })
        }
        options={[
          { value: "hotMiss", label: scope("hotMiss") },
          { value: "topMiss", label: scope("topMiss") },
          { value: "crossDay", label: "跨日关联" },
          { value: "all", label: scope("all") },
          ...(cross || inScope ? [] : [{ value: filter, label: filterName(filter) }]),
        ]}
      />
      <FilterSelect
        id="daily-quality-stage"
        label="去向"
        ariaLabel="候选去向"
        value={inScope ? "" : filter}
        showSearch={false}
        onChange={(value) => go({ filter: value || null, page: null })}
        options={[
          { value: "", label: "不限" },
          ...Object.keys(filters)
            .filter((k) => !quick.includes(k))
            .map((value) => ({ value, label: filterName(value) })),
          ...Object.keys(stages).map((value) => ({ value, label: filterName(value) })),
        ]}
      />
      <FilterInput
        id="daily-quality-q"
        label="标题"
        ariaLabel="搜索候选标题"
        placeholder="搜索标题"
        value={text}
        onChange={(value) => setDraft({ q, number, text: value, no })}
      />
      <FilterInput
        id="daily-quality-number"
        label="编号"
        ariaLabel="候选编号"
        type="number"
        placeholder="候选编号"
        value={no}
        onChange={(value) => setDraft({ q, number, text, no: value })}
      />
      <FilterSelect
        id="daily-quality-sort"
        label="排序"
        ariaLabel="候选排序"
        value={sort}
        showSearch={false}
        onChange={(value) => go({ filter, sort: value, page: null })}
        options={[
          { value: "", label: "追踪顺序" },
          { value: "relevance", label: "相关分降序" },
        ]}
      />
      <button type="submit" hidden />
    </form>
  );
}

export function Candidates({
  data,
  params,
  go,
  cross,
  loaded: externalLoaded,
}: Scoped & { loaded?: ReturnType<typeof useQuality<CandidatesResult>> }) {
  const { hot, top, filter, q, number } = reviewFilter(params, data, cross);
  const query = candidatesQuery(data, params, cross)!;
  const internalLoaded = useQuality<CandidatesResult>(externalLoaded ? null : query);
  const loaded = externalLoaded ?? internalLoaded;
  const result = loaded.data;
  return (
    <div id="candidate-list" data-cross={cross} className="scroll-mt-20">
      {result === undefined ? (
        <Pending loaded={loaded} />
      ) : "missing" in result ? (
        <EmptyState>此版本暂无追踪记录</EmptyState>
      ) : (
        <>
          {!result.items.length ? (
            <EmptyState
              action={
                !cross &&
                filter !== "all" &&
                !q &&
                !number && (
                  <Button size="sm" onClick={() => go({ filter: "all", ...clear })}>
                    查看全部
                  </Button>
                )
              }
            >
              {q || number || result.page > 1
                ? "没有匹配的候选"
                : (filter === "hotMiss" && !hot) || (filter === "topMiss" && !top)
                  ? "记录不全，无法确认未选候选"
                  : filter === "hotMiss" || filter === "topMiss"
                    ? "没有待复核的候选"
                    : cross
                      ? "未留存跨日关联"
                      : "没有匹配的候选"}
            </EmptyState>
          ) : (
            <div className={s.list}>
              <div className={s.listHead} aria-hidden="true">
                <span>新闻</span>
                <span>去向</span>
              </div>
              {result.items.map((row) => {
                const r = cross ? relation(row) : null;
                return (
                  <Inspector
                    title={row.title}
                    key={query + row.ordinal}
                    className={s.news}
                    trigger={
                      <>
                        <span className={s.title}>
                          {row.title}
                          {r && (r.date || row.evidence.assessment?.historyDecision) && (
                            <small className={s.meta}>
                              {r.date
                                ? `上次 ${shortDate(r.date, data.date)}${r.by ? " · " + r.by : ""}`
                                : "历史判断 " + label(row.evidence.assessment?.historyDecision)}
                            </small>
                          )}
                        </span>
                        <span>
                          <StatusTag tone={tone(row)}>{stageName(row.stage, row.citation !== "unknown")}</StatusTag>
                        </span>
                      </>
                    }
                  >
                    {() => <Evidence {...{ row, data }} />}
                  </Inspector>
                );
              })}
            </div>
          )}
          {(result.total > 10 || result.page > 1 || result.pageSize !== 10) && (
            <Pager data={result} onChange={(page, size) => go({ filter, page, size }, "candidate-list")} />
          )}
        </>
      )}
    </div>
  );
}

function Evidence({ row, data }: { row: Row; data: QualityDay }) {
  const e = row.evidence;
  const h = e.history;
  const blockName = (key?: string | null) => data.totals.breakdown.find((b) => b.key === key)?.title || label(key);
  const event = new URLSearchParams({ date: data.date, ...(e.channelId && { channel: e.channelId }) });
  const { last, date: previousDate } = relation(row);
  const matches = [...h.matches].sort((a, b) => b.date.localeCompare(a.date));
  // Only candidates with recorded history get the comparison block.
  const compare = row.crossDay;
  // One line per source; the candidate's own title and summary are not repeated.
  const sources = new Map<string, Set<string>>();
  if (e.sourceName) sources.set(e.sourceName, new Set());
  for (const item of [...(e.sources ?? []), ...(h.evidence ?? [])]) {
    const titles = sources.get(item.sourceName) ?? new Set<string>();
    if (item.title !== row.title) titles.add(item.title);
    sources.set(item.sourceName, titles);
  }
  const facts = (v?: { eventSubject?: string | null; eventAction?: string | null; eventObject?: string | null }) =>
    [v?.eventSubject, v?.eventAction, v?.eventObject].filter(Boolean).join(" ");
  const eventFacts = facts(e);
  const today = e.summary || eventFacts;
  const previous = facts(last);
  const a = e.assessment;
  const [more, setMore] = useState(false);
  const m = data.metadata;
  const windowDays =
    m.historyScope === "published_subset" ? 7 : m.historyScope === "generation" ? m.config?.recentTopicLookbackDays : null;
  // Debugging aids; shown only on request.
  const ranks = [
    row.number != null && `编号 ${row.number}`,
    e.final.length > 0 && `正文编号 ${e.final.flatMap((t) => t.sourceIds).join("、")}`,
    e.nomination && `优先分 ${e.nomination.priority}`,
    row.score != null && `排名分 ${Number(row.score.toFixed(2))}`,
    row.snapshotRank != null && `快照第 ${row.snapshotRank} 位`,
    row.poolRank != null && `入池第 ${row.poolRank} 位`,
    e.channelRank != null && `频道第 ${e.channelRank} 位`,
  ].filter(Boolean);
  return (
    <div className={s.evidence}>
      <div className={s.facts}>
        <Fact name="去向">
          <StatusTag tone={tone(row)}>{stageName(row.stage, row.citation !== "unknown")}</StatusTag>
          {row.citation === "unknown" && row.stage !== "retained" && <span className={s.muted}>引用未知</span>}
        </Fact>
        <Fact name="相关分">
          {row.relevance ?? "未知"}
          {row.suggested && <span className={s.muted}>建议 {blockName(row.suggested)}</span>}
        </Fact>
        {e.nomination && (
          <Fact name="规划">
            {blockName(e.nomination.block)} · {e.nomination.retained ? "保留" : "裁剪"}
          </Fact>
        )}
        {!!e.final.length && (
          <Fact name="正文">
            {e.final.map((t, i) => (
              <span key={i}>
                {blockName(t.block)}
                {t.title !== row.title && <span className={s.muted}>{t.title}</span>}
              </span>
            ))}
          </Fact>
        )}
      </div>

      {compare ? (
        <section>
          <h4>跨日对照</h4>
          <div className={s.compare}>
            <div>
              <span>{shortDate(data.date, data.date)} 当日</span>
              <p>{today || h.evidence?.[0]?.summary || "未留存事实摘要"}</p>
            </div>
            <div>
              <span>{previousDate ? shortDate(previousDate, data.date) + " 上次" : "上次 · 日期未知"}</span>
              <p>{previous || last?.title || h.matchedTitle || "未留存历史事实"}</p>
            </div>
          </div>
          <p className={s.muted}>
            {windowDays == null ? "历史窗口未知" : `回看 ${windowDays} 天`} · 历史判断 {label(a?.historyDecision)} · 事实增量待复核
            {h.addedEvidenceSources != null &&
              ` · 新增来源 ${h.addedEvidenceSources.length ? h.addedEvidenceSources.join("、") : "无"}`}
          </p>
          {!matches.length && <p className={s.muted}>没有可核对的历史来源行</p>}
          {!!matches.length && (
            <ul className={s.rows}>
              {matches.map((match, i) => {
                const by: string[] = match.by.map((k) => (k === "cluster" ? "同簇" : k === "item" ? "同条" : "标题匹配"));
                if (match.sourceName && h.evidence?.some((v) => v.sourceName === match.sourceName)) by.push("同来源");
                const text = [match.title, match.topic].filter((t, j, all) => t && t !== row.title && all.indexOf(t) === j);
                return (
                  <li key={i}>
                    <span>{shortDate(match.date, data.date)}</span>
                    <span className={s.muted}>
                      相隔 {(Date.parse(data.date) - Date.parse(match.date)) / 86400000} 天 · {by.join("、")}
                      {match.sourceName && " · " + match.sourceName}
                    </span>
                    {!!text.length && <span>{text.join(" · ")}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {!!matches.length && h.matchedTitle && !matches.some((v) => [v.title, v.topic].includes(h.matchedTitle!)) && (
            <p className={s.muted}>
              历史匹配 {h.matchedDate} {h.matchedTitle}
            </p>
          )}
        </section>
      ) : (
        today && <p className={s.summary}>{today}</p>
      )}

      <section>
        <h4>
          来源
          <span className={s.muted}>
            {" "}
            当日 {h.todayDistinct ?? "未知"} 个来源 · {h.todayItems ?? "未知"} 条
            {e.eventDate && ` · 事件日期 ${e.eventDate}`}
          </span>
        </h4>
        {eventFacts && eventFacts !== today && eventFacts !== row.title && <p>{eventFacts}</p>}
        <ul className={s.rows}>
          {[...sources].map(([name, titles]) => (
            <li key={name}>
              <span>{name}</span>
              {titles.size > 0 && <span className={s.muted}>{[...titles].join("、")}</span>}
            </li>
          ))}
          {!sources.size && <li className={s.muted}>未留存来源</li>}
        </ul>
      </section>

      <div className={s.footnote}>
        <button type="button" className={s.disclosure} aria-expanded={more} onClick={() => setMore(!more)}>
          编号与名次
          <ChevronIcon expanded={more} />
        </button>
        <a href={"/events?" + event}>当日事件速览 ↗</a>
        {more && <p className={s.ranks}>{ranks.length ? ranks.join(" · ") : "未留存"}</p>}
      </div>
    </div>
  );
}
