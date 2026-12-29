import { getAiTaskContract as configuredContract } from "@/lib/ai/configured-contracts";
import { getDefaultPromptSampling, getDefaultPromptTemplate } from "@/lib/settings/ai-config";
import { describe, expect, it } from "vitest";

import {
  AI_TASK_CONTRACTS,
  buildAiUserContent,
  getAiTaskContract,
  normalizeAiUserInstruction,
} from "@/lib/ai/contracts";

describe("AI task contracts", () => {
  it("defines a fixed protocol for every configured AI task", () => {
    expect(Object.keys(AI_TASK_CONTRACTS)).toEqual([
      "item_understanding",
      "cluster_summary",
      "cluster_match",
      "cluster_merge",
      "daily_report",
      "daily_report_review",
      "entity_alias_check",
    ]);

    for (const contract of Object.values(AI_TASK_CONTRACTS)) {
      expect(contract.systemPrompt.length).toBeGreaterThan(0);
      expect(contract.contractVersion).toBe("v1");
      expect(contract.contractHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("keeps the configurable domain separate from the evidence required for rejection", () => {
    const scope = getDefaultPromptTemplate("item_filter");
    expect(scope).toContain("有具体用途的软件应用与数字外设");
    expect(scope).toContain("普通商品的上市、售价或性能参数本身不算相关");
    expect(getDefaultPromptSampling("item_filter")).toEqual({ temperature: 0, maxTokens: 512, topP: null });
    const { systemPrompt, defaultUserInstruction } = configuredContract("item_filter");
    expect(defaultUserInstruction).toBe("");
    expect(systemPrompt).toContain("任一项实质相关即保留");
    expect(systemPrompt).toContain("推荐或含赞助不等于纯营销");
    expect(systemPrompt).toContain("仅在证据充分时拒绝");
    expect(systemPrompt).not.toContain(scope);
  });

  it("removes legacy input placeholders from user instructions", () => {
    expect(normalizeAiUserInstruction("重点关注 {{title}}，正文 {{inputText}}。"))
      .toBe("重点关注 ，正文 。");
  });

  it("keeps user instructions and system-generated input separate", () => {
    const content = buildAiUserContent("优先关注安全影响。{{candidatesJson}}", {
      title: "测试标题",
      candidateIds: [1, 2],
    });

    expect(content).toContain("用户补充指令");
    expect(content).toContain("优先关注安全影响。");
    expect(content).toContain("系统生成的输入 JSON");
    expect(content).toContain('"candidateIds":[1,2]');
    expect(content).not.toContain("{{candidatesJson}}");
  });

  it("returns the fixed contract by task key", () => {
    expect(getAiTaskContract("daily_report_review").systemPrompt).toContain("输出合同");
  });
});
