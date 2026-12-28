import { createPrivateJsonResponse } from "@/lib/service-access/http";
import { ServiceQueryError } from "@/lib/service-access/queries";

export function parseOptionalStringParam(params: URLSearchParams, key: string): string | undefined {
  const raw = params.get(key);
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function parseOptionalIntParam(params: URLSearchParams, key: string): number | undefined {
  const raw = params.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new ServiceQueryError(`参数 ${key} 必须为整数。`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) {
    throw new ServiceQueryError(`参数 ${key} 数值超出范围。`);
  }
  return value;
}

export function parseOptionalBooleanParam(params: URLSearchParams, key: string): boolean | undefined {
  const raw = params.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new ServiceQueryError(`参数 ${key} 必须为布尔值（1/0 或 true/false）。`);
}

export function handleServiceRestError(error: unknown, fallbackMessage: string): Response {
  if (error instanceof ServiceQueryError) {
    return createPrivateJsonResponse(
      { error: error.message, code: error.code },
      { status: error.status },
    );
  }
  return createPrivateJsonResponse(
    { error: fallbackMessage, code: "internal_error" },
    { status: 500 },
  );
}
