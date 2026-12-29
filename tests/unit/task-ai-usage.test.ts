import { describe, expect, it } from "vitest";
import type { AiProvider } from "@/lib/ai/provider-types";
import { createTaskAiUsageTracker } from "@/lib/tasks/ai-usage";

describe("条目理解调用计数", () => {
  it.each([
    { events: [false], expected: 0 },
    { events: [false, true], expected: 1 },
    { events: [false, true, true], expected: 1 },
    { events: [], expected: 1 },
  ])("异常退出仍按实际派发状态计入业务调用 $events", async ({ events, expected }) => {
    const usage = createTaskAiUsageTracker();
    const stub: Pick<AiProvider, "understandItem"> = {
      async understandItem(_input, metadata) {
        for (const event of events) metadata.onBillableCall?.(event);
        throw new Error("interrupted");
      },
    };
    const provider = usage.wrapProvider(stub as AiProvider);
    await expect(provider.understandItem("text", { title: "title", translateTitle: false })).rejects.toThrow("interrupted");
    expect(usage.snapshot()).toMatchObject({ actual: expected, estimated: expected, attempts: {} });
  });
});
