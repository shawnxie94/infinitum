import { afterEach, describe, expect, it, vi } from "vitest";

import {
  extractBearerToken,
  hasForbiddenTokenQueryParam,
  validateMcpRequestOrigin,
} from "@/lib/service-access/http";
import {
  getAuthorizedMcpTools,
  normalizeServiceAccessScopes,
} from "@/lib/service-access/scopes";
import {
  buildMaskedTokenPrefix,
  generateServiceAccessTokenSecret,
  hashServiceAccessToken,
  SERVICE_TOKEN_PREFIX,
} from "@/lib/service-access/tokens";

describe("service access token primitives & HTTP security guards", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("generates high-entropy unique tokens with irreversible SHA-256 hash and masked prefix", () => {
    const first = generateServiceAccessTokenSecret();
    const second = generateServiceAccessTokenSecret();

    expect(first.plaintextToken.startsWith(SERVICE_TOKEN_PREFIX)).toBe(true);
    expect(first.plaintextToken.length).toBeGreaterThanOrEqual(48);
    expect(first.plaintextToken).not.toBe(second.plaintextToken);
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.tokenHash).toBe(hashServiceAccessToken(first.plaintextToken));
    expect(first.tokenHash).not.toContain(first.plaintextToken);
    expect(first.tokenPrefix).toBe(buildMaskedTokenPrefix(first.plaintextToken));
    expect(first.tokenPrefix).toContain("...");
    expect(first.tokenPrefix.length).toBeLessThan(first.plaintextToken.length);
  });

  it("normalizes scopes canonically and maps authorized MCP tools strictly", () => {
    expect(
      normalizeServiceAccessScopes(["sources:read", "news:read", "admin:write", "news:read", 123]),
    ).toEqual(["news:read", "sources:read"]);

    expect(getAuthorizedMcpTools(["quality:read"])).toEqual([
      "get_daily_quality",
      "list_daily_candidates",
      "get_quality_trend",
    ]);
    expect(getAuthorizedMcpTools(["pipeline:summary:read"])).toEqual(["get_pipeline_summary"]);
    expect(getAuthorizedMcpTools(["news:read", "daily:read", "quality:read", "sources:read"])).toHaveLength(8);
    expect(getAuthorizedMcpTools(["daily:read"])).toEqual(["get_daily_report"]);
    expect(getAuthorizedMcpTools(["sources:read"])).toEqual(["get_source_stats"]);
    expect(getAuthorizedMcpTools(["news:read"])).toEqual([
      "search_news",
      "get_briefing",
      "get_event_timeline",
    ]);
  });

  it("rejects credentials placed in URL query params and extracts Bearer header cleanly", () => {
    expect(
      hasForbiddenTokenQueryParam(new Request("http://127.0.0.1:3000/mcp?token=inf_pat_secret")),
    ).toBe(true);
    expect(
      hasForbiddenTokenQueryParam(new Request("http://127.0.0.1:3000/api/bot/news?api_key=abc")),
    ).toBe(true);
    expect(
      hasForbiddenTokenQueryParam(new Request("http://127.0.0.1:3000/api/bot/news?query=ai&page=1")),
    ).toBe(false);

    expect(
      extractBearerToken(
        new Request("http://127.0.0.1:3000/mcp", {
          headers: { Authorization: "Bearer inf_pat_example_token_1234567890" },
        }),
      ),
    ).toBe("inf_pat_example_token_1234567890");
    expect(
      extractBearerToken(
        new Request("http://127.0.0.1:3000/mcp", {
          headers: { Authorization: "Basic dXNlcjpwYXNz" },
        }),
      ),
    ).toBeNull();
  });

  it("validates MCP Origin header against same-origin and explicit allowlist", () => {
    vi.stubEnv("SITE_URL", "https://news.example.com");
    vi.stubEnv("MCP_ALLOWED_ORIGINS", "https://trusted-client.example.com");

    // Non-browser client without Origin header is allowed
    expect(
      validateMcpRequestOrigin(new Request("https://news.example.com/mcp", { method: "POST" })).ok,
    ).toBe(true);

    // Same origin allowed
    expect(
      validateMcpRequestOrigin(
        new Request("https://news.example.com/mcp", {
          method: "POST",
          headers: { Origin: "https://news.example.com" },
        }),
      ).ok,
    ).toBe(true);

    // Explicitly allowlisted origin allowed
    expect(
      validateMcpRequestOrigin(
        new Request("https://news.example.com/mcp", {
          method: "POST",
          headers: { Origin: "https://trusted-client.example.com" },
        }),
      ).ok,
    ).toBe(true);

    // Cross-site evil origin rejected with 403 & private no-store
    const evil = validateMcpRequestOrigin(
      new Request("https://news.example.com/mcp", {
        method: "POST",
        headers: { Origin: "https://evil.example.net" },
      }),
    );
    expect(evil.ok).toBe(false);
    if (!evil.ok) {
      expect(evil.response.status).toBe(403);
      expect(evil.response.headers.get("cache-control")).toContain("no-store");
    }

    // Null origin rejected
    const nullOrigin = validateMcpRequestOrigin(
      new Request("https://news.example.com/mcp", {
        method: "POST",
        headers: { Origin: "null" },
      }),
    );
    expect(nullOrigin.ok).toBe(false);
  });
});
