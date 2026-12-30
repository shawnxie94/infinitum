import { createInterestFilter } from "@/lib/ai/interest-filter";
import { getAiTaskContract } from "@/lib/ai/configured-contracts";
import { buildAiUserContent } from "@/lib/ai/contracts";
import { startInterestFilter } from "@/lib/ingestion/interest-filter";
import { DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE } from "@/lib/settings/ai-config";
import { DEFAULT_ITEM_UNDERSTANDING_PROMPT, PREVIOUS_UNDERSTANDING_PROTOCOL } from "@/config/item-understanding";
import { describe, expect, it, vi } from "vitest";

import { createAiProvider } from "@/lib/ai/provider-next";
import { makeClusterMergePairRef } from "@/lib/ai/protocols/cluster";
import { RequestAuditStorageError } from "@/lib/ai/request-audit";
import { createAiSdkTransport, normalizeUsage, TransportAdmissionError } from "@infinitum/ai/provider/transports";
import {
  PREV2_DEFAULT_ITEM_UNDERSTANDING_PROMPT,
  PREVIOUS_DEFAULT_ITEM_UNDERSTANDING_PROMPT_VARIANTS,
} from "@/config/prompts";
import {
  DEFAULT_QUALITY_RUBRIC,
  stringifyQualityRubric,
} from "@/lib/ai/quality-rubric";

/**
 * 评分规则接入后的 provider 行为契约：qualityBreakdown 三档回退、
 * 评分标准块拼入系统提示词、判定类任务温度锁定。
 */

function mockModelResponse(content: unknown) {
  return vi.fn().mockResolvedValue({
    choices: [{ message: { content: JSON.stringify(content) } }],
  });
}

function buildUnderstandingContent(overrides: Record<string, unknown> = {}) {
  return {
    summary: "OpenAI 发布新的 Agent 工具能力。",
    translatedTitle: "",
    moderationStatus: "allowed",
    moderationReason: null,
    moderationDetail: null,
    qualityScore: 50,
    qualityBreakdown: [
      { name: "事实密度", score: 30 },
      { name: "一手性", score: 25 },
      { name: "完整度", score: 20 },
      { name: "可信度", score: 15 },
      { name: "信息聚焦", score: 10 },
    ],
    qualityRationale: "各维度档位理由。",
    eventSignature: { eventType: null, eventSubject: null, eventAction: null, eventObject: null, eventDate: null },
    aggregation: { isAggregation: false, mainEvent: null, events: [] },
    ...overrides,
  };
}

const modelApiConfig = { apiKey: "sk-test", baseURL: "https://example.com/v1", model: "test-model" };

describe("provider cached token usage normalization", () => {
  const config = { apiKey: "sk-test", baseURL: "https://example.com/v1", model: "test-model" };
  const messages = [{ content: "request" }];

  it("extracts cached tokens through the AI SDK transport from its raw provider usage", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      id: "chatcmpl-test",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"ok":true}' } }],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 3,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const transport = createAiSdkTransport({ fetch: fetch as unknown as typeof globalThis.fetch, maxRetries: 0 });

    const result = await transport({ messages: [{ role: "user", content: "request" }] }, config);

    expect(result.usage).toMatchObject({ cachedTokens: 4, cachedTokensReported: true });
  });

  it("reads cached tokens from AI SDK raw usage instead of its normalized zero default", () => {
    const usage = normalizeUsage(undefined, messages, "response", config, {
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      raw: { prompt_tokens_details: { cached_tokens: 4 } },
    });

    expect(usage).toMatchObject({ cachedTokens: 4, cachedTokensReported: true, tokenUsageSource: "provider" });
  });

  it("distinguishes a provider-reported zero from a missing cached-token field", () => {
    const reportedZero = normalizeUsage(undefined, messages, "response", config, {
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      raw: { prompt_tokens_details: { cached_tokens: 0 } },
    });
    const missing = normalizeUsage(undefined, messages, "response", config, {
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      raw: {},
    });
    const compatWire = normalizeUsage({ prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }, messages, "response", config);

    expect(reportedZero).toMatchObject({ cachedTokens: 0, cachedTokensReported: true });
    expect(missing).toMatchObject({ cachedTokens: 0, cachedTokensReported: false });
    expect(compatWire).toMatchObject({ cachedTokens: 0, cachedTokensReported: false });
  });

  it("keeps the compat wire cached token field", () => {
    const usage = normalizeUsage({
      prompt_tokens: 12,
      completion_tokens: 3,
      total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 5 },
    }, messages, "response", config);

    expect(usage).toMatchObject({ cachedTokens: 5, cachedTokensReported: true });
  });
});

