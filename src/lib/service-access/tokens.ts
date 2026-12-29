import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Prisma, ServiceAccessToken } from "@prisma/client";

import { prisma } from "@/lib/db";
import {
  isServiceAccessScope,
  normalizeServiceAccessScopes,
  parseStoredServiceAccessScopes,
  type ServiceAccessScope,
} from "@/lib/service-access/scopes";

export const SERVICE_TOKEN_PREFIX = "inf_pat_";
const SERVICE_TOKEN_RANDOM_BYTES = 32; // 256 bits of CSPRNG entropy
const SERVICE_TOKEN_FORMAT_PATTERN = /^inf_pat_[A-Za-z0-9_-]{32,128}$/;
const LAST_USED_UPDATE_THROTTLE_MS = 60_000;
const MAX_EXPIRY_DAYS = 1825; // 5 years
const MAX_CALLER_LENGTH = 64;
const MAX_NAME_LENGTH = 80;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export type ServiceAccessTokenStatus = "active" | "revoked" | "expired";
export type ServiceAccessTokenSort = "created_desc" | "created_asc" | "expires_asc" | "last_used_desc";

export type ServiceAccessTokenDTO = {
  id: string;
  caller: string;
  name: string;
  tokenPrefix: string;
  scopes: ServiceAccessScope[];
  status: ServiceAccessTokenStatus;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type VerifiedServiceAccessPrincipal = {
  tokenId: string;
  caller: string;
  name: string;
  tokenPrefix: string;
  scopes: ServiceAccessScope[];
  expiresAt: string | null;
};

export type VerifyServiceTokenFailureReason =
  | "invalid_format"
  | "not_found"
  | "revoked"
  | "expired"
  | "insufficient_scope";

export type VerifyServiceTokenResult =
  | {
      ok: true;
      principal: VerifiedServiceAccessPrincipal;
    }
  | {
      ok: false;
      reason: VerifyServiceTokenFailureReason;
      status: 401 | 403;
      requiredScope?: ServiceAccessScope;
    };

export class ServiceTokenValidationError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ServiceTokenValidationError";
    this.status = status;
  }
}

export function hashServiceAccessToken(plaintextToken: string): string {
  return createHash("sha256").update(plaintextToken, "utf8").digest("hex");
}

export function buildMaskedTokenPrefix(plaintextToken: string): string {
  const secretPart = plaintextToken.startsWith(SERVICE_TOKEN_PREFIX)
    ? plaintextToken.slice(SERVICE_TOKEN_PREFIX.length)
    : plaintextToken;
  const head = secretPart.slice(0, 4);
  const tail = secretPart.slice(-4);
  return `${SERVICE_TOKEN_PREFIX}${head}...${tail}`;
}

export function generateServiceAccessTokenSecret(): {
  plaintextToken: string;
  tokenPrefix: string;
  tokenHash: string;
} {
  const randomPart = randomBytes(SERVICE_TOKEN_RANDOM_BYTES).toString("base64url");
  const plaintextToken = `${SERVICE_TOKEN_PREFIX}${randomPart}`;
  return {
    plaintextToken,
    tokenPrefix: buildMaskedTokenPrefix(plaintextToken),
    tokenHash: hashServiceAccessToken(plaintextToken),
  };
}

export function resolveTokenStatus(
  row: Pick<ServiceAccessToken, "revokedAt" | "expiresAt">,
  now = new Date(),
): ServiceAccessTokenStatus {
  if (row.revokedAt) {
    return "revoked";
  }
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return "expired";
  }
  return "active";
}

export function serializeServiceAccessToken(
  row: Omit<ServiceAccessToken, "tokenHash">,
  now = new Date(),
): ServiceAccessTokenDTO {
  return {
    id: row.id,
    caller: row.caller,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    scopes: parseStoredServiceAccessScopes(row.scopesJson),
    status: resolveTokenStatus(row, now),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function validateLabel(raw: unknown, fieldLabel: string, maxLength: number): string {
  if (typeof raw !== "string") {
    throw new ServiceTokenValidationError(`${fieldLabel}不能为空。`);
  }
  const value = raw.trim();
  if (!value) {
    throw new ServiceTokenValidationError(`${fieldLabel}不能为空。`);
  }
  if (value.length > maxLength) {
    throw new ServiceTokenValidationError(`${fieldLabel}不能超过 ${maxLength} 个字符。`);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new ServiceTokenValidationError(`${fieldLabel}包含非法控制字符。`);
  }
  return value;
}

function resolveExpiresAtInput(
  input: { expiresInDays?: unknown; expiresAt?: unknown },
  now: Date,
): Date | null {
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
    if (typeof input.expiresAt !== "string") {
      throw new ServiceTokenValidationError("有效期时间格式不合法。");
    }
    const trimmed = input.expiresAt.trim();
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? new Date(`${trimmed}T23:59:59.999+08:00`)
      : new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new ServiceTokenValidationError("有效期时间格式不合法。");
    }
    if (parsed.getTime() <= now.getTime()) {
      throw new ServiceTokenValidationError("有效期必须晚于当前时间。");
    }
    const maxTime = now.getTime() + MAX_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
    if (parsed.getTime() > maxTime) {
      throw new ServiceTokenValidationError(`有效期不能超过 ${MAX_EXPIRY_DAYS} 天。`);
    }
    return parsed;
  }

  if (input.expiresInDays === null || input.expiresInDays === "never") {
    return null;
  }

  if (input.expiresInDays === undefined || input.expiresInDays === "") {
    // Default validity: 90 days
    return new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
  }

  const days = typeof input.expiresInDays === "number"
    ? input.expiresInDays
    : Number.parseInt(String(input.expiresInDays), 10);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    throw new ServiceTokenValidationError(`有效期天数需为 1-${MAX_EXPIRY_DAYS} 的整数。`);
  }
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

