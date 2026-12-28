import { useState } from "react";
import type { QualityDay } from "@/lib/daily-report/quality-query";
import { Fact, label, percent, duration, stageName, Tabs, type Navigate } from "./shared";
import s from "./quality.module.css";

const tabs = ["选稿", "分栏", "运行"] as const;
const flow = {
  pool: "入池",
  beforeSampling: "去重后",
  sampled: "快照",
  assessed: "已评估",
  passed: "评估通过",
  nominated: "规划提名",
  cited: "正文引用",
} as const;

function Stat({ name, pair, onClick }: { name: string; pair?: number[] | null; onClick: () => void }) {
  return (
    <button type="button" className={s.stat} onClick={onClick}>
      <span>{name}</span>
      <b>{pair ? percent(pair[0], pair[1]) : "未知"}</b>
      <small>{pair ? pair.join(" / ") : "记录不全"}</small>
    </button>
  );
}

export function Detail({ data, go }: { data: QualityDay; go: Navigate }) {
  const [tab, setTab] = useState<(typeof tabs)[number]>("选稿");
  const { metadata: m, totals: t, task } = data;
  const filter = (filter: string) => go({ filter, page: null, q: null, number: null, sort: null }, "candidate-list");
  const steps = (Object.keys(flow) as (keyof typeof flow)[]).filter(
    // Repeated counts add no information.
    (k, i, all) => i === 0 || t[k] == null || t[k] !== t[all[i - 1]],
  );
  const counts = Object.entries(t.counts)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const elapsed = task?.finishedAt && task.startedAt ? +new Date(task.finishedAt) - +new Date(task.startedAt) : null;
  const usage = task?.usage.length ? task.usage : m.usage?.breakdown;
  const timeline = task?.timeline.length ? task.timeline : task?.stages;
  const retries = [
    ["审核重试", m.reviewAttempts == null ? null : m.reviewAttempts - 1],
    ["写作重试", m.write?.writeRetryCount],
    ["修复", m.write?.repairCount],
  ].filter(([, n]) => typeof n === "number" && n > 0);
  return (
    <>
      <Tabs label="生成详情" items={tabs} value={tab} onChange={setTab} />
      {tab === "选稿" && (
        <>
          <div className={s.stats}>
            <Stat name="前十覆盖" pair={t.top} onClick={() => filter("top")} />
            <Stat name="热点覆盖" pair={t.hot} onClick={() => filter("hot")} />
            <Stat name="低相关引用" pair={t.low} onClick={() => filter("low")} />
          </div>
          <section>
            <h4>流程</h4>
            <ol className={s.flow}>
              {steps.map((k) => (
                <li key={k}>
                  {flow[k]} <b>{t[k] ?? "未知"}</b>
                </li>
              ))}
              <li>
                正文主题 <b>{t.topics ?? "未知"}</b>
              </li>
            </ol>
          </section>
          <section>
            <h4>去向</h4>
            <ul className={s.rows}>
              {counts.map(([key, n]) => (
                <li key={key}>
                  <button type="button" className={s.rowButton} onClick={() => filter(key)}>
                    <span>{stageName(key, t.referencesKnown)}</span>
                    <b>{n}</b>
                  </button>
                </li>
              ))}
              {!!t.missingSource && (
                <li>
                  <button type="button" className={s.rowButton} onClick={() => filter("missing")}>
                    <span>引用缺来源行</span>
                    <b>{t.missingSource}</b>
                  </button>
                </li>
              )}
              {!counts.length && <li className={s.muted}>暂无候选记录</li>}
            </ul>
            {!t.referencesKnown && t.topics != null && (
              <p className={s.muted}>
                引用无法核对 · 未映射编号 {t.unresolvedNumbers} · 无编号主题 {t.topicsWithoutReferences}
              </p>
            )}
          </section>
        </>
      )}
      {tab === "分栏" && (
        <section>
          {t.breakdown.length ? (
            <div className={s.table}>
              <table>
                <thead>
                  <tr>
                    {["栏目", "供给", "提名", "保留", "正文", "上限"].map((k) => (
                      <th key={k}>{k}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {t.breakdown.map((b, i) => (
                    <tr key={i}>
                      <th>{b.title || label(b.key)}</th>
                      {[b.supply, b.nominated, b.retained, t.topics == null ? null : b.actual, b.max].map((v, j) => (
                        <td key={j}>{v ?? "—"}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={s.muted}>暂无分栏记录</p>
          )}
        </section>
      )}
      {tab === "运行" && (
        <>
          <div className={s.facts}>
            <Fact name="模型">{m.model || "未知"}</Fact>
            <Fact name="耗时">{duration(elapsed)}</Fact>
            <Fact name="调用">{task?.calls ?? m.usage?.actual ?? "未知"}</Fact>
            <Fact name="审核">
              {label(t.review)}
              {m.reviewAttempts != null && <span className={s.muted}>{m.reviewAttempts} 次</span>}
            </Fact>
            {!!retries.length && (
              <Fact name="重试">
                {retries.map(([k, n]) => `${k} ${n}`).join(" · ")}
                {m.retryStage && <span className={s.muted}>{label(m.retryStage)}</span>}
              </Fact>
            )}
            {m.template && <Fact name="模板">{m.template}</Fact>}
          </div>
          {data.outcome === "skipped" && m.reason && <p>{m.reason}</p>}
          {m.failedStage && <p className={s.danger}>失败阶段 · {label(m.failedStage)}</p>}
          {!!m.violations?.length && (
            <section>
              <h4>审核问题</h4>
              <ul className={s.rows}>
                {m.violations.map((v, i) => (
                  <li key={i}>
                    <span>
                      {v.code} {v.topicIds?.join("、")}
                    </span>
                    {v.candidateIds?.map((n) => (
                      <button
                        type="button"
                        className={s.link}
                        key={n}
                        onClick={() => go({ number: n, filter: null, page: null, q: null }, "candidate-list")}
                      >
                        候选 #{n}
                      </button>
                    ))}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!!timeline?.length && (
            <section>
              <h4>阶段</h4>
              <ul className={s.rows}>
                {timeline.map((stage, i) => (
                  <li key={i} className={s.split}>
                    <span>
                      {label(stage.key)}
                      {"modelName" in stage && stage.modelName ? (
                        <span className={s.muted}>{String(stage.modelName)}</span>
                      ) : null}
                    </span>
                    <span className={s.muted}>
                      {label(stage.status)} · {duration(stage.durationMs)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!!usage?.length && (
            <section>
              <h4>用量</h4>
              <ul className={s.rows}>
                {usage.map((u) => (
                  <li key={u.key} className={s.split}>
                    <span>
                      {u.label}
                      <span className={s.muted}>{u.modelNames?.join("、") || "模型未知"}</span>
                    </span>
                    <span className={s.muted}>
                      {u.actual} 次 · {u.totalTokens?.toLocaleString("zh-CN") ?? "未知"} tokens（
                      {label(u.tokenUsageSource)}）
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {data.taskRunId && task && (
            <div className={s.footnote}>
              <span />
              <a href={`/admin?tab=monitoring&section=tasks&task=${encodeURIComponent(data.taskRunId)}`}>
                查看任务详情 ↗
              </a>
            </div>
          )}
        </>
      )}
    </>
  );
}