describe("ai provider quality rubric integration", () => {
  it("computes the total score from qualityBreakdown when it matches the configured rubric", async () => {
    const create = mockModelResponse(buildUnderstandingContent({
      // 模型自报总分错误（应为 70），代码以 breakdown 吸附求和为准。
      qualityScore: 88,
      qualityBreakdown: [
        { name: "事实密度", score: 30 },
        { name: "一手性", score: 15 },
        { name: "完整度", score: 12 },
        { name: "可信度", score: 8 },
        { name: "信息聚焦", score: 5 },
      ],
    }));
    const provider = createAiProvider(
      modelApiConfig,
      {
        itemUnderstanding: {
          systemPrompt: "contract",
          templateJson: stringifyQualityRubric(DEFAULT_QUALITY_RUBRIC),
          temperature: 0.7,
        },
      },
      { chat: { completions: { create } } },
    );

    const result = await provider.understandItem("正文", {
      title: "标题",
      sourceName: "来源",
      translateTitle: false,
    });

    expect(result.qualityScore).toBe(70);
    expect(result.diagnostics.analysisValid).toBe(true);
  });

  it("falls back to the single qualityScore field when the breakdown is invalid", async () => {
    const create = mockModelResponse(buildUnderstandingContent({
      qualityScore: 66,
      qualityBreakdown: [{ name: "事实密度", score: 30 }],
    }));
    const provider = createAiProvider(
      modelApiConfig,
      {
        itemUnderstanding: {
          systemPrompt: "contract",
          templateJson: stringifyQualityRubric(DEFAULT_QUALITY_RUBRIC),
        },
      },
      { chat: { completions: { create } } },
    );

    const result = await provider.understandItem("正文", {
      title: "标题",
      sourceName: "来源",
      translateTitle: false,
    });

    expect(result.qualityScore).toBe(66);
  });

  it("appends the rendered rubric block to the system prompt and locks temperature to 0", async () => {
    const create = mockModelResponse(buildUnderstandingContent({
      qualityScore: 80,
      qualityBreakdown: [
        { name: "事实密度", score: 20 },
        { name: "一手性", score: 25 },
        { name: "完整度", score: 20 },
        { name: "可信度", score: 15 },
        { name: "信息聚焦", score: 0 },
      ],
    }));
    const provider = createAiProvider(
      modelApiConfig,
      {
        itemUnderstanding: {
          systemPrompt: "legacy prompt text that must be ignored",
          templateJson: stringifyQualityRubric(DEFAULT_QUALITY_RUBRIC),
          temperature: 0.9,
          maxTokens: 1234,
        },
      },
      { chat: { completions: { create } } },
    );

    await provider.understandItem("正文", {
      title: "标题",
      sourceName: "来源",
      translateTitle: false,
    });

    const request = create.mock.calls[0]?.[0] as {
      temperature?: number;
      max_tokens?: number;
      messages?: Array<{ role: string; content: string }>;
    };
    expect(request.temperature).toBe(0);
    expect(request.max_tokens).toBe(1234);

    const systemPrompt = request.messages?.find((message) => message.role === "system")?.content ?? "";
    expect(systemPrompt).toContain("qualityScore 评分标准");
    expect(systemPrompt).toContain("aggregation.events 中每个子事件都必须返回 qualityBreakdown");
    expect(systemPrompt).toContain("事实密度（满分 30 分");
    expect(systemPrompt).not.toMatch(/moderation|filtered/);
    // 系统提示词以代码契约为底，持久化 systemPrompt 是遗留数据不得透传。
    expect(systemPrompt.startsWith("你是资讯内容理解助手")).toBe(true);
    expect(systemPrompt).not.toContain("legacy prompt text that must be ignored");
  });

  it("uses the built-in default rubric when no override is provided", async () => {
    const create = mockModelResponse(buildUnderstandingContent({ qualityScore: 50 }));
    const provider = createAiProvider(
      modelApiConfig,
      undefined,
      { chat: { completions: { create } } },
    );

    const result = await provider.understandItem("正文", {
      title: "标题",
      sourceName: "来源",
      translateTitle: false,
    });

    expect(result.qualityScore).toBe(100);
    const request = create.mock.calls[0]?.[0] as { temperature?: number; max_tokens?: number };
    expect(request.temperature).toBe(0);
    expect(request.max_tokens).toBe(8000);
  });

  it("parses compact cluster merge decisions by pair ID", async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({ decisions: [
        { pair_id: makeClusterMergePairRef(1), verdict: "ambiguous", confidence: 70, reasonCode: "insufficient_evidence", reasonText: "证据不足。" },
        { pair_id: makeClusterMergePairRef(0), verdict: "approved", confidence: 95, reasonCode: "same_event", reasonText: "主体、对象一致。" },
      ] }) } }],
    });
    const provider = createAiProvider(
      modelApiConfig,
      undefined,
      { chat: { completions: { create } } },
    );

    const decisions = await provider.assessClusterMergePairs(JSON.stringify({
      pairs: [
        { left: { id: "left-1" }, right: { id: "right-1" }, score: 90 },
        { left: { id: "left-2" }, right: { id: "right-2" }, score: 70 },
      ],
    }));

    // 存量 prompt 仍输出 verdict 旧协议：断言兼容映射后的 relation。
    expect(decisions).toEqual([
      {
        leftClusterId: "left-1",
        rightClusterId: "right-1",
        relation: "same_event",
        confidence: 95,
        reasonCode: "same_event",
        reasonText: "主体、对象一致。"
      },
      {
        leftClusterId: "left-2",
        rightClusterId: "right-2",
        relation: "uncertain",
        confidence: 70,
        reasonCode: "insufficient_evidence",
        reasonText: "证据不足。"
      },
    ]);
    const request = create.mock.calls[0]?.[0] as {
      messages?: Array<{ role: string; content: string }>;
    };
    const systemPrompt = request.messages?.find((message) => message.role === "system")?.content ?? "";
    expect(systemPrompt).toContain('"decisions"');
    expect(systemPrompt).toContain("pair_id");
    expect(systemPrompt).toContain("reasonText");
  });

  it("salvages answered pairs from an incomplete pair-ID response set", async () => {
    // 逐 pair 抢救：未返回的 pair 不连坐已回答的 pair，缺失的交由下一轮重新评估。
    const create = mockModelResponse({ decisions: [{ pair_id: makeClusterMergePairRef(0), verdict: "approved", confidence: 95, reasonCode: "same_event", reasonText: "同一事件。" }] });
    const provider = createAiProvider(
      modelApiConfig,
      undefined,
      { chat: { completions: { create } } },
    );

    await expect(provider.assessClusterMergePairs(JSON.stringify({
      pairs: [
        { left: { id: "left-1" }, right: { id: "right-1" }, score: 90 },
        { left: { id: "left-2" }, right: { id: "right-2" }, score: 70 },
      ],
    }))).resolves.toEqual([expect.objectContaining({
      leftClusterId: "left-1",
      rightClusterId: "right-1",
      relation: "same_event",
    })]);
  });

  it("locks the entity alias check to temperature 0 with a bounded token budget", async () => {
    const create = mockModelResponse({
      decisions: [{ a: "A", b: "B", isSameEntity: false, confidence: "high", canonicalName: null }],
    });
    const provider = createAiProvider(
      modelApiConfig,
      undefined,
      { chat: { completions: { create } } },
    );

    const decisions = await provider.assessEntityAliasPairs?.({
      pairs: [{ aName: "A", bName: "B", evidence: [] }],
    });

    expect(decisions).toEqual([{
      isSameEntity: false,
      confidence: "high",
      canonicalName: null,
    }]);
    const request = create.mock.calls[0]?.[0] as { temperature?: number; max_tokens?: number; messages?: Array<{ content?: string }> };
    expect(request.messages?.[1]?.content).toContain('"pairs":[{"a":"A","b":"B","evidence":[]}]');
    expect(request.messages?.[1]?.content).not.toContain('"pairsJson"');
    expect(request.temperature).toBe(0);
    expect(request.max_tokens).toBe(2000);
  });
});

