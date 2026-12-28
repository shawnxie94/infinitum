import { resolvePublicOrigin } from "@/lib/http/public-origin";
import type { ServiceAccessScope } from "@/lib/service-access/scopes";
import {
  verifyServiceAccessToken,
  type VerifiedServiceAccessPrincipal,
} from "@/lib/service-access/tokens";

const FORBIDDEN_TOKEN_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "api_key",
  "apikey",
  "bearer",
  "authorization",
  "auth",
  "secret",
]);

export const PRIVATE_NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  Vary: "Authorization, Origin",
  "X-Content-Type-Options": "nosniff",
};

export function createPrivateJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return Response.json(body, {
    status: init.status ?? 200,
    headers: {
      ...PRIVATE_NO_STORE_HEADERS,
      ...(init.headers ?? {}),
    },
  });
}

export function hasForbiddenTokenQueryParam(request: Request): boolean {
  try {
    const { searchParams } = new URL(request.url);
    for (const key of searchParams.keys()) {
      if (FORBIDDEN_TOKEN_QUERY_KEYS.has(key.trim().toLowerCase())) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function parseConfiguredAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();
  const raw = process.env.MCP_ALLOWED_ORIGINS?.trim();
  if (!raw) {
    return allowed;
  }
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        allowed.add(parsed.origin);
      }
    } catch {
      // Ignore malformed env entries
    }
  }
  return allowed;
}

function normalizeOriginHeader(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function resolveRequestDirectOrigin(request: Request): string | null {
  try {
    const url = new URL(request.url);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.origin;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates the HTTP Origin header for Streamable HTTP MCP requests to protect
 * against DNS rebinding / cross-site browser requests.
 * Non-browser MCP clients that omit the Origin header are permitted.
 */
export function validateMcpRequestOrigin(request: Request):
  | { ok: true }
  | { ok: false; response: Response } {
  const rawOrigin = request.headers.get("origin");
  if (rawOrigin === null) {
    return { ok: true };
  }

  const normalizedOrigin = normalizeOriginHeader(rawOrigin);
  if (!normalizedOrigin) {
    return {
      ok: false,
      response: createPrivateJsonResponse(
        { error: "Forbidden: invalid Origin header." },
        { status: 403 },
      ),
    };
  }

  const allowedOrigins = parseConfiguredAllowedOrigins();
  const publicOrigin = resolvePublicOrigin(request);
  if (publicOrigin) {
    allowedOrigins.add(publicOrigin);
  }
  const directOrigin = resolveRequestDirectOrigin(request);
  if (directOrigin) {
    allowedOrigins.add(directOrigin);
  }

  // Also allow explicit Host header with matching scheme if behind reverse proxy
  const hostHeader = request.headers.get("host")?.split(",")[0]?.trim();
  if (hostHeader && !/[\s/\\]/.test(hostHeader)) {
    const proto =
      request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() ??
      (directOrigin ? new URL(directOrigin).protocol.replace(/:$/, "") : "http");
    if (proto === "http" || proto === "https") {
      try {
        allowedOrigins.add(new URL(`${proto}://${hostHeader}`).origin);
      } catch {
        // Ignore malformed host header
      }
    }
  }

  if (!allowedOrigins.has(normalizedOrigin)) {
    return {
      ok: false,
      response: createPrivateJsonResponse(
        { error: "Forbidden: Origin is not allowed for this Infinitum resource." },
        { status: 403 },
      ),
    };
  }

  return { ok: true };
}

export async function authenticateServiceRequest(
  request: Request,
  options: {
    requiredScope?: ServiceAccessScope;
    now?: Date;
    recordUsage?: boolean;
  } = {},
): Promise<
  | { ok: true; principal: VerifiedServiceAccessPrincipal; bearerToken: string }
  | { ok: false; response: Response }
> {
  if (hasForbiddenTokenQueryParam(request)) {
    return {
      ok: false,
      response: createPrivateJsonResponse(
        {
          error: "Access tokens must be provided in the Authorization Bearer header, not URL query parameters.",
          code: "token_in_query_forbidden",
        },
        { status: 400 },
      ),
    };
  }

  const resourceOrigin = resolvePublicOrigin(request);
  const bearerToken = extractBearerToken(request);
  if (!bearerToken) {
    return {
      ok: false,
      response: createPrivateJsonResponse(
        {
          error: "Unauthorized: missing or malformed Bearer access token.",
          code: "unauthorized",
        },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="infinitum", resource="${resourceOrigin}"`,
          },
        },
      ),
    };
  }

  const verification = await verifyServiceAccessToken(bearerToken, {
    requiredScope: options.requiredScope,
    now: options.now,
    recordUsage: options.recordUsage,
  });

  if (!verification.ok) {
    if (verification.status === 403) {
      const scopeAttr = verification.requiredScope ? `, scope="${verification.requiredScope}"` : "";
      return {
        ok: false,
        response: createPrivateJsonResponse(
          {
            error: "Forbidden: access token lacks the required read scope.",
            code: "insufficient_scope",
            requiredScope: verification.requiredScope,
          },
          {
            status: 403,
            headers: {
              "WWW-Authenticate": `Bearer realm="infinitum", resource="${resourceOrigin}", error="insufficient_scope"${scopeAttr}`,
            },
          },
        ),
      };
    }

    return {
      ok: false,
      response: createPrivateJsonResponse(
        {
          error: "Unauthorized: access token is invalid, expired, or revoked.",
          code: "invalid_token",
        },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="infinitum", resource="${resourceOrigin}", error="invalid_token"`,
          },
        },
      ),
    };
  }

  return {
    ok: true,
    principal: verification.principal,
    bearerToken,
  };
}
