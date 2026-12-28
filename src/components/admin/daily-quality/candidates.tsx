import { useState } from "react";
import type { QualityCandidates, QualityDay } from "@/lib/daily-report/quality-query";
import { StatusTag } from "@/components/ui/status-tag";
import { EmptyState } from "@/components/ui/empty-state";
import { SelectNative } from "@/components/ui/select-native";
import { TextInput } from "@/components/ui/text-input";
import { ChevronIcon } from "@/components/ui/chevron-icon";
import { IconFilter } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Fact, Inspector, label, stages, stageName, shortDate, Pager, Query, type Navigation } from "./shared";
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

export function Candidates({ data, params, go, cross }: Navigation & { data: QualityDay; cross: boolean }) {
  const { hot, top } = data.totals;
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
  // Anything beyond the review scope counts as a filter the reader must be able to see and clear.
  const inScope = cross ? filter === "all" : quick.includes(filter);
  const active = [q, number, sort, inScope ? "" : filter].filter(Boolean).length;
  const expanded = params.get("search") === "1" || (!params.has("search") && active > 0);
  const query = new URLSearchParams({
    view: cross ? "crossDay" : "candidates",
    date: data.date,
    id: data.id,
    page: params.get("page") || "1",
    pageSize: params.get("size") || "10",
    ...(q && { q }),
    ...(number && { number }),
    ...(sort && { sort }),
    ...(filter !== "all" && (filters[filter]?.[1] ?? { stage: filter })),
  });
  const miss: Record<string, number | null> = { hotMiss: hot && hot[1] - hot[0], topMiss: top && top[1] - top[0] };
  const filterName = (k: string) => filters[k]?.[0] ?? stageName(k, data.totals.referencesKnown);
  const scope = (k: string) => (k === "all" ? "全部候选" : filterName(k) + (miss[k] == null ? "" : ` · ${miss[k]} 条`));
  return (
    <div id="candidate-list" data-cross={cross} className="scroll-mt-20">
      <div className={s.toolbar}>
        <div className={s.scope}>
          <SelectNative
            aria-label="候选范围"
            value={cross ? "crossDay" : filter}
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
        </div>
        <div className={s.tools}>
          {active > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => go({ filter: cross || !inScope ? null : filter, ...clear })}
            >
              清除筛选
            </Button>
          )}
          <Button
            size="sm"
            aria-expanded={expanded}
            className={expanded ? s.toggled : undefined}
            onClick={() => go({ search: expanded ? "0" : "1" })}
          >
            <IconFilter className="mr-1.5" />
            筛选
            {active > 0 && <b className={s.count}>{active}</b>}
          </Button>
        </div>
      </div>
      {expanded && (
        <form
          className={s.filters}
          key={q + "|" + number}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            go({ filter, q: String(f.get("q") ?? "").trim(), number: String(f.get("number") ?? ""), page: null });
          }}
        >
          <TextInput
            name="q"
            type="search"
            compact
            enterKeyHint="search"
            aria-label="搜索候选标题"
            placeholder="搜索标题"
            maxLength={120}
            defaultValue={q}
          />
          <TextInput
            name="number"
            type="number"
            compact
            min="1"
            max="2147483647"
            aria-label="候选编号"
            placeholder="编号"
            defaultValue={number}
          />
          <SelectNative
            aria-label="候选去向"
            value={inScope ? "" : filter}
            compact
            onChange={(value) => go({ filter: value || null, page: null })}
            options={[
              { value: "", label: "不限去向" },
              ...Object.keys(filters)
                .filter((k) => !quick.includes(k))
                .map((value) => ({ value, label: filterName(value) })),
              ...Object.keys(stages).map((value) => ({ value, label: filterName(value) })),
            ]}
          />
          <SelectNative
            aria-label="候选排序"
            value={sort}
            compact
            onChange={(value) => go({ filter, sort: value, page: null })}
            options={[
              { value: "", label: "追踪顺序" },
              { value: "relevance", label: "相关分降序" },
            ]}
          />
          <button type="submit" hidden />
        </form>
      )}
      <Query<QualityCandidates | { missing: true }> query={query.toString()}>
        {(result) =>
          "missing" in result ? (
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
                        key={query.toString() + row.ordinal}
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
          )
        }
      </Query>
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
                    <a href={`/daily/${match.date}`}>{shortDate(match.date, data.date)} ↗</a>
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