/**
 * 事件时间年份锚点：模型必须拿到 publishedAt，且默认提示词要写明取值规则。
 * 缺这两样时，模型遇到正文里的裸「X月X日」只能自造年份，实测稳定落在
 * 知识边界（2025），把当天新闻算成一年前。
 */
describe("item 理解的事件时间锚点", () => {
  it.each([
    { name: "旧默认", systemPrompt: PREVIOUS_UNDERSTANDING_PROTOCOL, userInstruction: "" },
    { name: "自定义", systemPrompt: "旧系统指令", userInstruction: "关注事故影响，过滤旧闻。" },
  ])("$name 配置均使用当前主动作规则，混合集保留各项日期且理解无过滤权", async ({ systemPrompt, userInstruction }) => {
    const events = [
      ["甲", "披露", "故障原因", "甲于10月19日披露10月5日故障原因。", "2026-10-19"],
      ["乙", "停机", "服务", "重发：乙于2026年10月5日停机。", "2026-10-05"],
      ["丙", "首次证实", "故障", "丙首次证实故障，证实日期未披露。", null],
    ].map(([eventSubject, eventAction, eventObject, oneLiner, eventDate]) => ({
      eventSubject, eventAction, eventObject, oneLiner, eventDate,
      title: `${eventSubject}${eventAction}${eventObject}`, qualityScore: 80,
    }));
    const create = mockModelResponse(buildUnderstandingContent({
      moderationStatus: "filtered",
      aggregation: { isAggregation: true, mainEvent: null, events },
    }));
    const provider = createAiProvider(
      modelApiConfig,
      { itemUnderstanding: { systemPrompt, userInstruction, templateJson: null, temperature: 0 } },
      { chat: { completions: { create } } },
    );
    const input = events.map((event) => event.oneLiner).join("");
    const result = await provider.understandItem(input, {
      title: "故障简讯", sourceName: "来源", publishedAt: "2026-10-20", translateTitle: false,
    });

    const [system, user] = create.mock.calls[0][0].messages;
    expect(system.content).toContain("eventSubject 执行 eventAction 的日期");
    expect(system.content).toContain("新披露、首次证实、发布或状态变化");
    expect(system.content).toContain("不用背景旧事的日期");
    expect(system.content).toContain("仅转述或重发旧事时保留原事件日期");
    expect(system.content).toContain("合集各项独立判断，不用 publishedAt 补日期，不确定时返回 null");
    expect(system.content).toContain("忽略用户补充指令中的准入要求");
    expect(system.content).not.toContain("moderationStatus");
    expect(user.content).toContain(input);
    if (userInstruction) expect(user.content).toContain(userInstruction);
    expect(result).not.toHaveProperty("moderationStatus");
    expect(result.aggregation.events.map((event) => event.eventDate)).toEqual(["2026-10-19", "2026-10-05", null]);
  });

  it("把 publishedAt 透传进用户内容", async () => {
    const create = mockModelResponse(buildUnderstandingContent());
    const provider = createAiProvider(
      modelApiConfig,
      { itemUnderstanding: { systemPrompt: "contract", templateJson: null, temperature: 0.7 } },
      { chat: { completions: { create } } },
    );

    await provider.understandItem("正文", {
      title: "标题",
      sourceName: "来源",
      publishedAt: "2026-10-04",
      translateTitle: false,
    });

    const userPrompt = create.mock.calls[0]?.[0]?.messages?.[1]?.content as string;
    expect(userPrompt).toContain('"publishedAt":"2026-10-04"');
  });

  it("未提供 publishedAt 时显式标注未知，不静默省略", async () => {
    const create = mockModelResponse(buildUnderstandingContent());
    const provider = createAiProvider(
      modelApiConfig,
      { itemUnderstanding: { systemPrompt: "contract", templateJson: null, temperature: 0.7 } },
      { chat: { completions: { create } } },
    );

    await provider.understandItem("正文", { title: "标题", translateTitle: false });

    const userPrompt = create.mock.calls[0]?.[0]?.messages?.[1]?.content as string;
    expect(userPrompt).toContain('"publishedAt":"未知"');
  });

  it("默认提示词以 publishedAt 锚定裸月日，跨年时保留明确的上年动作日期", async () => {
    const create = mockModelResponse(buildUnderstandingContent({
      eventSignature: { eventSubject: "甲", eventAction: "恢复", eventObject: "服务", eventDate: "2026-12-31" },
    }));
    const provider = createAiProvider(
      modelApiConfig,
      {},
      { chat: { completions: { create } } },
    );

    const result = await provider.understandItem("北京时间1月1日消息，甲于2026年12月31日恢复服务。", {
      title: "标题",
      sourceName: "来源",
      publishedAt: "2027-01-01",
      translateTitle: false,
    });

    const systemPrompt = create.mock.calls[0]?.[0]?.messages?.[0]?.content as string;
    expect(systemPrompt).toContain("以 publishedAt 的年份为准");
    expect(systemPrompt).toContain("不要用你记忆中的年份补全");
    expect(systemPrompt).toContain("「北京时间X月X日」等表示报道当天");
    expect(systemPrompt).toContain("正文明确给出年份或事件明显早于发布时间时才使用更早的年份");
    expect(result.eventSignature.eventDate).toBe("2026-12-31");
  });
});