export async function createServiceAccessToken(
  input: {
    caller: unknown;
    name?: unknown;
    scopes: unknown;
    expiresInDays?: unknown;
    expiresAt?: unknown;
  },
  now = new Date(),
): Promise<{
  plaintextToken: string;
  token: ServiceAccessTokenDTO;
}> {
  const caller = validateLabel(input.caller, "调用方", MAX_CALLER_LENGTH);
  const name =
    input.name === undefined || input.name === null || (typeof input.name === "string" && !input.name.trim())
      ? caller
      : validateLabel(input.name, "令牌名称", MAX_NAME_LENGTH);

  if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
    throw new ServiceTokenValidationError("请至少选择一个只读权限范围。");
  }
  const invalidScope = input.scopes.find((scope) => !isServiceAccessScope(scope));
  if (invalidScope !== undefined) {
    throw new ServiceTokenValidationError("包含不支持的权限范围，仅支持只读作用域。");
  }
  const scopes = normalizeServiceAccessScopes(input.scopes);
  if (scopes.length === 0) {
    throw new ServiceTokenValidationError("请至少选择一个只读权限范围。");
  }

  const expiresAt = resolveExpiresAtInput(input, now);
  const secret = generateServiceAccessTokenSecret();

  const created = await prisma.serviceAccessToken.create({
    data: {
      caller,
      name,
      tokenPrefix: secret.tokenPrefix,
      tokenHash: secret.tokenHash,
      scopesJson: JSON.stringify(scopes),
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
  });

  return {
    plaintextToken: secret.plaintextToken,
    token: serializeServiceAccessToken(created, now),
  };
}

export type ListServiceAccessTokensInput = {
  status?: string | null;
  caller?: string | null;
  search?: string | null;
  sort?: string | null;
  page?: number;
  pageSize?: number;
  now?: Date;
};

function buildStatusWhere(status: string | null | undefined, now: Date): Prisma.ServiceAccessTokenWhereInput {
  if (status === "active") {
    return {
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    };
  }
  if (status === "expired") {
    return {
      revokedAt: null,
      expiresAt: { lte: now },
    };
  }
  return {
    revokedAt: null,
  };
}

function buildOrderBy(sort: string | null | undefined): Prisma.ServiceAccessTokenOrderByWithRelationInput[] {
  switch (sort) {
    case "created_asc":
      return [{ createdAt: "asc" }, { id: "asc" }];
    case "expires_asc":
      return [{ expiresAt: "asc" }, { id: "asc" }];
    case "last_used_desc":
      return [{ lastUsedAt: "desc" }, { id: "desc" }];
    case "created_desc":
    default:
      return [{ createdAt: "desc" }, { id: "desc" }];
  }
}

