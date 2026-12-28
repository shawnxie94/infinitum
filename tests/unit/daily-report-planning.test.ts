import { buildQualityTrace } from "@/lib/daily-report/quality-trace";
import { captureLimits, capturePool } from "@/lib/daily-report/quality-input";
import { describe, expect, it } from "vitest";

import {
  buildDailyReportCandidateBriefs,
  applyDailyReportRepairPatches,
  getDailyReportTopicPriority,
  materializeDailyReportPlan,
  normalizeDailyReportDraftForTemplate,
  omitInvalidOptionalDailyReportTopics,
  orderAndLimitDailyReportPlan,
  orderAndLimitDailyReportPlanWithAudit,
  orderDailyReportDraft,
  splitDailyReportCandidates,
  validateDailyReportAssessments,
  validateDailyReportDraft,
  validateDailyReportPlan,
  validateDailyReportPlanSectionQuantities,
} from "@/lib/daily-report/planning";
import { suggestDailyReportCounts } from "@/lib/daily-report/quotas";
import { createDailyReportTemplate, normalizeDailyReportTemplateConfig } from "@/lib/daily-report/template";
import type {
  DailyReportCandidateAssessment,
  DailyReportPlanningCandidate,
  DailyReportPlanSelection,
} from "@/lib/daily-report/types";

function candidate(id: number, overrides: Partial<DailyReportPlanningCandidate> = {}): DailyReportPlanningCandidate {
  return {
    id,
    sourceNumber: id,
    sourceKey: `item:item-${id}`,
    itemId: `item-${id}`,
    clusterId: null,
    title: `候选 ${id} 标题`,
    itemTitle: `候选 ${id} 原标题`,
    sourceName: "测试来源",
    url: `https://example.com/${id}`,
    summary: "候选摘要",
    qualityScore: 80,
    candidateScore: 80,
    sourceCount: 1,
    itemCount: 1,
    createdAt: "2026-08-14T00:00:00.000Z",
    publishedAt: "2026-08-14T00:00:00.000Z",
    eventType: "release",
    eventSubject: "主体",
    eventAction: "发布",
    eventObject: `对象-${id}`,
    eventDate: "2026-08-14",
    evidence: [],
    ...overrides,
  };
}

function assessment(id: number, overrides: Partial<DailyReportCandidateAssessment> = {}): DailyReportCandidateAssessment {
  return {
    candidateId: id,
    relevanceScore: 80,
    isWorthReading: true,
    suggestedBlockKey: "hot-topics",
    historyDecision: "new",
    matchedRecentTopicTitle: null,
    ...overrides,
  };
}

function template() {
  return normalizeDailyReportTemplateConfig({
    schemaVersion: 2,
    headlineInstruction: "生成标题",
    recentTopicRules: [],
    globalRules: [],
    blocks: [
      { type: "text", title: "摘要", bodyInstruction: "生成摘要" },
      {
        type: "section",
        key: "hot-topics",
        title: "热点事件",
        description: "重要事件",
        required: true,
        minItems: 1,
        maxItems: 3,
        item: { bodyInstruction: "说明事件", notes: [] },
      },
    ],
  });
}

function orderedTemplate() {
  return normalizeDailyReportTemplateConfig({
    schemaVersion: 2,
    headlineInstruction: "生成标题",
    recentTopicRules: [],
    globalRules: [],
    blocks: [
      { type: "text", title: "摘要", bodyInstruction: "生成摘要" },
      {
        type: "section",
        key: "hot-topics",
        title: "热点事件",
        description: "重要事件",
        required: true,
        minItems: 1,
        maxItems: 2,
        item: { bodyInstruction: "说明事件", notes: [] },
      },
      {
        type: "section",
        key: "changes-practice",
        title: "变更与实践",
        description: "实践变化",
        required: false,
        minItems: 0,
        maxItems: 3,
        item: { bodyInstruction: "说明变化", notes: [] },
      },
    ],
  });
}