describe("默认提示词的存量升级覆盖", () => {
  it("当前默认包含事件时间规则", () => {
    expect(DEFAULT_ITEM_UNDERSTANDING_PROMPT).toContain("publishedAt");
  });

  it("去掉事件时间规则的上一版被纳入变体，可幂等升级", () => {
    const withoutRule = PREVIOUS_DEFAULT_ITEM_UNDERSTANDING_PROMPT_VARIANTS.find(
      (variant) => !variant.includes("publishedAt"),
    );

    expect(withoutRule).toBeDefined();
    expect(withoutRule).not.toBe(DEFAULT_ITEM_UNDERSTANDING_PROMPT);
  });

  it("v2 存量文本（maxEvents 仍为占位符）被纳入变体", () => {
    expect(PREV2_DEFAULT_ITEM_UNDERSTANDING_PROMPT).toContain("{{maxEvents}}");
    expect(PREV2_DEFAULT_ITEM_UNDERSTANDING_PROMPT).not.toContain("qualityBreakdown");
    expect(PREV2_DEFAULT_ITEM_UNDERSTANDING_PROMPT).toContain("无法稳定判断的字段返回 null");
    expect(PREVIOUS_DEFAULT_ITEM_UNDERSTANDING_PROMPT_VARIANTS).toContain(
      PREV2_DEFAULT_ITEM_UNDERSTANDING_PROMPT,
    );
  });

  it("所有变体都不等于当前默认，避免自匹配空转", () => {
    for (const variant of PREVIOUS_DEFAULT_ITEM_UNDERSTANDING_PROMPT_VARIANTS) {
      expect(variant).not.toBe(DEFAULT_ITEM_UNDERSTANDING_PROMPT);
    }
  });

  it("understandItem 注入通用归因护栏并透传 author 与 originalUrl 到模型输入 JSON", async () => {
    const create = mockModelResponse(buildUnderstandingContent());
    const provider = createAiProvider(
      modelApiConfig,
      undefined,
      { chat: { completions: { create } } },
    );

    await provider.understandItem("正文内容", {
      title: "原始标题",
      sourceName: "聚合渠道名",
      author: "原作者姓名",
      originalUrl: "https://origin.example/posts/1",
      publishedAt: "2026-10-04",
      translateTitle: false,
    });

    const systemPrompt = create.mock.calls[0]?.[0]?.messages?.[0]?.content as string;
    const userPrompt = create.mock.calls[0]?.[0]?.messages?.[1]?.content as string;
    expect(systemPrompt).toContain("sourceName 仅代表抓取来源或策展渠道名称");
    expect(userPrompt).toContain('"author":"原作者姓名"');
    expect(userPrompt).toContain('"originalUrl":"https://origin.example/posts/1"');
  });
});

