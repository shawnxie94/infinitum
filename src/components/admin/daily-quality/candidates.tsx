import type { QualityCandidates, QualityDay } from "@/lib/daily-report/quality-query";
import { StatusTag } from "@/components/ui/status-tag";
import { EmptyState } from "@/components/ui/empty-state";
import { SelectableButton } from "@/components/ui/selectable-button";
import { Button } from "@/components/ui/button";
import { Inspector, label, stages, stageName, Pager, Query, type Navigation } from "./shared";
import s from "./quality.module.css";

const filters: Record<string, [string, Record<string, string>]> = {
  top: ["快照前十", { top: "1" }],
  topMiss: ["前十未选", { top: "1", citation: "not_cited" }],
  hot: ["通过且建议热点 ≥90", { hot: "1" }],
  hotMiss: ["热点未选 ≥90", { hot: "1", citation: "not_cited" }],
  review: ["高相关未选 ≥90", { review: "1" }],
  low: ["已引用低相关", { low: "1" }],
  published: ["正文已引用", { cited: "1" }],
  missing: ["引用缺来源行", { citation: "missing_source" }],
};
type Row = QualityCandidates["items"][number];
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
  const advanced = !!(
    params.get("q") ||
    params.get("number") ||
    params.get("sort") ||
    !["topMiss", "hotMiss", "all"].includes(filter)
  );
  const q = params.get("q") || "";
  const number = params.get("number") || "";
  const sort = params.get("sort") || "";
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
  const m = data.metadata;
  const windowDays =
    m.historyScope === "published_subset"
      ? 7
      : m.historyScope === "generation"
        ? m.config?.recentTopicLookbackDays
        : null;
  return (
    <div id="candidate-list" data-cross={cross} className="mb-6 scroll-mt-20">
      <div className={s.row}>
        <p>
          <span className="hidden sm:inline">{data.date} · </span>
          {data.effective ? "已刊" : data.id.startsWith("run:") ? label(data.outcome) : "非生效版本"}
          {cross ? (
            windowDays == null ? (
              " · 历史窗口未知"
            ) : (
              ` · 回看 ${windowDays} 天`
            )
          ) : hot ? (
            <button
              className="hover:underline"
              title="通过评估、建议热点且相关分至少 90 的未引用候选"
              onClick={() => go({ filter: "hotMiss", search: null, q: null, number: null, page: null })}
            >
              　建议热点 ≥90 · {hot[1] - hot[0]} 条未选
            </button>
          ) : (
            " · 热点评估记录不全"
          )}
        </p>
        {data.effective && <a href={`/daily/${data.date}`}>正文 ↗</a>}
      </div>
      <div className={s.row + " mb-3"}>
        <div className="flex gap-1">
          {(cross ? ["all"] : ["hotMiss", "topMiss", "all"]).map((k) => (
            <SelectableButton
              key={k}
              variant="pill"
              active={filter === k}
              aria-pressed={filter === k}
              className="!px-2"
              onClick={() => go({ filter: k, page: null, q: null, number: null, sort: null })}
            >
              {k === "all" ? "全部" : k === "hotMiss" ? "热点未选" : "前十未选"}
            </SelectableButton>
          ))}
        </div>
        <Button
          aria-expanded={params.get("search") === "1" || (!params.has("search") && advanced)}
          size="sm"
          onClick={() =>
            go({ search: params.get("search") === "1" || (!params.has("search") && advanced) ? "0" : "1" })
          }
        >
          筛选
        </Button>
      </div>
      {(params.get("search") === "1" || (!params.has("search") && advanced)) && (
        <form
          className={s.filters}
          key={q + "|" + number}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            go({ filter, q: String(f.get("q")).trim(), number: String(f.get("number")), page: null });
          }}
        >
          <input
            name="q"
            aria-label="搜索候选标题"
            placeholder="搜索候选标题"
            maxLength={120}
            defaultValue={q}
          />
          <input
            name="number"
            type="number"
            min="1"
            max="2147483647"
            aria-label="候选编号"
            placeholder="编号"
            defaultValue={number}
          />
          <Button size="sm" type="submit">
            搜索
          </Button>
          <select
            aria-label="候选筛选"
            value={filter}
            onChange={(e) => go({ filter: e.target.value, page: null })}
          >
            <option value="all">全部候选</option>
            {Object.entries(filters).map(([k, [text]]) => (
              <option key={k} value={k}>
                {text}
              </option>
            ))}
            <optgroup label="最终阶段">
              {Object.keys(stages).map((k) => (
                <option key={k} value={k}>
                  {stageName(k, data.totals.referencesKnown)}
                </option>
              ))}
            </optgroup>
          </select>
          <select
            aria-label="候选排序"
            value={sort}
            onChange={(e) => go({ filter, sort: e.target.value, page: null })}
          >
            <option value="">追踪顺序</option>
            <option value="relevance">相关分降序</option>
          </select>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => go({ filter: "all", page: null, q: null, number: null, sort: null })}
          >
            重置
          </Button>
        </form>
      )}
      <Query<QualityCandidates | { missing: true }> query={query.toString()}>
        {(result) =>
          "missing" in result ? (
            <p>此版本暂无追踪记录</p>
          ) : (
            <>
              {!result.items.length && (
                <EmptyState>
                  {q || number || result.page > 1
                    ? "没有匹配的候选"
                    : (filter === "hotMiss" && !hot) || (filter === "topMiss" && !top)
                      ? "记录不全，无法确认未选候选"
                      : filter === "hotMiss" || filter === "topMiss"
                        ? "当前范围没有待查候选"
                        : cross
                          ? "未留存匹配的跨日证据"
                          : "没有匹配的候选"}
                </EmptyState>
              )}
              {!!result.items.length && (
                <div className="mt-4 divide-y divide-[color:var(--line)]">
                  <div className={s.newsHead}>
                    <span>新闻标题</span>
                    {cross && <span>历史关联</span>}
                    <span>去向</span>
                  </div>
                  {result.items.map((row) => {
                    const h = row.evidence.history;
                    const last = h.matches.reduce<(typeof h.matches)[number] | undefined>(
                      (prev, v) => (!prev || prev.date < v.date ? v : prev),
                      undefined,
                    );
                    const related = last?.by.includes("item")
                      ? "同条"
                      : last?.by.includes("cluster")
                        ? "同簇"
                        : last
                          ? "标题匹配"
                          : label(row.evidence.assessment?.historyDecision);
                    return (
                      <Inspector
                        title={row.title}
                        key={query.toString() + row.ordinal}
                        className={s.news + " group hover:bg-[var(--bg-muted)] transition-colors"}
                        trigger={
                          <>
                            <span className="font-medium group-hover:text-[var(--accent)]">{row.title}</span>
                            {cross && (
                              <span className="text-xs text-[var(--muted)]">
                                {last?.date || h.matchedDate || "日期未知"} · {related}
                              </span>
                            )}
                            <StatusTag tone={row.cited ? "success" : "neutral"}>
                              {stageName(row.stage, row.citation !== "unknown")}
                            </StatusTag>
                          </>
                        }
                      >
                        {() => <Evidence {...{ row, data, cross }} />}
                      </Inspector>
                    );
                  })}
                </div>
              )}
              {(result.total > 10 || result.page > 1 || result.pageSize !== 10) && (
                <Pager
                  data={result}
                  onChange={(page, size) => go({ filter, page, size }, "candidate-list")}
                />
              )}
            </>
          )
        }
      </Query>
    </div>
  );
}

