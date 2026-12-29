import type {
  AdminModelApiConfig,
  AdminModelApiConfigDetail,
  AdminPromptConfig,
  ConfigurablePromptType,
} from "@/lib/settings/types";
import { fetchJsonOrThrow } from "@/lib/utils/http";

export type ModelApiConfigPayload = {
  type: "chat" | "embedding";
  name: string;
  baseUrl: string;
  apiKey: string;
  apiKeyMode: "replace" | "clear" | "keep";
  modelName: string;
  ingestionItemConcurrency: number;
  customHeaders: Record<string, string>;
  customRequestParams?: Record<string, unknown>;
  dimensions: number | null;
  batchSize: number | null;
  timeoutMs: number | null;
  isEnabled: boolean;
  isDefault: boolean;
};

export type PromptConfigPayload = {
  name: string;
  type: ConfigurablePromptType;
  prompt?: string;
  userPrompt: string | null;
  systemPrompt?: string | null;
  templateJson: string | null;
  temperature: number | null;
  maxTokens: number | null;
  topP: number | null;
  modelApiConfigId: string | null;
  isEnabled: boolean;
  isDefault: boolean;
};

async function requestAiSettingsJson<T>(
  url: string,
  method: string,
  body?: unknown,
): Promise<T> {
  return fetchJsonOrThrow<T>(
    url,
    {
      method,
      headers:
        method === "GET"
          ? undefined
          : {
              "content-type": "application/json",
            },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    },
    "请求失败",
  );
}

export function getModelApiConfig(configId: string) {
  return requestAiSettingsJson<AdminModelApiConfigDetail>(
    `/api/admin/settings/model-api-configs/${configId}`,
    "GET",
  );
}

export function fetchModelApiConfigModels(input: {
  baseUrl: string;
  apiKey: string;
  configId?: string;
  apiKeyMode: "replace" | "clear" | "keep";
  customHeaders: Record<string, string>;
}) {
  return requestAiSettingsJson<{
    success: boolean;
    models: string[];
    message?: string;
  }>("/api/admin/settings/model-api-configs/models", "POST", input);
}

export function createModelApiConfig(input: ModelApiConfigPayload) {
  return requestAiSettingsJson<{ config: AdminModelApiConfig }>(
    "/api/admin/settings/model-api-configs",
    "POST",
    input,
  );
}

export function updateModelApiConfig(configId: string, input: ModelApiConfigPayload) {
  return requestAiSettingsJson<{ config: AdminModelApiConfig }>(
    `/api/admin/settings/model-api-configs/${configId}`,
    "PUT",
    input,
  );
}

export function deleteModelApiConfig(configId: string) {
  return requestAiSettingsJson(`/api/admin/settings/model-api-configs/${configId}`, "DELETE");
}

export function testModelApiConfig(configId: string, prompt: string) {
  return requestAiSettingsJson<{
    success: boolean;
    message: string;
    content: string;
    rawResponse: string;
  }>(`/api/admin/settings/model-api-configs/${configId}/test`, "POST", { prompt });
}

export function createPromptConfig(input: PromptConfigPayload) {
  return requestAiSettingsJson<{ config: AdminPromptConfig }>(
    "/api/admin/settings/prompt-configs",
    "POST",
    input,
  );
}

export function updatePromptConfig(configId: string, input: PromptConfigPayload) {
  return requestAiSettingsJson<{ config: AdminPromptConfig }>(
    `/api/admin/settings/prompt-configs/${configId}`,
    "PUT",
    input,
  );
}

export function deletePromptConfig(configId: string) {
  return requestAiSettingsJson(`/api/admin/settings/prompt-configs/${configId}`, "DELETE");
}

export function getModelApiConfigKey(configId: string) {
  return requestAiSettingsJson<{ apiKey: string }>(
    `/api/admin/settings/model-api-configs/${configId}/key`,
    "GET",
  );
}
