import type { QualityCandidates, QualityDay } from "@/lib/daily-report/quality-query";
import { Button } from "@/components/ui/button";
import { label, stages, stageName, Pager, Query, type Navigation } from "./shared";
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
  const filter = params.get("filter") || "";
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
    ...(filter && (filters[filter]?.[1] ?? { stage: filter })),
  });
  const m = data.metadata;
  const windowDays =
    m.historyScope === "published_subset"
      ? 7
      : m.historyScope === "generation"
        ? m.config?.recentTopicLookbackDays
        : null;
  return (
    <section id="candidate-list">
      <h2>{cross ? "跨日证据" : "候选追踪"}</h2>
      {cross && (
        <p>
          {m.historyScope === "generation"
            ? "生成时历史输入"
            : m.historyScope === "published_subset"
              ? "可核已刊子集"
              : "仅有快照"}{" "}
          · {windowDays == null ? "窗口未知" : `回看 ${windowDays} 天`}
        </p>
      )}
      <form
        className={s.filters}
        key={q + "|" + number}
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          go({ q: String(f.get("q")).trim(), number: String(f.get("number")), page: null });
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
          <option value="">全部候选</option>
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
        <select aria-label="候选排序" value={sort} onChange={(e) => go({ sort: e.target.value, page: null })}>
          <option value="">追踪顺序</option>
          <option value="relevance">相关分降序</option>
        </select>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => go({ filter: null, page: null, q: null, number: null, sort: null })}
        >
          重置
        </Button>
      </form>
      <Query<QualityCandidates | { missing: true }> query={query.toString()}>
        {(result) =>
          "missing" in result ? (
            <p>此版本暂无追踪记录</p>
          ) : (
            <>
              {!result.items.length && <p>没有匹配的候选</p>}
              {result.items.map((row) => (
                <details key={data.id + ":" + row.ordinal} open={cross || !!number}>
                  <summary>
                    <strong>
                      {row.number != null ? "#" + row.number : "未编号"}　{row.title}
                    </strong>
                    <small className={s.facts}>
                      <span>{stageName(row.stage, row.citation !== "unknown")}</span>
                      {row.stage !== "retained" && <span>{label(row.citation)}</span>}
                      <span>相关分 {row.relevance ?? "未知"}</span>
                      <span>排名分 {row.score == null ? "未知" : Number(row.score.toFixed(2))}</span>
                    </small>
                  </summary>
                  <Evidence {...{ row, data, cross }} />
                </details>
              ))}
              <Pager data={result} onChange={(page, size) => go({ page, size }, "candidate-list")} />
            </>
          )
        }
      </Query>
    </section>
  );
}

function Evidence({ row, data, cross }: { row: Row; data: QualityDay; cross: boolean }) {
  const e = row.evidence;
  const h = e.history;
  const blockName = (key?: string | null) =>
    data.totals.breakdown.find((b) => b.key === key)?.title || label(key);
  const links = e.sources ?? [];
  const today = h.evidence ?? [];
  const event = new URLSearchParams({ date: data.date, ...(e.channelId && { channel: e.channelId }) });
  return (
    <div className={s.evidence}>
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
      <div className={cross ? s.compare : ""}>
        <div>
          <h3>{data.date} · 当日</h3>
          <p>{[e.eventDate, e.eventSubject, e.eventAction, e.eventObject].filter(Boolean).join(" ")}</p>
          <p>
            {e.sourceName} {e.summary}
          </p>
          {today.map((item, i) => (
            <p key={i}>
              {item.sourceName} · {item.title}　{item.summary}
            </p>
          ))}
          <p>
            当日来源 {h.todayDistinct ?? "未知"}　当日条目 {h.todayItems ?? "未知"}
          </p>
          <p>正文引用 · {label(row.citation)}</p>
          {e.final.map((t, i) => (
            <p key={i}>
              {blockName(t.block)} · {t.title}　编号 {t.sourceIds.join("、")}
            </p>
          ))}
          {links.map((l, i) => (
            <p key={i}>
              {l.sourceName} · {l.title}
            </p>
          ))}
          <a href={"/events?" + event}>当日事件速览 ↗</a>
        </div>
        {(cross || row.crossDay) && (
          <div>
            <h3>历史对照 · {label(e.assessment?.historyDecision)}</h3>
            {(h.matchedTitle || h.matchedDate) && (
              <p>
                {h.matchedDate} {h.matchedTitle}
              </p>
            )}
            {!h.matches.length && <p>没有可核对的历史来源行</p>}
            {h.matches.map((match, i) => {
              const gap = (Date.parse(data.date) - Date.parse(match.date)) / 86400000;
              const by: string[] = match.by.map((k) =>
                k === "cluster" ? "同簇" : k === "item" ? "同条" : "标题匹配",
              );
              if (match.sourceName && today.some((v) => v.sourceName === match.sourceName)) by.push("同来源");
              return (
                <div key={i}>
                  <a href={`/daily/${match.date}`}>{match.date} ↗</a> · 相隔 {gap} 天
                  <p>
                    {by.join(" · ")}　{match.sourceName}
                  </p>
                  <p>
                    {match.topic}　{match.title}
                  </p>
                  <p>
                    {[match.eventDate, match.eventSubject, match.eventAction, match.eventObject]
                      .filter(Boolean)
                      .join(" ")}
                  </p>
                </div>
              );
            })}
            <p>
              样本新增来源{" "}
              {h.addedEvidenceSources == null
                ? "未知"
                : h.addedEvidenceSources.length + " " + h.addedEvidenceSources.join("、")}
            </p>
            <p>事实增量 · 待复核</p>
          </div>
        )}
      </div>
    </div>
  );
}