function Evidence({ row, data, cross }: { row: Row; data: QualityDay; cross: boolean }) {
  const e = row.evidence;
  const h = e.history;
  const blockName = (key?: string | null) =>
    data.totals.breakdown.find((b) => b.key === key)?.title || label(key);
  const event = new URLSearchParams({ date: data.date, ...(e.channelId && { channel: e.channelId }) });
  const matches = [...h.matches].sort((a, b) => b.date.localeCompare(a.date));
  const last = matches[0];
  const previousDate = last?.date || h.matchedDate;
  const compare = cross || row.crossDay;
  const sources = new Map<string, Set<string>>();
  if (e.sourceName) sources.set(e.sourceName, new Set());
  for (const item of [...(e.sources ?? []), ...(h.evidence ?? [])]) {
    const titles = sources.get(item.sourceName) ?? new Set<string>();
    if ("publishedAt" in item && item.publishedAt) titles.add(item.publishedAt);
    if (item.title !== row.title) titles.add(item.title);
    if ("summary" in item && item.summary && item.summary !== e.summary) titles.add(item.summary);
    sources.set(item.sourceName, titles);
  }
  const eventFacts = [e.eventSubject, e.eventAction, e.eventObject].filter(Boolean).join(" ");
  const today = e.summary || eventFacts;
  const previous = [last?.eventSubject, last?.eventAction, last?.eventObject].filter(Boolean).join(" ");
  const assessment = e.assessment;
  return (
    <div className={s.evidence}>
      <div className={s.facts}>
        <strong>{stageName(row.stage, row.citation !== "unknown")}</strong>
        {row.stage !== "retained" && <span>{label(row.citation)}</span>}
        {!compare && <span>{data.date}</span>}
      </div>
      {compare ? (
        <>
          <div className={s.compare}>
            <div>
              <h3>{data.date} · 当日</h3>
              <p>{today || h.evidence?.[0]?.summary || "未留存事实摘要"}</p>
            </div>
            <div>
              <h3>{previousDate || "日期未知"} · 历史</h3>
              <p>{previous || last?.title || h.matchedTitle || "未留存历史事实"}</p>
            </div>
          </div>
          <div className={s.facts}>
            <span>历史判断 {label(assessment?.historyDecision)}</span>
            <span>事实增量待复核</span>
          </div>
          {!last && <p>没有可核对的历史来源行</p>}
          {last && h.matchedTitle && h.matchedTitle !== last.title && h.matchedTitle !== last.topic && (
            <p>
              历史匹配 {h.matchedDate} {h.matchedTitle}
            </p>
          )}
          {matches.map((match, i) => {
            const by: string[] = match.by.map((k) =>
              k === "cluster" ? "同簇" : k === "item" ? "同条" : "标题匹配",
            );
            if (match.sourceName && h.evidence?.some((v) => v.sourceName === match.sourceName))
              by.push("同来源");
            return (
              <p key={i}>
                <a href={`/daily/${match.date}`}>{match.date} ↗</a> · 相隔{" "}
                {(Date.parse(data.date) - Date.parse(match.date)) / 86400000} 天 · {by.join("、")}　
                {match.sourceName}
                {match.eventDate && <span>　事件日期 {match.eventDate}</span>}
                {i > 0 && (
                  <span>
                    　{[match.eventSubject, match.eventAction, match.eventObject].filter(Boolean).join(" ")}
                  </span>
                )}
                {match.title !== row.title && (i > 0 || previous) && <span>　{match.title}</span>}
                {match.topic !== row.title && match.topic !== match.title && <span>　{match.topic}</span>}
              </p>
            );
          })}
        </>
      ) : (
        today && <p>{today}</p>
      )}
      {!!e.final.length && (
        <section>
          <h2>正文引用</h2>
          {e.final.map((t, i) => (
            <p key={i}>
              {blockName(t.block)} · 编号 {t.sourceIds.join("、")} {t.title !== row.title && t.title}
            </p>
          ))}
        </section>
      )}
      <section>
        <h2>来源证据</h2>
        {eventFacts && eventFacts !== today && eventFacts !== row.title && <p>{eventFacts}</p>}
        <p className={s.facts}>
          {e.eventDate && <span>事件日期 {e.eventDate}</span>}
          <span>当日来源 {h.todayDistinct ?? "未知"}</span>
          <span>当日条目 {h.todayItems ?? "未知"}</span>
          {compare && (
            <span>
              样本新增来源{" "}
              {h.addedEvidenceSources == null
                ? "未知"
                : h.addedEvidenceSources.length + " " + h.addedEvidenceSources.join("、")}
            </span>
          )}
        </p>
        {[...sources].map(([name, titles]) => (
          <p key={name}>
            {name}
            {titles.size > 0 && " · " + [...titles].join("、")}
          </p>
        ))}
        {!sources.size && <p>{e.sourceName || "未留存来源"}</p>}
        <a href={"/events?" + event}>当日事件速览 ↗</a>
      </section>
      <section>
        <h2>评分与名次</h2>
        <p className={s.facts}>
          <span>候选编号 {row.number ?? "未编号"}</span>
          <span>相关分 {row.relevance ?? "未知"}</span>
          <span>排名分 {row.score == null ? "未知" : Number(row.score.toFixed(2))}</span>
        </p>
        <p className={s.facts}>
          <span>入池前顺序 {row.poolRank ?? "未知"}</span>
          <span>池内频道名次 {e.channelRank ?? "未知"}</span>
          <span>快照位置 {row.snapshotRank ?? "未知"}</span>
          <span>建议栏目 {blockName(row.suggested)}</span>
        </p>
        {e.nomination && (
          <p className={s.facts}>
            <span>规划 · {blockName(e.nomination.block)}</span>
            <span>优先分 {e.nomination.priority}</span>
            <span>{e.nomination.retained ? "主题保留" : "主题裁剪"}</span>
          </p>
        )}
      </section>
    </div>
  );
}
