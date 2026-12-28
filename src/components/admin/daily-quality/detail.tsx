import { useState } from "react";
import { SelectableButton } from "@/components/ui/selectable-button";
import type { QualityDay } from "@/lib/daily-report/quality-query";
import { label, ratio, duration, stageName, type Navigate } from "./shared";
import s from "./quality.module.css";

const columns = ["栏目", "供给候选", "最低", "推荐", "动态建议", "提名", "保留", "实际", "上限"];

export function Detail({ data, go }: { data: QualityDay; go: Navigate }) {
  const [tab, setTab] = useState("选稿流程");
  const { metadata: m, totals: t, task } = data;
  const filter = (filter: string) => go({ filter, page: null, q: null, number: null }, "candidate-list");
  const funnel = {
    pool: "入池",
    beforeSampling: "去重后",
    sampled: "快照",
    assessed: "已评估",
    passed: "评估通过",
    nominated: "规划提名",
    cited: "正文引用",
  };
  const elapsed =
    task?.finishedAt && task.startedAt ? +new Date(task.finishedAt) - +new Date(task.startedAt) : null;
  const usage = task?.usage.length ? task.usage : m.usage?.breakdown;
  return (
    <>
      <div className="flex gap-1 flex-wrap">
        {["选稿流程", "分栏", "运行与用量"].map((k) => (
          <SelectableButton
            key={k}
            variant="pill"
            active={tab === k}
            aria-pressed={tab === k}
            onClick={() => setTab(k)}
          >
            {k}
          </SelectableButton>
        ))}
      </div>
      {tab === "选稿流程" && (
        <>
          <div className={s.kpis}>
            <button onClick={() => filter("top")}>
              前十覆盖<b>{ratio(t.top)}</b>
            </button>
            <button onClick={() => filter("hot")}>
              热点 ≥90 覆盖<b>{ratio(t.hot)}</b>
            </button>
            <button onClick={() => filter("low")}>
              低相关引用<b>{ratio(t.low)}</b>
            </button>
            <button onClick={() => filter("published")}>
              <span>主题 / 引用编号 / 来源行</span>
              <b>
                {t.topics ?? "未知"} / {t.cited ?? "未知"} / {t.sources ?? "未知"}
              </b>
            </button>
          </div>
          <section>
            <h2>候选漏斗</h2>
            <div className={s.funnel}>
              {(Object.keys(funnel) as (keyof typeof funnel)[]).map((k) => (
                <span key={k}>
                  {funnel[k]}
                  <b>{t[k] ?? "未知"}</b>
                  {t.pool != null && t.pool > 0 && t[k] != null && t[k] <= t.pool && (
                    <i aria-hidden="true" style={{ width: (t[k] / t.pool) * 100 + "%" }} />
                  )}
                </span>
              ))}
            </div>
            <h3>候选最终阶段</h3>
            <div className={s.tags}>
              {Object.entries(t.counts).map(([key, n]) => (
                <button key={key} onClick={() => filter(key)}>
                  {stageName(key, t.referencesKnown)} {n}
                </button>
              ))}
            </div>
            <div className={s.tags}>
              <button onClick={() => filter("topMiss")}>前十未选</button>
              <button onClick={() => filter("hotMiss")}>热点未选</button>
              <button onClick={() => filter("missing")}>引用缺来源行 {t.missingSource ?? "未知"}</button>
            </div>
            {!t.referencesKnown && t.topics != null && (
              <p>
                未映射编号 {t.unresolvedNumbers} · 无编号主题 {t.topicsWithoutReferences}
              </p>
            )}
          </section>
        </>
      )}
      {tab === "分栏" && (
        <section>
          <h2>分栏主题数与候选供给</h2>
          {t.breakdown.length ? (
            <div className={s.table}>
              <table>
                <thead>
                  <tr>
                    {columns.map((k) => (
                      <th key={k}>{k}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {t.breakdown.map((b, i) => (
                    <tr key={i}>
                      <th>{b.title || label(b.key)}</th>
                      {[
                        b.supply,
                        b.min,
                        b.recommended,
                        b.suggested,
                        b.nominated,
                        b.retained,
                        t.topics == null ? null : b.actual,
                        b.max,
                      ].map((v, j) => (
                        <td key={j} data-label={columns[j + 1]}>
                          {v ?? "未知"}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p>暂无分栏记录</p>
          )}
        </section>
      )}
      {tab === "运行与用量" && (
        <section>
          <h2>运行与审核</h2>
          <p className={s.facts}>
            <span>成稿模型 {m.model || "未知"}</span>
            <span>耗时 {duration(elapsed)}</span>
            <span>实际调用 {task?.calls ?? m.usage?.actual ?? "未知"}</span>
            <span>任务 {label(task?.status)}</span>
          </p>
          <p className={s.facts}>
            <span>审核 {label(t.review)}</span>
            <span>尝试 {m.reviewAttempts ?? "未知"} 次</span>
            <span>重试阶段 {label(m.retryStage)}</span>
            <span>写作重试 {String(m.write?.writeRetryCount ?? "未知")}</span>
            <span>修复 {String(m.write?.repairCount ?? "未知")}</span>
          </p>
          {data.outcome === "skipped" && m.reason && <p>{m.reason}</p>}
          {m.failedStage && <p>失败阶段 · {label(m.failedStage)}</p>}
          {m.violations?.map((v, i) => (
            <p key={i}>
              {v.code} {v.topicIds?.join("、")}{" "}
              {v.candidateIds?.map((n) => (
                <button
                  key={n}
                  onClick={() => go({ number: n, filter: null, page: null, q: null }, "candidate-list")}
                >
                  候选 #{n}
                </button>
              ))}
            </p>
          ))}
          <section>
            <h2>阶段、模型与用量</h2>
            <p>
              版本 {data.id}　流水线 {m.pipeline ?? "未知"}　模板 {m.template ?? "未知"}
            </p>
            <p>
              配置主模型 {String(m.config?.mainModel ?? "未知")}　审核模型{" "}
              {String(m.config?.reviewModel ?? "未知")}　准入分{" "}
              {String(m.config?.minRelevanceScore ?? "未知")}
            </p>
            {Object.entries(m.attempts ?? {}).map(([key, n]) => (
              <span key={key}>
                {label(key)} {n} 次　
              </span>
            ))}
            {(task?.timeline.length ? task.timeline : task?.stages)?.map((stage, i) => (
              <p key={i}>
                {label(stage.key)} · {label(stage.status)} · {duration(stage.durationMs)}{" "}
                {"modelName" in stage && String(stage.modelName ?? "")}
              </p>
            ))}
            {usage?.map((u) => (
              <p key={u.key}>
                {u.label} · {u.modelNames?.join("、") || "模型未知"} · {u.actual} 次 ·{" "}
                {u.totalTokens ?? "未知"} tokens（{label(u.tokenUsageSource)}）
              </p>
            ))}
            {data.taskRunId && task && (
              <a href={`/admin?tab=monitoring&section=tasks&task=${encodeURIComponent(data.taskRunId)}`}>
                查看任务详情 ↗
              </a>
            )}
          </section>
        </section>
      )}
    </>
  );
}