describe("daily report planning contracts", () => {
  it.each([
    { scores: [100, 50], prior: [1, 3], total: 20, expected: [11, 9] },
    { scores: [100, 50], prior: [0, 0], total: 10, expected: [8, 2] },
    { scores: [0, 0], prior: [1, 3], total: 8, expected: [2, 6] },
    { scores: [0, 0], prior: [0, 0], total: 5, expected: [3, 2] },
    { scores: [100, 0], prior: [1, 0], total: 9, expected: [4, 5], cap: 4 },
    { scores: [0, 100], prior: [0, 1], total: 9, expected: [2, 7], min: 2 },
    { scores: [90, 90], prior: [1, 1], total: 9, expected: [2, 2], supply: 2 },
  ])("distributes bounded shares %j", ({ scores, prior, total, expected, cap, min, supply = 20 }) => {
    const config = orderedTemplate();
    const sections = config.blocks.filter(b => b.type === "section");
    const briefs = sections.flatMap((block, index) => {
      Object.assign(block, { key: "custom-" + index, required: false, minItems: index ? 0 : min ?? 0,
        recommendedItems: prior[index] || undefined, maxItems: index ? null : cap ?? null });
      return Array.from({ length: supply }, (_, n) => ({
        candidateId: index * 100 + n, suggestedBlockKey: block.key, relevanceScore: scores[index],
      }));
    });
    expect(suggestDailyReportCounts({ ...config, maxTotal: total }, briefs)).toBeNull();
    config.recommendedTotal = total;
    briefs.push(briefs[0], { candidateId: 500, suggestedBlockKey: "unknown", relevanceScore: 100 });
    expect([...suggestDailyReportCounts(config, briefs)!.values()]).toEqual(expected);
    expect([...suggestDailyReportCounts(config, briefs.reverse())!.values()]).toEqual(expected);
  });

  it("allocates 30 from six priors summing to 25", () => {
    const config = normalizeDailyReportTemplateConfig(createDailyReportTemplate());
    const briefs = config.blocks.filter(b => b.type === "section").flatMap((block, index) =>
      Array.from({ length: 12 }, (_, n) => ({ candidateId: index * 12 + n, suggestedBlockKey: block.key, relevanceScore: 80 })));
    expect([...suggestDailyReportCounts(config, briefs)!.values()]).toEqual([6, 6, 4, 5, 4, 5]);
  });

  it("reserves minima then ranks across sections, counting merged sources once", () => {
    const config = { ...orderedTemplate(), maxTotal: 2 };
    const candidates = [10, 15, 99, 95, 80].map((candidateScore, i) => candidate(i+1, { candidateScore }));
    const assessments = candidates.map(c => assessment(c.id));
    const raw = materializeDailyReportPlan({ schemaVersion: 2, sections: [
      { blockKey: "hot-topics", topics: [{ candidateIds: [1] }, { candidateIds: [2] }] },
      { blockKey: "changes-practice", topics: [{ candidateIds: [5] }, { candidateIds: [3, 4] }] },
    ] });
    const { plan, audit } = orderAndLimitDailyReportPlanWithAudit(raw, config, candidates, assessments);
    expect(plan.sections.map(row => row.topics.map(t => t.candidateIds))).toEqual([[[2]], [[3, 4]]]);
    const trace = buildQualityTrace({ candidates, quality: {
      assessments, audit, config: { maxTotal: 2 }, limits: captureLimits(config, buildDailyReportCandidateBriefs(candidates, assessments)),
    } }, { sections: { "hot-topics": [{ title: "A", body: "first", sourceIds: [2] }],
      "changes-practice": [{ title: "B", body: "second", sourceIds: [3, 4] }] } }, [], null);
    expect(trace.totals).toMatchObject({ cited: 3, topics: 2, nominated: 5, counts: { global_cut: 2 } });
    expect(trace.totals.breakdown[0]).toMatchObject({ supply: 5, actual: 1, min: 1 });
    expect(audit).toMatchObject({ inputTopicCount: 4, outputTopicCount: 2, truncatedTopicCount: 2 });
    expect(validateDailyReportPlan(raw, candidates, assessments, config).map(v => v.code)).toContain("plan_max_total");
  });

  it("uses null batch size as one complete batch and fixed positive sizes", () => {
    const candidates = [candidate(1), candidate(2), candidate(3), candidate(4), candidate(5)];
    expect(splitDailyReportCandidates(candidates, null).map((batch) => batch.map((item) => item.id))).toEqual([[1, 2, 3, 4, 5]]);
    expect(splitDailyReportCandidates(candidates, 2).map((batch) => batch.map((item) => item.id))).toEqual([[1, 2], [3, 4], [5]]);
    expect(() => splitDailyReportCandidates(candidates, 0)).toThrow("正整数");
  });

  it("builds one bounded brief per ASSESS-approved candidate without pre-grouping topics", () => {
    const candidates = [
      candidate(1, { clusterId: "cluster-a", summary: "候选一摘要".repeat(100) }),
      candidate(2, { clusterId: "cluster-a", summary: "候选二摘要".repeat(100) }),
      candidate(3, { clusterId: "cluster-b" }),
    ];
    const assessments = [
      assessment(1, { relevanceScore: 70 }),
      assessment(2, { relevanceScore: 95 }),
      assessment(3, { isWorthReading: false }),
    ];

    const briefs = buildDailyReportCandidateBriefs(candidates, assessments);

    expect(briefs).toHaveLength(2);
    expect(briefs.map((brief) => brief.candidateId)).toEqual([1, 2]);
    expect(briefs[0]).toMatchObject({ candidateId: 1, clusterId: "cluster-a", relevanceScore: 70 });
    expect(briefs[0]?.summaryExcerpt).toHaveLength(320);
    expect(briefs[1]?.summaryExcerpt).toHaveLength(320);
    expect(JSON.stringify(briefs)).not.toContain("https://example.com/");
  });

  it("keeps all readable candidates within the PLAN brief budget", () => {
    const candidates = Array.from({ length: 500 }, (_, index) => candidate(index + 1, {
      title: `超长候选标题 ${"标题".repeat(100)}`,
      sourceName: `超长来源 ${"来源".repeat(60)}`,
      summary: "超长摘要。".repeat(200),
      eventObject: `对象-${index}-${"对象".repeat(80)}`,
    }));
    const assessments = candidates.map((item) => assessment(item.id, { relevanceScore: item.id % 100 }));

    const briefs = buildDailyReportCandidateBriefs(candidates, assessments);

    expect(briefs).toHaveLength(500);
    expect(JSON.stringify(briefs).length).toBeLessThanOrEqual(220_000);
  });

  it("materializes PLAN topic IDs in code and allows cross-cluster grouping", () => {
    const selection: DailyReportPlanSelection = {
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: [1, 2] }] }],
    };
    const plan = materializeDailyReportPlan(selection);

    expect(plan).toEqual({
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ topicId: "topic-1", candidateIds: [1, 2] }] }],
    });
    expect(validateDailyReportPlan(plan, [candidate(1), candidate(2)], [assessment(1), assessment(2)], template())).toEqual([]);
  });

  it("orders topics by the shared priority rule and truncates Block overflow locally", () => {
    const candidates = [
      candidate(1, { candidateScore: 60, qualityScore: 70 }),
      candidate(2, { candidateScore: 95, qualityScore: 90 }),
      candidate(3, { candidateScore: 80, qualityScore: 85 }),
    ];
    const assessments = [
      assessment(1, { relevanceScore: 60 }),
      assessment(2, { relevanceScore: 95 }),
      assessment(3, { relevanceScore: 80 }),
    ];
    const plan = orderAndLimitDailyReportPlan(
      materializeDailyReportPlan({
        schemaVersion: 2,
        sections: [
          { blockKey: "changes-practice", topics: [{ candidateIds: [1] }] },
          { blockKey: "hot-topics", topics: [{ candidateIds: [1] }, { candidateIds: [2] }, { candidateIds: [3] }] },
        ],
      }),
      orderedTemplate(),
      candidates,
      assessments,
    );

    expect(getDailyReportTopicPriority(plan.sections[0]?.topics[0] ?? { topicId: "missing", candidateIds: [] }, candidates, assessments)).toBeGreaterThan(0);
    expect(getDailyReportTopicPriority({ topicId: "missing", candidateIds: [] }, candidates, assessments)).toBe(-Infinity);
    expect(plan.sections.map((section) => section.blockKey)).toEqual(["hot-topics", "changes-practice"]);
    expect(plan.sections[0]?.topics.map((topic) => topic.candidateIds)).toEqual([[2], [3]]);
  });

  it("records topic priority components and locally truncated topics for audit", () => {
    const result = orderAndLimitDailyReportPlanWithAudit(
      materializeDailyReportPlan({
        schemaVersion: 2,
        sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: [1] }, { candidateIds: [2] }, { candidateIds: [3] }] }],
      }),
      template(),
      [
        candidate(1, { candidateScore: 60, qualityScore: 70 }),
        candidate(2, { candidateScore: 95, qualityScore: 90, sourceCount: 2, isFollowUp: true }),
        candidate(3, { candidateScore: 80, qualityScore: 85 }),
      ],
      [
        assessment(1, { relevanceScore: 60 }),
        assessment(2, { relevanceScore: 95 }),
        assessment(3, { relevanceScore: 80 }),
      ],
    );

    expect(result.audit).toMatchObject({
      schemaVersion: 1,
      topicPriorityVersion: "v1",
      inputTopicCount: 3,
      outputTopicCount: 3,
      truncatedTopicCount: 0,
    });
    expect(result.audit.sections[0]?.topics[0]).toMatchObject({
      candidateIds: [2],
      retained: true,
      priorityComponents: {
        candidateScore: 95,
        relevanceScore: 95,
        qualityScore: 90,
        evidenceBonus: 1.5,
        followUpBonus: 2,
      },
    });

    const overflow = orderAndLimitDailyReportPlanWithAudit(
      materializeDailyReportPlan({
        schemaVersion: 2,
        sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: [1] }, { candidateIds: [2] }, { candidateIds: [3] }, { candidateIds: [4] }] }],
      }),
      template(),
      [candidate(1), candidate(2), candidate(3), candidate(4)],
      [assessment(1), assessment(2), assessment(3), assessment(4)],
    );
    expect(overflow.audit.truncatedTopicCount).toBe(1);
    expect(overflow.audit.sections[0]?.topics.find((topic) => !topic.retained)).toMatchObject({
      candidateIds: [4],
      retained: false,
      topicId: null,
    });
  });

  it("reports raw section overflow before the local maxItems safety net", () => {
    const rawPlan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{
        blockKey: "hot-topics",
        topics: [{ candidateIds: [1] }, { candidateIds: [2] }, { candidateIds: [3] }, { candidateIds: [4] }],
      }],
    });

    expect(validateDailyReportPlanSectionQuantities(rawPlan, template())).toEqual([
      expect.objectContaining({
        code: "section_max_items",
        blockKey: "hot-topics",
        message: expect.stringContaining("超过最大 3 个"),
      }),
    ]);
    expect(orderAndLimitDailyReportPlanWithAudit(
      rawPlan,
      template(),
      [candidate(1), candidate(2), candidate(3), candidate(4)],
      [assessment(1), assessment(2), assessment(3), assessment(4)],
    ).plan.sections[0]?.topics).toHaveLength(3);
  });

  it("reorders generated blocks and items to the deterministic plan order", () => {
    const plan = orderAndLimitDailyReportPlan(
      materializeDailyReportPlan({
        schemaVersion: 2,
        sections: [
          { blockKey: "changes-practice", topics: [{ candidateIds: [3] }] },
          { blockKey: "hot-topics", topics: [{ candidateIds: [1] }, { candidateIds: [2] }] },
        ],
      }),
      orderedTemplate(),
      [candidate(1), candidate(2), candidate(3)],
      [assessment(1), assessment(2), assessment(3)],
    );
    const draft = orderDailyReportDraft({
      blocks: [
        {
          type: "section",
          blockKey: "changes-practice",
          title: "变更与实践",
          items: [{ topicId: "topic-3", title: "变化", body: "正文", sourceIds: [3] }],
        },
        {
          type: "text",
          title: "摘要",
          body: "摘要",
        },
        {
          type: "section",
          blockKey: "hot-topics",
          title: "热点事件",
          items: [
            { topicId: "topic-2", title: "热点二", body: "正文", sourceIds: [2] },
            { topicId: "topic-1", title: "热点一", body: "正文", sourceIds: [1] },
          ],
        },
      ],
    }, plan, orderedTemplate());

    expect(draft.blocks.map((block) => block.title)).toEqual(["摘要", "热点事件", "变更与实践"]);
    const hotBlock = draft.blocks.find((block) => block.type === "section" && block.blockKey === "hot-topics");
    expect(hotBlock?.type === "section" ? hotBlock.items.map((item) => item.topicId) : []).toEqual(["topic-1", "topic-2"]);
  });

  it("rejects duplicate candidate ownership across PLAN topics", () => {
    const plan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: [1, 2] }, { candidateIds: [2, 3] }] }],
    });
    const violations = validateDailyReportPlan(
      plan,
      [candidate(1), candidate(2), candidate(3)],
      [assessment(1), assessment(2), assessment(3)],
      template(),
    );

    expect(violations.map((violation) => violation.code)).toContain("duplicate_candidate");
  });

  it("rejects an obvious digest topic made of unrelated candidates", () => {
    const candidates = Array.from({ length: 5 }, (_, index) => candidate(index + 1, {
      eventSubject: `主体-${index + 1}`,
      eventObject: `对象-${index + 1}`,
    }));
    const plan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: candidates.map((item) => item.id) }] }],
    });

    const violations = validateDailyReportPlan(
      plan,
      candidates,
      candidates.map((item) => assessment(item.id)),
      template(),
    );

    expect(violations.map((violation) => violation.code)).toContain("topic_obvious_overmerge");
  });

  it("keeps a multi-source topic when candidates share an upstream cluster", () => {
    const candidates = Array.from({ length: 5 }, (_, index) => candidate(index + 1, {
      clusterId: "cluster-same-event",
      eventSubject: "同一主体",
      eventObject: "同一对象",
    }));
    const plan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: candidates.map((item) => item.id) }] }],
    });

    const violations = validateDailyReportPlan(
      plan,
      candidates,
      candidates.map((item) => assessment(item.id)),
      template(),
    );

    expect(violations.map((violation) => violation.code)).not.toContain("topic_obvious_overmerge");
  });

  it("validates complete ASSESS coverage and excludes candidates marked not worth reading", () => {
    const batch = [candidate(1), candidate(2)];
    expect(validateDailyReportAssessments(batch, [assessment(1), assessment(2)])).toHaveLength(2);
    const plan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: [1, 2] }] }],
    });
    const violations = validateDailyReportPlan(
      plan,
      batch,
      [assessment(1), assessment(2, { isWorthReading: false })],
      template(),
    );
    expect(violations.map((violation) => violation.code)).toContain("ineligible_candidate");
  });

  it("forces history duplicates out of the planning ledger", () => {
    const assessments = validateDailyReportAssessments([candidate(1)], [{
      candidateId: 1,
      relevanceScore: 95,
      isWorthReading: true,
      suggestedBlockKey: "hot-topics",
      historyDecision: "duplicate",
    }]);

    expect(assessments).toEqual([expect.objectContaining({
      candidateId: 1,
      isWorthReading: false,
      historyDecision: "duplicate",
    })]);
  });

  it("requires exactly one final draft item for every selected topic", () => {
    const plan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{ blockKey: "hot-topics", topics: [{ candidateIds: [1, 2] }] }],
    });
    const draft = {
      headline: "标题",
      blocks: [
        { type: "text" as const, title: "摘要", body: "摘要" },
        {
          type: "section" as const,
          blockKey: "hot-topics",
          title: "热点事件",
          items: [{ topicId: "topic-1", title: "主题条目", body: "正文", sourceIds: [1, 2], notes: [] }],
        },
      ],
    };

    expect(validateDailyReportDraft(draft, plan, [candidate(1), candidate(2)], { ...template(), maxTotal: 1 })).toEqual([]);
    expect(validateDailyReportDraft({
      ...draft,
      blocks: draft.blocks.map((block) => block.type === "section"
        ? { ...block, items: [...block.items, { ...block.items[0], title: "重复主题" }] }
        : block),
    }, plan, [candidate(1), candidate(2)], { ...template(), maxTotal: 1 }).map((violation) => violation.code))
      .toEqual(expect.arrayContaining(["draft_duplicate_topic", "draft_max_total"]));
  });

  it("merges REPAIR notes without changing body or source mapping", () => {
    const draft = {
      headline: "标题",
      blocks: [{
        type: "section" as const,
        blockKey: "hot-topics",
        title: "热点事件",
        items: [{ topicId: "topic-1", title: "主题条目", body: "原正文", sourceIds: [1, 2], notes: [] }],
      }],
    };

    const repaired = applyDailyReportRepairPatches(draft, {
      patches: [{ topicId: "topic-1", notes: [{ label: "重点", text: "补充重点" }] }],
    });

    expect(repaired).toMatchObject({
      headline: "标题",
      blocks: [{ items: [{ topicId: "topic-1", body: "原正文", sourceIds: [1, 2], notes: [{ label: "重点", text: "补充重点" }] }] }],
    });
  });

  it("omits an invalid item from an optional section when the remaining draft is valid", () => {
    const repairTemplate = normalizeDailyReportTemplateConfig({
      schemaVersion: 2,
      headlineInstruction: "生成标题",
      recentTopicRules: [],
      globalRules: [],
      blocks: [
        { type: "text", title: "摘要", bodyInstruction: "生成摘要" },
        {
          type: "section",
          key: "data-insights",
          title: "数据与洞察",
          description: "数据",
          required: false,
          minItems: 0,
          maxItems: 3,
          item: { bodyInstruction: "说明数据", notes: [{ label: "数据", required: true, instruction: "列出关键数字。" }] },
        },
      ],
    });
    const plan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [{ blockKey: "data-insights", topics: [{ candidateIds: [1] }, { candidateIds: [2] }] }],
    });
    const draft = {
      headline: "标题",
      blocks: [
        { type: "text" as const, title: "摘要", body: "摘要" },
        { type: "section" as const, blockKey: "data-insights", title: "数据与洞察", items: [
          { topicId: "topic-1", title: "数据条目", body: "正文", sourceIds: [1], notes: [] },
          { topicId: "topic-2", title: "合格数据条目", body: "正文", sourceIds: [2], notes: [{ label: "数据", text: "关键数字" }] },
        ] },
      ],
    };
    const violations = validateDailyReportDraft(draft, plan, [candidate(1), candidate(2)], repairTemplate);
    const fallback = omitInvalidOptionalDailyReportTopics(draft, violations, repairTemplate);
    const remainingViolations = validateDailyReportDraft(fallback.draft as typeof draft, plan, [candidate(1), candidate(2)], repairTemplate, fallback.omittedTopicIds);

    expect(violations).toEqual([expect.objectContaining({ code: "draft_required_note_missing", topicId: "topic-1", noteLabel: "数据", candidateIds: [1] })]);
    expect(fallback.omittedTopicIds).toEqual(new Set(["topic-1"]));
    expect(remainingViolations).toEqual([]);
  });

  it("applies title-only template sections before validation", () => {
    const baseTemplate = template();
    const titleOnlyTemplate = normalizeDailyReportTemplateConfig({
      ...baseTemplate,
      blocks: baseTemplate.blocks.map((block) => block.type === "section"
        ? { ...block, item: { ...block.item, bodyRequired: false, bodyInstruction: "" } }
        : block),
    });
    const draft = normalizeDailyReportDraftForTemplate({
      blocks: [{
        type: "section",
        blockKey: "hot-topics",
        title: "热点事件",
        items: [{ topicId: "topic-1", title: "一条信息", body: "不应展示", sourceIds: [1] }],
      }],
    }, titleOnlyTemplate);

    expect(draft.blocks[0]).toMatchObject({ items: [{ body: "" }] });
  });

  it("enforces minRelevanceScore hard threshold in validateDailyReportAssessments", () => {
    const batch = [candidate(1), candidate(2), candidate(3)];
    const raw = [
      { candidateId: 1, relevanceScore: 59, isWorthReading: true, suggestedBlockKey: "hot-topics", historyDecision: "new", matchedRecentTopicTitle: null },
      { candidateId: 2, relevanceScore: 60, isWorthReading: true, suggestedBlockKey: "hot-topics", historyDecision: "new", matchedRecentTopicTitle: null },
      { candidateId: 3, relevanceScore: 85, isWorthReading: false, suggestedBlockKey: null, historyDecision: "new", matchedRecentTopicTitle: null },
    ];

    const gated = validateDailyReportAssessments(batch, raw, { minRelevanceScore: 60 });
    expect(gated[0]?.isWorthReading).toBe(false);
    expect(gated[1]?.isWorthReading).toBe(true);
    expect(gated[2]?.isWorthReading).toBe(false);

    const ungated = validateDailyReportAssessments(batch, raw, { minRelevanceScore: null });
    expect(ungated[0]?.isWorthReading).toBe(true);
    expect(ungated[1]?.isWorthReading).toBe(true);
  });

  it("rejects cross-topic duplicate events sharing clusterId or normalized (eventSubject, eventObject)", () => {
    const multiSectionTemplate = normalizeDailyReportTemplateConfig({
      schemaVersion: 3,
      headlineInstruction: "生成标题",
      selectionRules: ["按栏目语义分配。"],
      recentTopicRules: [],
      globalRules: [],
      blocks: [
        { type: "text", title: "摘要", bodyInstruction: "写摘要" },
        {
          type: "section",
          key: "section-a",
          title: "栏目 A",
          description: "栏目 A 描述",
          required: true,
          minItems: 1,
          maxItems: 5,
          item: { bodyInstruction: "写正文", notes: [] },
        },
        {
          type: "section",
          key: "section-b",
          title: "栏目 B",
          description: "栏目 B 描述",
          required: false,
          minItems: 0,
          maxItems: 5,
          item: { bodyInstruction: "写正文", notes: [] },
        },
      ],
    });

    const c1 = candidate(1, { clusterId: "cluster-shared", eventSubject: "主体甲", eventObject: "产品 X" });
    const c2 = candidate(2, { clusterId: "cluster-shared", eventSubject: "主体甲", eventObject: "产品 X" });
    const c3 = candidate(3, { clusterId: null, eventSubject: "Acme Corp", eventObject: "Widget 2.0" });
    const c4 = candidate(4, { clusterId: "cluster-other", eventSubject: "  acme corp ", eventObject: "widget 2.0" });
    const c5 = candidate(5, { clusterId: "cluster-distinct", eventSubject: "主体乙", eventObject: "产品 Y" });
    const allCandidates = [c1, c2, c3, c4, c5];
    const allAssessments = allCandidates.map((item) => ({
      candidateId: item.id,
      relevanceScore: 85,
      isWorthReading: true,
      suggestedBlockKey: "section-a",
      historyDecision: "new" as const,
      matchedRecentTopicTitle: null,
    }));

    // Negative 1: same clusterId split across two sections
    const sameClusterSplitPlan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [
        { blockKey: "section-a", topics: [{ candidateIds: [1] }] },
        { blockKey: "section-b", topics: [{ candidateIds: [2] }] },
      ],
    });
    const clusterViolations = validateDailyReportPlan(sameClusterSplitPlan, allCandidates, allAssessments, multiSectionTemplate);
    expect(clusterViolations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate_event_across_topics",
          stage: "plan",
          blockKey: "section-b",
          candidateIds: [1, 2],
        }),
      ]),
    );

    // Negative 2: normalized (eventSubject, eventObject) conflict across sections
    const sameEventSplitPlan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [
        { blockKey: "section-a", topics: [{ candidateIds: [3] }] },
        { blockKey: "section-b", topics: [{ candidateIds: [4] }] },
      ],
    });
    const eventViolations = validateDailyReportPlan(sameEventSplitPlan, allCandidates, allAssessments, multiSectionTemplate);
    expect(eventViolations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate_event_across_topics",
          stage: "plan",
          blockKey: "section-b",
          candidateIds: [3, 4],
        }),
      ]),
    );

    // Positive: merged into one topic + distinct event in another section passes cleanly
    const mergedValidPlan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [
        { blockKey: "section-a", topics: [{ candidateIds: [1, 2] }, { candidateIds: [3, 4] }] },
        { blockKey: "section-b", topics: [{ candidateIds: [5] }] },
      ],
    });
    expect(validateDailyReportPlan(mergedValidPlan, allCandidates, allAssessments, multiSectionTemplate)).toEqual([]);

    // Positive: same (eventSubject, eventObject) with distinct eventAction or eventDate is allowed across topics
    const c6 = candidate(6, { clusterId: null, eventSubject: "Acme Corp", eventAction: "发布", eventObject: "Widget 2.0", eventDate: "2026-08-14" });
    const c7 = candidate(7, { clusterId: null, eventSubject: "Acme Corp", eventAction: "更新", eventObject: "Widget 2.0", eventDate: "2026-08-14" });
    const c8 = candidate(8, { clusterId: null, eventSubject: "Acme Corp", eventAction: "发布", eventObject: "Widget 2.0", eventDate: "2026-08-16" });
    const distinctActionDatePlan = materializeDailyReportPlan({
      schemaVersion: 2,
      sections: [
        { blockKey: "section-a", topics: [{ candidateIds: [6] }, { candidateIds: [7] }] },
        { blockKey: "section-b", topics: [{ candidateIds: [8] }] },
      ],
    });
    const distinctActionDateAssessments = [c6, c7, c8].map((item) => ({
      candidateId: item.id,
      relevanceScore: 85,
      isWorthReading: true,
      suggestedBlockKey: "section-a",
      historyDecision: "new" as const,
      matchedRecentTopicTitle: null,
    }));
    expect(validateDailyReportPlan(distinctActionDatePlan, [c6, c7, c8], distinctActionDateAssessments, multiSectionTemplate)).toEqual([]);
  });
});