export async function listServiceAccessTokens(input: ListServiceAccessTokensInput = {}) {
  const now = input.now ?? new Date();
  const pageSize = Math.min(100, Math.max(1, Number.isSafeInteger(input.pageSize) ? input.pageSize! : 10));
  const requestedPage = Math.min(10000, Math.max(1, Number.isSafeInteger(input.page) ? input.page! : 1));
  const caller = input.caller?.trim() || null;
  const search = input.search?.trim() || null;
  if (search && search.length > 120) {
    throw new ServiceTokenValidationError("搜索关键词过长。");
  }

  // Revoked (soft-deleted) tokens are always hidden from list views; keep status=revoked compatible by returning empty.
  if (input.status === "revoked") {
    const [activeCount, expiredCount] = await prisma.$transaction([
      prisma.serviceAccessToken.count({ where: buildStatusWhere("active", now) }),
      prisma.serviceAccessToken.count({ where: buildStatusWhere("expired", now) }),
    ]);

    return {
      tokens: [] as ServiceAccessTokenDTO[],
      pagination: {
        page: 1,
        pageSize,
        total: 0,
        totalPages: 1,
      },
      summary: {
        total: activeCount + expiredCount,
        active: activeCount,
        revoked: 0,
        expired: expiredCount,
      },
    };
  }

  const whereClauses: Prisma.ServiceAccessTokenWhereInput[] = [buildStatusWhere(input.status, now)];
  if (caller) {
    whereClauses.push({ caller });
  }
  if (search) {
    whereClauses.push({
      OR: [
        { caller: { contains: search } },
        { name: { contains: search } },
        { tokenPrefix: { contains: search } },
      ],
    });
  }
  const where: Prisma.ServiceAccessTokenWhereInput =
    whereClauses.length === 1 ? whereClauses[0]! : { AND: whereClauses };

  const orderBy = buildOrderBy(input.sort);

  const [total, activeCount, expiredCount] = await prisma.$transaction([
    prisma.serviceAccessToken.count({ where }),
    prisma.serviceAccessToken.count({ where: buildStatusWhere("active", now) }),
    prisma.serviceAccessToken.count({ where: buildStatusWhere("expired", now) }),
  ]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const skip = (page - 1) * pageSize;

  const rows = await prisma.serviceAccessToken.findMany({
    where,
    orderBy,
    skip,
    take: pageSize,
    select: {
      id: true,
      caller: true,
      name: true,
      tokenPrefix: true,
      scopesJson: true,
      expiresAt: true,
      revokedAt: true,
      lastUsedAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return {
    tokens: rows.map((row) => serializeServiceAccessToken(row, now)),
    pagination: {
      page,
      pageSize,
      total,
      totalPages,
    },
    summary: {
      total: activeCount + expiredCount,
      active: activeCount,
      revoked: 0,
      expired: expiredCount,
    },
  };
}

export async function revokeServiceAccessToken(id: string, now = new Date()): Promise<ServiceAccessTokenDTO> {
  const trimmedId = id.trim();
  if (!trimmedId) {
    throw new ServiceTokenValidationError("令牌 ID 无效。");
  }

  const existing = await prisma.serviceAccessToken.findUnique({ where: { id: trimmedId } });
  if (!existing) {
    throw new ServiceTokenValidationError("未找到指定访问令牌。", 404);
  }

  if (existing.revokedAt) {
    return serializeServiceAccessToken(existing, now);
  }

  const updated = await prisma.serviceAccessToken.update({
    where: { id: trimmedId },
    data: {
      revokedAt: now,
      updatedAt: now,
    },
  });

  return serializeServiceAccessToken(updated, now);
}

export async function verifyServiceAccessToken(
  plaintextToken: string,
  options: {
    requiredScope?: ServiceAccessScope;
    now?: Date;
    recordUsage?: boolean;
  } = {},
): Promise<VerifyServiceTokenResult> {
  const now = options.now ?? new Date();
  const trimmed = plaintextToken.trim();
  if (!SERVICE_TOKEN_FORMAT_PATTERN.test(trimmed)) {
    return { ok: false, reason: "invalid_format", status: 401 };
  }

  const computedHash = hashServiceAccessToken(trimmed);
  const row = await prisma.serviceAccessToken.findUnique({
    where: { tokenHash: computedHash },
  });

  if (!row) {
    return { ok: false, reason: "not_found", status: 401 };
  }

  const providedDigest = Buffer.from(computedHash, "hex");
  const storedDigest = Buffer.from(row.tokenHash, "hex");
  if (
    providedDigest.length !== storedDigest.length ||
    !timingSafeEqual(providedDigest, storedDigest)
  ) {
    return { ok: false, reason: "not_found", status: 401 };
  }

  if (row.revokedAt) {
    return { ok: false, reason: "revoked", status: 401 };
  }

  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "expired", status: 401 };
  }

  const scopes = parseStoredServiceAccessScopes(row.scopesJson);
  if (options.requiredScope && !scopes.includes(options.requiredScope)) {
    return {
      ok: false,
      reason: "insufficient_scope",
      status: 403,
      requiredScope: options.requiredScope,
    };
  }

  if (options.recordUsage !== false) {
    const throttleCutoff = new Date(now.getTime() - LAST_USED_UPDATE_THROTTLE_MS);
    if (!row.lastUsedAt || row.lastUsedAt.getTime() < throttleCutoff.getTime()) {
      await prisma.serviceAccessToken.updateMany({
        where: {
          id: row.id,
          revokedAt: null,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: throttleCutoff } }],
        },
        data: { lastUsedAt: now },
      }).catch(() => {
        // Non-fatal: usage timestamp update should not block read operations.
      });
    }
  }

  return {
    ok: true,
    principal: {
      tokenId: row.id,
      caller: row.caller,
      name: row.name,
      tokenPrefix: row.tokenPrefix,
      scopes,
      expiresAt: row.expiresAt?.toISOString() ?? null,
    },
  };
}