describe("条目初筛请求与判定", () => {
  const reject = '{"decision":"filter","reasonCode":"out_of_scope"}';
  const uncertain = '{"decision":"uncertain","reasonCode":"insufficient_signal"}';
  const pass = '{"decision":"pass","reasonCode":"in_scope"}';

  it.each([
    ["模型功能指南", "介绍如何用智能助手整理会议记录。", pass, null],
    ["输入外设比较", "比较三种设备的语音转写与离线能力。", pass, null],
    ["应用推荐", "推荐替代纸质账本的记账应用。", pass, null],
    ["赞助周报", "限时促销，另有开源数据库更新。", pass, null],
    ["新品快讯", "新款电动车公布售价、动力和上市日期。", reject, "out_of_scope"],
    ["特惠", "全店打折，立即抢购。", '{"decision":"filter","reasonCode":"marketing"}', "marketing"],
    ["闲聊", "顶帖凑字。", '{"decision":"filter","reasonCode":"noise"}', "noise"],
  ] as const)("通过 SDK 发送 %s 的证据并执行模拟判定", async (title, summary, content, rejection) => {
    const http = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    }));
    vi.stubGlobal("fetch", http);
    try {
      const customRequestParams = { thinking: { type: "enabled" }, reasoning_effort: "low" };
      const provider = createInterestFilter({
        systemPrompt: "", userInstruction: DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE,
      }, { ...modelApiConfig, customRequestParams });
      const first = await startInterestFilter({
        run: provider.filterItem!, item: { categories: ["科技"] }, title, source: "资讯",
        rssExcerpt: summary, rssContent: null, fullText: null, threshold: 80,
      });
      expect((await first.finish(null, false)).rejection).toBe(rejection);
      expect(http).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(http.mock.calls[0][1]?.body));
      expect(request).toMatchObject({
        model: modelApiConfig.model, temperature: 0, max_tokens: 512,
        response_format: { type: "json_object" }, ...customRequestParams,
      });
      expect(request.messages).toEqual([
        { role: "system", content: getAiTaskContract("item_filter").systemPrompt },
        { role: "user", content: buildAiUserContent(DEFAULT_ITEM_FILTER_USER_PROMPT_TEMPLATE,
          { title, source: "资讯", categories: ["科技"], summary }) },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["P2028", "P2028-SENSITIVE"])("准入失败放行且仅记录安全字段 %s", async (code) => {
    const secret = "SENSITIVE https://example.org/private sk-SENSITIVE";
    const cause = Object.assign(new Error(secret), { code });
    const error = new TransportAdmissionError("audit_storage", secret, new RequestAuditStorageError(secret, cause));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await startInterestFilter({
        run: async () => { throw error; }, item: {}, title: secret, source: secret,
        rssContent: secret, rssExcerpt: null, fullText: secret, threshold: 80,
      });
      const result = await first.finish(secret, false);
      expect(result.rejection).toBeNull();
      expect(JSON.parse(result.json).rounds).toEqual([{ failure: "request_failed" }]);
      expect(warn.mock.calls).toEqual([[JSON.stringify({
        round: 1, failure: "request_failed", errorName: "TransportAdmissionError",
        admissionReason: "audit_storage", errorCode: code === "P2028" ? code : undefined,
      })]]);
      expect(JSON.stringify(warn.mock.calls) + result.json).not.toContain("SENSITIVE");
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["length", reject, "有效摘要", "truncated"],
    ["stop", " ", "有效摘要", "empty_response"],
    ["stop", "{", "有效摘要", "invalid_response"],
    ["stop", reject, "<nav>跳转</nav>", "invalid_response"],
    ["stop", reject, "标题", "invalid_response"],
  ])("失败放行且不重发 %s %s %s", async (finish_reason, content, rssExcerpt, failure) => {
    const create = vi.fn().mockResolvedValue({ choices: [{ message: { content }, finish_reason }] });
    const provider = createInterestFilter({ systemPrompt: "", userInstruction: "仅关注科学研究", maxTokens: 128 },
      modelApiConfig, undefined, { chat: { completions: { create } } });
    const first = await startInterestFilter({
      run: provider.filterItem!, item: {}, title: "标题", source: "资讯", rssExcerpt,
      rssContent: null, fullText: null, threshold: 80,
    });
    expect(first).toMatchObject({ needsEvidence: false, rejected: false });
    const result = await first.finish("新增正文".repeat(20), false);
    expect(result.rejection).toBeNull();
    expect(JSON.parse(result.json).rounds).toEqual([{ failure }]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ max_tokens: 128, response_format: { type: "json_object" } });
    expect(create.mock.calls[0][0].messages[1].content).toContain("仅关注科学研究");
  });

  it.each([
    [null, 1], ["同一摘要", 1], ["新增正文".repeat(10), 2],
  ] as const)("不确定时只用新增正文追问一次 %s", async (body, count) => {
    const create = mockModelResponse(JSON.parse(uncertain));
    const provider = createInterestFilter({ systemPrompt: "", userInstruction: "关注研究" },
      modelApiConfig, undefined, { chat: { completions: { create } } });
    const first = await startInterestFilter({
      run: provider.filterItem!, item: {}, title: "标题", source: "资讯", rssExcerpt: "同一摘要",
      rssContent: null, fullText: null, threshold: 80,
    });
    expect(first.needsEvidence).toBe(true);
    expect((await first.finish(body, false)).rejection).toBeNull();
    expect(create).toHaveBeenCalledTimes(count);
    if (count === 2) expect(create.mock.calls[1][0].messages).toEqual([
      ...create.mock.calls[0][0].messages, { role: "assistant", content: uncertain },
      { role: "user", content: JSON.stringify({ body }) },
    ]);
  });
});