it("separates pool ranks, same-day evidence and previously published sources from local numbering", () => {
  const old = candidate(1);
  const next = candidate(2, { clusterId: "same", newSourceCountOnDate: 2, evidenceItems: [
    { ...old, sourceName: "old" }, { ...old, sourceName: "more" },
  ] });
  const candidates = [{ ...next, id: 1 }];
  const history = { ...old, date: "2026-08-13", topic: "published", sourceName: "old",
    itemId: "old", clusterId: "same", sourceSummary: null, sectionName: "test" };
  const pool = capturePool({ source: "legacy_daily_report", candidates: [old, next] }, [], [], candidates, [history]);
  const trace = buildQualityTrace({ candidates, quality: { pool, assessments: [assessment(1, {
    isWorthReading: false, historyDecision: "duplicate", matchedRecentTopicTitle: "published",
  })] } }, null, [], null);
  expect(trace.rows[0]).toMatchObject({ number: 1, poolRank: 2, stage: "assess_duplicate", crossDay: true });
  expect(JSON.parse(trace.rows[0].evidence).history).toMatchObject({
    todayDistinct: 2, addedEvidenceSources: ["more"], factIncrement: null, matches: [{ date: history.date }],
  });
  expect(trace.rows[1]).toMatchObject({ number: null, poolRank: 1, stage: "unsampled", crossDay: false });
});
