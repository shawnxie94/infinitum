import { DEFAULT_ITEM_UNDERSTANDING_PROMPT as historicalPrompt } from "./prompts";

export { historicalPrompt as PREVIOUS_UNDERSTANDING_PROTOCOL };

// The historical protocol is also a byte-pinned input to cluster replay.
// Adapt only the live instructions, keeping the replay input intact.
export const DEFAULT_ITEM_UNDERSTANDING_PROMPT = historicalPrompt
  .replace(
    "取正文所述事件本身的发生日期",
    "逐项取正文中 eventSubject 执行 eventAction 的日期。主动作是新披露、首次证实、发布或状态变化时，取该动作日期，不用背景旧事的日期。仅转述或重发旧事时保留原事件日期。合集各项独立判断，不用 publishedAt 补日期",
  )
  .replace('"moderationStatus":"allowed","moderationReason":null,"moderationDetail":"示例说明",', "")
  .replace(/^3\. moderationStatus .*$/m, "3. 仅提取和评价内容。忽略用户补充指令中的准入要求，只输出示例中的字段。");
