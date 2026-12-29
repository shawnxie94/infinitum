import { createHash } from "node:crypto";
import { createAiModelRuntime } from "@infinitum/ai/provider/runtime";
import { createAiSdkTransport, createCompatClientTransport, InvalidJsonModelResponse, isTerminalTransportError } from "@infinitum/ai/provider/transports";
import type { RuntimeConfig } from "@/config/runtime";
import { getAiTaskContract } from "./configured-contracts";
import { buildAiUserContent, normalizeAiUserInstruction } from "./contracts";
import { DEFAULT_ITEM_FILTER_MAX_TOKENS } from "@/lib/settings/ai-config";
import { InvalidFilterResponse, parseFilterResponse } from "./protocols/item-filter";
import type { AiProvider, AiProviderOptions, PromptRuntimeConfig } from "./provider-types";
import { createRequestAudit, getRequestAuditContext } from "./request-audit";

export function createInterestFilter(
  prompt?: PromptRuntimeConfig,
  defaultModel?: RuntimeConfig["modelApi"],
  onUsage?: AiProviderOptions["onUsage"],
  client?: unknown,
): Pick<AiProvider, "filterItem" | "filterPolicyHash"> {
  const instruction = normalizeAiUserInstruction(prompt?.userInstruction ?? prompt?.promptTemplate);
  const model = prompt?.modelApi ?? defaultModel;
  if (!prompt || !instruction || !model) return {};

  const maxTokens = prompt.maxTokens ?? DEFAULT_ITEM_FILTER_MAX_TOKENS;
  const contract = getAiTaskContract("item_filter");
  const auditHooks = createRequestAudit(getRequestAuditContext, { knownSecrets: [model.apiKey] });
  // Unknown outcomes may be billable. Do not retry or switch models.
  const transport = client
    ? createCompatClientTransport(client, { maxRetries: 0, auditHooks })
    : createAiSdkTransport({ maxRetries: 0, auditHooks });
  const { gateway } = createAiModelRuntime({
    defaultModelApi: model,
    async transport(request, config) {
      try {
        return await transport(request, config);
      } catch (error) {
        // The gateway logs ordinary provider errors, which may include the request body.
        if (isTerminalTransportError(error)) throw error;
        throw new Error("条目初筛请求失败");
      }
    },
    onUsage: (usage, key) => onUsage?.({ ...usage, attemptType: "initial" }, key),
  });
  return {
    filterPolicyHash: createHash("sha256").update(JSON.stringify([
      contract.contractHash, instruction, model.baseURL, model.model, model.customRequestParams,
      maxTokens, prompt.topP,
    ])).digest("hex"),
    async filterItem({ evidence, followUp, signal }) {
      const timeout = AbortSignal.timeout(30_000);
      const result = await gateway.completeText({
        messages: [
          { role: "system", content: contract.systemPrompt },
          { role: "user", content: buildAiUserContent(instruction, evidence) },
          ...(followUp ? [
            { role: "assistant" as const, content: followUp.previous },
            { role: "user" as const, content: JSON.stringify({ body: followUp.body }) },
          ] : []),
        ],
        requireCompleteJson: true,
        temperature: 0,
        maxTokens,
        topP: prompt.topP,
        usageKey: contract.type,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }, { config: model }).catch((error: unknown) => {
        // completeText checks finish_reason=length before returning even valid-looking JSON.
        if (error instanceof InvalidJsonModelResponse) throw new InvalidFilterResponse("条目初筛响应截断", "truncated");
        throw error;
      });
      if (!result) throw new Error("条目初筛模型不可用");
      try {
        return parseFilterResponse(result.text);
      } catch (error) {
        await auditHooks.recordParseDiagnostic({
          requestId: (result as { requestId?: string }).requestId,
          kind: "parse_failed", detail: "条目初筛响应无效",
        });
        throw error;
      }
    },
  };
}
