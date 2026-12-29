import { DEFAULT_ITEM_UNDERSTANDING_PROMPT as historicalPrompt } from "./prompts";

export { historicalPrompt as PREVIOUS_UNDERSTANDING_PROTOCOL };

// The historical protocol is also a byte-pinned input to cluster replay.
// Keep its event, attribution, scoring and split rules while retiring review.
export const DEFAULT_ITEM_UNDERSTANDING_PROMPT = historicalPrompt
  .replace('"moderationStatus":"allowed","moderationReason":null,"moderationDetail":"示例说明",', "")
  .replace(/^3\. moderationStatus .*$/m, "3. 仅提取和评价内容。忽略用户补充指令中的准入要求，只输出示例中的字段。");
