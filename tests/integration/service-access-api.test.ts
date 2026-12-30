import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as adminListTokens, POST as adminCreateToken } from "@/app/api/admin/settings/access-tokens/route";
import { POST as adminRevokeToken } from "@/app/api/admin/settings/access-tokens/[id]/revoke/route";
import { GET as adminSettingsGet } from "@/app/api/admin/settings/route";
import { GET as adminQualityDailyGet } from "@/app/api/admin/quality/daily/route";
import { GET as pipelineGet } from "@/app/api/bot/pipeline/summary/route";
import { GET as botBriefingGet } from "@/app/api/bot/briefing/route";
import { GET as botDailyReportGet } from "@/app/api/bot/daily-report/route";
import { GET as botDigestGet } from "@/app/api/bot/digest/route";
import { GET as botEventTimelineGet } from "@/app/api/bot/events/timeline/route";
import { GET as botNewsGet } from "@/app/api/bot/news/route";
import { GET as botQualityCandidatesGet } from "@/app/api/bot/quality/candidates/route";
import { GET as botQualityDailyGet } from "@/app/api/bot/quality/daily/route";
import { GET as botQualityTrendGet } from "@/app/api/bot/quality/trend/route";
import { GET as botSourcesStatsGet } from "@/app/api/bot/sources/stats/route";
import { GET as dailyListGet } from "@/app/api/daily/route";
import { GET as feedGet } from "@/app/api/feed/route";
import { loginAsAdmin } from "@/lib/admin/session";
import { invalidateDailyReportCache } from "@/lib/daily-report/cache";
import { projectReport } from "@/lib/daily-report/quality-store";
import { prisma } from "@/lib/db";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { invalidateFeedCache } from "@/lib/feed/cache";
import {
  createServiceAccessToken,
  hashServiceAccessToken,
  revokeServiceAccessToken,
} from "@/lib/service-access/tokens";
import { updateEventBriefingConfig } from "@/lib/settings/service";

const { cookieStoreMock } = vi.hoisted(() => ({
  cookieStoreMock: {
    value: new Map<string, string>(),
  },
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieStoreMock.value.get(name);
      return value ? { name, value } : undefined;
    },
    set: (name: string, value: string) => {
      if (!value) {
        cookieStoreMock.value.delete(name);
      } else {
        cookieStoreMock.value.set(name, value);
      }
    },
  }),
}));

async function resetDb() {
  await prisma.serviceAccessToken.deleteMany();
  await prisma.dailyQualityCandidate.deleteMany();
  await prisma.dailyQuality.deleteMany();
  await prisma.dailyReportRevisionSource.deleteMany();
  await prisma.dailyReportRevision.deleteMany();
  await prisma.dailyReportSource.deleteMany();
  await prisma.dailyReport.deleteMany();
  await prisma.clusterDecision.deleteMany();
  await prisma.itemEntity.deleteMany();
  await prisma.entity.deleteMany();
  await prisma.item.deleteMany();
  await prisma.contentCluster.deleteMany();
  await prisma.source.deleteMany();
  await prisma.sourceGroup.deleteMany();
  await prisma.eventBriefingConfig.deleteMany();
}

async function setAdminSessionCookie() {
  const secret = "test-admin-secret-for-service-access-suite-0123456789";
  vi.stubEnv("ADMIN_SESSION_SECRET", secret);
  vi.stubEnv("ADMIN_PASSWORD", "test-admin-password-0123456789");
  await loginAsAdmin();
}

function clearAdminSessionCookie() {
  cookieStoreMock.value.clear();
}

describe("Service Access Token & Protected Bot Read-Only REST APIs", () => {
  beforeEach(async () => {
    vi.unstubAllEnvs();
    clearAdminSessionCookie();
    invalidateDailyReportCache();
    invalidateEventBriefingCache();
    invalidateFeedCache();
    await resetDb();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    clearAdminSessionCookie();
    invalidateDailyReportCache();
    invalidateEventBriefingCache();
    invalidateFeedCache();
  });

  it("requires daily:read and returns an empty exclusion list without a latest report", async () => {
    const url = "http://localhost/api/bot/daily-report";
    const request = (token: string) =>
      botDailyReportGet(new Request(url, { headers: { Authorization: `Bearer ${token}` } }));
    expect((await botDailyReportGet(new Request(url))).status).toBe(401);
    const quality = await createServiceAccessToken({ caller: "quality", name: "quality", scopes: ["quality:read"] });
    expect((await request(quality.plaintextToken)).status).toBe(403);
    const daily = await createServiceAccessToken({ caller: "daily", name: "daily", scopes: ["daily:read"] });
    const response = await request(daily.plaintextToken);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ exists: false, date: null, excludedRecentDuplicates: [] });
  });

  it("requires independent pipeline access and rejects invalid ranges without caching", async () => {
    const request = (token: string, params = "start=2024-01-01&end=2024-01-01") =>
      pipelineGet(new Request("http://localhost/api/bot/pipeline/summary?" + params, {
        headers: { authorization: "Bearer " + token },
      }));
    const legacy = await createServiceAccessToken({ caller: "previous", name: "original",
      scopes: ["news:read", "daily:read", "quality:read", "sources:read"] });
    expect((await request(legacy.plaintextToken)).status).toBe(403);
    const { plaintextToken } = await createServiceAccessToken({ caller: "pipeline", name: "summary", scopes: ["pipeline:summary:read"] });
    for (const params of ["", "start=2024-01-01&end=2024-02-01", "start=2024-02-30&end=2024-03-01",
      "start=2024-01-01&end=2024-01-01&groupBy=", "start=2024-01-01&end=2024-01-01&groupBy=day&groupBy=none"]) {
      expect((await request(plaintextToken, params)).status).toBe(400);
    }
    const response = await request(plaintextToken);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({ dayCount: 1, buckets: [], groupBy: "none" });
  });

  it("manages service tokens via admin session only, isolates service tokens from admin routes, and never leaks plaintext or hashes", async () => {
    // Anonymous cannot list or create service tokens
    const anonList = await adminListTokens(new Request("http://localhost/api/admin/settings/access-tokens"));
    expect(anonList.status).toBe(401);
    expect(anonList.headers.get("cache-control")).toContain("no-store");

    // Create a full-scope service token directly to verify privilege isolation against admin endpoints
    const { plaintextToken: fullScopeToken } = await createServiceAccessToken({
      caller: "synthetic-isolation-client",
      name: "Full Read Token",
      scopes: ["news:read", "daily:read", "quality:read", "sources:read"],
    });

    // Service Bearer token MUST NOT authenticate against any admin route
    const adminWithBearer = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens", {
        headers: { authorization: `Bearer ${fullScopeToken}` },
      }),
    );
    expect(adminWithBearer.status).toBe(401);

    const adminSettingsWithBearer = await adminSettingsGet();
    expect(adminSettingsWithBearer.status).toBe(401);

    const adminQualityWithBearer = await adminQualityDailyGet(
      new Request("http://localhost/api/admin/quality/daily?view=latest", {
        headers: { authorization: `Bearer ${fullScopeToken}` },
      }),
    );
    expect(adminQualityWithBearer.status).toBe(401);

    // Admin session can create, list, and revoke tokens
    await setAdminSessionCookie();
    const createRes = await adminCreateToken(
      new Request("http://localhost/api/admin/settings/access-tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          caller: "synthetic-digest-reader",
          name: "Daily Quality Reader",
          scopes: ["daily:read", "quality:read"],
          expiresInDays: 30,
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    const createdPayload = await createRes.json();
    expect(createdPayload.plaintextToken).toMatch(/^inf_pat_[A-Za-z0-9_-]{43}$/);
    expect(createdPayload.token.caller).toBe("synthetic-digest-reader");
    expect(createdPayload.token.scopes).toEqual(["daily:read", "quality:read"]);
    expect(createdPayload.token.status).toBe("active");
    expect(createdPayload.token.tokenPrefix).toContain("...");
    expect("tokenHash" in createdPayload.token).toBe(false);

    // Database only persists irreversible hash, never plaintext
    const dbRow = await prisma.serviceAccessToken.findUnique({
      where: { id: createdPayload.token.id },
    });
    expect(dbRow?.tokenHash).toBe(hashServiceAccessToken(createdPayload.plaintextToken));
    expect(JSON.stringify(dbRow)).not.toContain(createdPayload.plaintextToken);

    // List never returns plaintext token or tokenHash
    const listRes = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?page=1&pageSize=10"),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    const listText = await listRes.text();
    expect(listText).not.toContain(createdPayload.plaintextToken);
    expect(listText).not.toContain(dbRow!.tokenHash);

    // Revoke token and confirm immediate rejection on Bot REST
    const revokeRes = await adminRevokeToken(
      new Request(`http://localhost/api/admin/settings/access-tokens/${createdPayload.token.id}/revoke`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: createdPayload.token.id }) },
    );
    expect(revokeRes.status).toBe(200);
    const revokeBody = await revokeRes.json();
    expect(revokeBody.token.status).toBe("revoked");

    // Idempotent second revoke
    const secondRevoke = await adminRevokeToken(
      new Request(`http://localhost/api/admin/settings/access-tokens/${createdPayload.token.id}/revoke`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: createdPayload.token.id }) },
    );
    expect(secondRevoke.status).toBe(200);
    expect((await secondRevoke.json()).token.status).toBe("revoked");

    // Revoked (soft-deleted) token is hidden from default list and status=revoked compatibly returns empty, while DB retains row
    const afterRevokeList = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?page=1&pageSize=10"),
    );
    expect(afterRevokeList.status).toBe(200);
    const afterRevokeBody = await afterRevokeList.json();
    expect(afterRevokeBody.tokens.map((t: { id: string }) => t.id)).not.toContain(createdPayload.token.id);
    expect(afterRevokeBody.pagination.total).toBe(1);
    expect(afterRevokeBody.summary).toMatchObject({ total: 1, active: 1, expired: 0, revoked: 0 });

    const revokedCompatRes = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?status=revoked&page=1&pageSize=10"),
    );
    expect(revokedCompatRes.status).toBe(200);
    const revokedCompatBody = await revokedCompatRes.json();
    expect(revokedCompatBody.tokens).toEqual([]);
    expect(revokedCompatBody.pagination.total).toBe(0);

    // Physical row is still retained in DB with revokedAt set
    const persistedRevoked = await prisma.serviceAccessToken.findUnique({
      where: { id: createdPayload.token.id },
    });
    expect(persistedRevoked?.revokedAt).not.toBeNull();

    // Expired token can also be soft-deleted via revoke, remains persisted, is hidden from all/expired/search, and stays idempotent
    const { token: expiredTokenRecord, plaintextToken: expiredPlaintext } = await createServiceAccessToken(
      {
        caller: "synthetic-expired-delete",
        name: "Expired Deletable Token",
        scopes: ["daily:read"],
        expiresInDays: 1,
      },
      new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    );
    const beforeExpiredDelete = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?status=expired&page=1&pageSize=10"),
    );
    expect((await beforeExpiredDelete.json()).tokens.map((t: { id: string }) => t.id)).toEqual([
      expiredTokenRecord.id,
    ]);

    const deleteExpiredRes = await adminRevokeToken(
      new Request(`http://localhost/api/admin/settings/access-tokens/${expiredTokenRecord.id}/revoke`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: expiredTokenRecord.id }) },
    );
    expect(deleteExpiredRes.status).toBe(200);
    expect((await deleteExpiredRes.json()).token.status).toBe("revoked");

    // Repeat revoke on expired token stays idempotent
    const repeatDeleteExpired = await adminRevokeToken(
      new Request(`http://localhost/api/admin/settings/access-tokens/${expiredTokenRecord.id}/revoke`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: expiredTokenRecord.id }) },
    );
    expect(repeatDeleteExpired.status).toBe(200);
    expect((await repeatDeleteExpired.json()).token.status).toBe("revoked");

    const persistedExpiredRevoked = await prisma.serviceAccessToken.findUnique({
      where: { id: expiredTokenRecord.id },
    });
    expect(persistedExpiredRevoked?.revokedAt).not.toBeNull();

    const afterExpiredDeleteList = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?status=expired&page=1&pageSize=10"),
    );
    expect((await afterExpiredDeleteList.json()).pagination.total).toBe(0);

    const searchDeletedExpired = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?search=Expired+Deletable&page=1&pageSize=10"),
    );
    expect((await searchDeletedExpired.json()).pagination.total).toBe(0);

    // Revoked active and revoked expired tokens are rejected immediately on Bot REST
    const rejectedAfterRevoke = await botDailyReportGet(
      new Request("http://localhost/api/bot/daily-report", {
        headers: { authorization: `Bearer ${createdPayload.plaintextToken}` },
      }),
    );
    expect(rejectedAfterRevoke.status).toBe(401);
    expect(rejectedAfterRevoke.headers.get("www-authenticate")).toContain("invalid_token");

    const rejectedExpiredAfterRevoke = await botDailyReportGet(
      new Request("http://localhost/api/bot/daily-report", {
        headers: { authorization: `Bearer ${expiredPlaintext}` },
      }),
    );
    expect(rejectedExpiredAfterRevoke.status).toBe(401);
  });

  it("enforces Bearer auth, scope boundaries, expiry, query-token rejection, and preserves legacy anonymous APIs", async () => {
    const { plaintextToken: newsOnlyToken } = await createServiceAccessToken({
      caller: "synthetic-news-only",
      name: "News Only",
      scopes: ["news:read"],
    });
    const { plaintextToken: expiredToken } = await createServiceAccessToken(
      {
        caller: "synthetic-expired",
        name: "Expired Token",
        scopes: ["news:read", "daily:read", "quality:read", "sources:read"],
        expiresInDays: 1,
      },
      new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    );

    // Missing Bearer
    const missingAuth = await botNewsGet(new Request("http://localhost/api/bot/news"));
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.headers.get("www-authenticate")).toContain("Bearer");
    expect(missingAuth.headers.get("cache-control")).toBe("private, no-store, max-age=0");

    // Token in query string is explicitly rejected with 400
    const queryToken = await botNewsGet(
      new Request(`http://localhost/api/bot/news?token=${encodeURIComponent(newsOnlyToken)}`, {
        headers: { authorization: `Bearer ${newsOnlyToken}` },
      }),
    );
    expect(queryToken.status).toBe(400);

    // Malformed / unknown Bearer
    const badToken = await botNewsGet(
      new Request("http://localhost/api/bot/news", {
        headers: { authorization: "Bearer inf_pat_invalid_token_value" },
      }),
    );
    expect(badToken.status).toBe(401);

    // Expired Bearer
    const expiredRes = await botNewsGet(
      new Request("http://localhost/api/bot/news", {
        headers: { authorization: `Bearer ${expiredToken}` },
      }),
    );
    expect(expiredRes.status).toBe(401);

    // Scope enforcement: news:read succeeds on /api/bot/news, forbidden on /api/bot/quality/daily & /api/bot/sources/stats
    const newsOk = await botNewsGet(
      new Request("http://localhost/api/bot/news?range=7d", {
        headers: { authorization: `Bearer ${newsOnlyToken}` },
      }),
    );
    expect(newsOk.status).toBe(200);
    expect(newsOk.headers.get("cache-control")).toBe("private, no-store, max-age=0");

    const qualityForbidden = await botQualityDailyGet(
      new Request("http://localhost/api/bot/quality/daily", {
        headers: { authorization: `Bearer ${newsOnlyToken}` },
      }),
    );
    expect(qualityForbidden.status).toBe(403);
    expect(qualityForbidden.headers.get("www-authenticate")).toContain("insufficient_scope");

    const sourcesForbidden = await botSourcesStatsGet(
      new Request("http://localhost/api/bot/sources/stats", {
        headers: { authorization: `Bearer ${newsOnlyToken}` },
      }),
    );
    expect(sourcesForbidden.status).toBe(403);

    // Legacy anonymous routes remain compatible without Bearer auth
    const legacyDigest = await botDigestGet(new Request("http://localhost/api/bot/digest?date=2026-06-30"));
    expect(legacyDigest.status).toBe(200);

    const legacyFeed = await feedGet(new Request("http://localhost/api/feed?range=7d"));
    expect(legacyFeed.status).toBe(200);

    const legacyDaily = await dailyListGet(new Request("http://localhost/api/daily"));
    expect(legacyDaily.status).toBe(200);
  });

  it("enforces published-only daily/quality output, untracked vs zero distinction, verifiable timeline relations, and whitelist redaction", async () => {
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");

    const group = await prisma.sourceGroup.create({
      data: { id: "grp-ai", name: "AI 资讯", sortOrder: 0 },
    });
    await updateEventBriefingConfig({
      minRankScore: 0,
      channels: [
        { id: "important", name: "重点事件", sourceGroupIds: [group.id], enabled: true, sortOrder: 0, dailyReportMinQuota: 50 },
      ],
    });

    const sourceA = await prisma.source.create({
      data: {
        id: "src-a",
        name: "Alpha Labs",
        rssUrl: "https://secret-feed.alpha.example/private.xml?key=secret123",
        siteUrl: "https://alpha.example",
        groupId: group.id,
        enabled: true,
        healthStatus: "failed",
        healthMessage: "Internal HTTP 500 stacktrace secret",
        isPrimary: true,
        weight: 160,
      },
    });
    const sourceB = await prisma.source.create({
      data: {
        id: "src-b",
        name: "Beta News",
        rssUrl: "https://beta.example/rss.xml",
        siteUrl: "https://beta.example",
        groupId: group.id,
        enabled: true,
        healthStatus: "healthy",
      },
    });
    const disabledSource = await prisma.source.create({
      data: {
        id: "src-disabled",
        name: "Disabled Internal Source",
        rssUrl: "https://disabled.example/rss.xml",
        siteUrl: "https://disabled.example",
        enabled: false,
      },
    });

    const clusterMain = await prisma.contentCluster.create({
      data: {
        id: "cluster-main",
        title: "OpenModel 4.0 发布",
        summary: "主事件簇摘要",
        score: 95,
        displayQualityScore: 95,
        itemCount: 2,
        status: "active",
        latestPublishedAt: new Date("2026-06-30T08:00:00.000Z"),
        fingerprint: "fp-main",
        eventType: "product_release",
      },
    });
    const clusterFollowUp = await prisma.contentCluster.create({
      data: {
        id: "cluster-followup",
        title: "OpenModel 4.0 生态适配跟进",
        summary: "后续事件摘要",
        score: 88,
        displayQualityScore: 88,
        itemCount: 1,
        status: "active",
        latestPublishedAt: new Date("2026-07-01T08:00:00.000Z"),
        fingerprint: "fp-followup",
      },
    });
    const clusterUnrelated = await prisma.contentCluster.create({
      data: {
        id: "cluster-unrelated",
        title: "无关事件簇",
        summary: "不应出现在 relatedEvents",
        score: 70,
        itemCount: 1,
        status: "active",
        latestPublishedAt: new Date("2026-07-01T09:00:00.000Z"),
        fingerprint: "fp-unrelated",
      },
    });
    const clusterHidden = await prisma.contentCluster.create({
      data: {
        id: "cluster-hidden",
        title: "隐藏后续事件簇",
        summary: "不应泄露",
        score: 90,
        itemCount: 1,
        status: "hidden",
        latestPublishedAt: new Date("2026-07-01T10:00:00.000Z"),
        fingerprint: "fp-hidden",
      },
    });

    await prisma.item.createMany({
      data: [
        {
          id: "item-1",
          sourceId: sourceA.id,
          clusterId: clusterMain.id,
          originalUrl: "https://alpha.example/openmodel-4",
          canonicalUrl: "https://alpha.example/openmodel-4",
          urlHash: "h-item-1",
          originalTitle: "OpenModel 4.0 正式发布",
          summaryText: "主报道摘要",
          fullText: "SECRET_FULL_TEXT_SHOULD_NOT_LEAK",
          moderationDetail: "SECRET_MODERATION_DETAIL",
          qualityScore: 95,
          publishedAt: new Date("2026-06-30T06:00:00.000Z"),
          publishedAtKnown: true,
          createdAt: new Date("2026-06-30T06:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-2",
          sourceId: sourceB.id,
          clusterId: clusterMain.id,
          originalUrl: "https://beta.example/openmodel-4-bench",
          canonicalUrl: "https://beta.example/openmodel-4-bench",
          urlHash: "h-item-2",
          originalTitle: "OpenModel 4.0 基准测试",
          summaryText: "基准测试摘要",
          qualityScore: 86,
          publishedAt: new Date("2026-06-29T00:00:00.000Z"),
          publishedAtKnown: false,
          createdAt: new Date("2026-06-30T08:30:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-filtered",
          sourceId: sourceA.id,
          clusterId: clusterMain.id,
          originalUrl: "https://alpha.example/filtered",
          canonicalUrl: "https://alpha.example/filtered",
          urlHash: "h-item-filtered",
          originalTitle: "被过滤内容不应返回",
          summaryText: "过滤摘要",
          qualityScore: 99,
          publishedAt: new Date("2026-06-30T09:00:00.000Z"),
          createdAt: new Date("2026-06-30T09:05:00.000Z"),
          status: "processed",
          moderationStatus: "filtered",
        },
        {
          id: "item-followup",
          sourceId: sourceB.id,
          clusterId: clusterFollowUp.id,
          originalUrl: "https://beta.example/followup",
          canonicalUrl: "https://beta.example/followup",
          urlHash: "h-item-followup",
          originalTitle: "生态适配跟进报道",
          summaryText: "跟进摘要",
          qualityScore: 88,
          publishedAt: new Date("2026-07-01T08:00:00.000Z"),
          createdAt: new Date("2026-07-01T08:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-unrelated",
          sourceId: sourceB.id,
          clusterId: clusterUnrelated.id,
          originalUrl: "https://beta.example/unrelated",
          canonicalUrl: "https://beta.example/unrelated",
          urlHash: "h-item-unrelated",
          originalTitle: "无关报道",
          summaryText: "无关摘要",
          qualityScore: 70,
          publishedAt: new Date("2026-07-01T09:00:00.000Z"),
          createdAt: new Date("2026-07-01T09:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-hidden",
          sourceId: sourceB.id,
          clusterId: clusterHidden.id,
          originalUrl: "https://beta.example/hidden",
          canonicalUrl: "https://beta.example/hidden",
          urlHash: "h-item-hidden",
          originalTitle: "隐藏报道",
          summaryText: "隐藏摘要",
          qualityScore: 90,
          publishedAt: new Date("2026-07-01T10:00:00.000Z"),
          createdAt: new Date("2026-07-01T10:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
        {
          id: "item-disabled-src",
          sourceId: disabledSource.id,
          originalUrl: "https://disabled.example/1",
          canonicalUrl: "https://disabled.example/1",
          urlHash: "h-item-disabled",
          originalTitle: "禁用信源内容",
          summaryText: "禁用信源摘要",
          qualityScore: 90,
          publishedAt: new Date("2026-06-30T10:00:00.000Z"),
          createdAt: new Date("2026-06-30T10:05:00.000Z"),
          status: "processed",
          moderationStatus: "allowed",
        },
      ],
    });

    await prisma.clusterDecision.createMany({
      data: [
        {
          id: "dec-followup",
          kind: "cluster_pair",
          source: "llm",
          relation: "follow_up",
          leftClusterId: clusterMain.id,
          rightClusterId: clusterFollowUp.id,
          pairKey: "pair-followup",
          inputHash: "in-followup",
        },
        {
          id: "dec-unrelated",
          kind: "cluster_pair",
          source: "llm",
          relation: "unrelated",
          leftClusterId: clusterMain.id,
          rightClusterId: clusterUnrelated.id,
          pairKey: "pair-unrelated",
          inputHash: "in-unrelated",
        },
        {
          id: "dec-hidden",
          kind: "cluster_pair",
          source: "llm",
          relation: "follow_up",
          leftClusterId: clusterMain.id,
          rightClusterId: clusterHidden.id,
          pairKey: "pair-hidden",
          inputHash: "in-hidden",
        },
      ],
    });

    // Seed 3 daily reports:
    // 1) 2026-06-29 published WITHOUT quality projection (untracked)
    await prisma.dailyReport.create({
      data: {
        date: "2026-06-29",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-29 已刊未追踪日报",
        openingSummary: "旧版已刊摘要",
        closingThought: "结语",
        summaryJson: JSON.stringify({ headline: "旧版已刊", blocks: [] }),
        renderedMarkdown: "# 06-29 已刊",
        inputHash: "hash-0629",
        publishedAt: new Date("2026-06-29T10:00:00.000Z"),
      },
    });

    // 2) 2026-06-30 published WITH quality projection (including cross-day candidate & model usage internals that must NOT leak)
    const reportPublished = await prisma.dailyReport.create({
      data: {
        date: "2026-06-30",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-30 已刊日报",
        openingSummary: "OpenModel 4.0 发布引领今日热点。",
        closingThought: "持续关注。",
        summaryJson: JSON.stringify({
          headline: "OpenModel 4.0 发布",
          blocks: [
            { type: "text", title: "摘要", body: "OpenModel 4.0 发布引领今日热点。" },
            {
              type: "section",
              blockKey: "hot-topics",
              title: "热点事件",
              items: [
                {
                  title: "OpenModel 4.0 发布",
                  body: "Alpha Labs 发布 OpenModel 4.0。",
                  sourceIds: [1],
                },
              ],
            },
          ],
        }),
        renderedMarkdown: "# 06-30 已刊日报",
        inputHash: "hash-0630",
        publishedAt: new Date("2026-06-30T10:00:00.000Z"),
        candidateSnapshot: JSON.stringify({
          candidates: [
            {
              id: 1,
              itemId: "item-1",
              clusterId: clusterMain.id,
              title: "OpenModel 4.0 正式发布",
              sourceName: "Alpha Labs",
              candidateScore: 95,
              sourceCount: 2,
              itemCount: 2,
            },
            {
              id: 2,
              itemId: "item-followup",
              clusterId: clusterFollowUp.id,
              title: "昨日热议事件的跨日候选",
              sourceName: "Beta News",
              candidateScore: 91,
              sourceCount: 1,
              itemCount: 1,
            },
          ],
          excludedRecentDuplicates: [
            {
              id: 3,
              title: "跨日重复候选",
              matchedRecentDate: "2026-06-29",
              matchedRecentTitle: "06-29 旧报道",
              excludedReason: "近 7 天日报已覆盖",
            },
          ],
          quality: {
            assessments: [
              { candidateId: 1, relevanceScore: 96, isWorthReading: true, historyDecision: "new", suggestedBlockKey: "hot-topics" },
              { candidateId: 2, relevanceScore: 92, isWorthReading: true, historyDecision: "follow_up", suggestedBlockKey: "hot-topics", matchedRecentTopicTitle: "06-29 旧报道" },
            ],
            usage: {
              actual: 1,
              breakdown: [{ key: "daily_report_write", actual: 1, totalTokens: 9999, tokenUsageSource: "provider" }],
            },
          },
        }),
        sources: {
          create: [
            {
              sourceNumber: 1,
              sourceKey: "cluster:cluster-main",
              clusterId: clusterMain.id,
              itemId: "item-1",
              sourceName: "Alpha Labs",
              title: "OpenModel 4.0 正式发布",
              url: "https://alpha.example/openmodel-4",
              sectionName: "热点事件",
              topic: "OpenModel 4.0 发布",
            },
          ],
        },
      },
    });
    await projectReport(reportPublished.date, true);

    // 3) 2026-07-01 DRAFT report (must never be exposed)
    const draftReport = await prisma.dailyReport.create({
      data: {
        date: "2026-07-01",
        timezone: "Asia/Shanghai",
        status: "draft",
        title: "07-01 SECRET DRAFT TITLE",
        openingSummary: "SECRET_DRAFT_SUMMARY",
        closingThought: "SECRET_DRAFT_CLOSING",
        summaryJson: JSON.stringify({ headline: "SECRET DRAFT", blocks: [] }),
        renderedMarkdown: "# SECRET DRAFT",
        inputHash: "hash-0701-draft",
        candidateSnapshot: JSON.stringify({ candidates: [{ id: 1, title: "SECRET DRAFT CANDIDATE" }] }),
      },
    });
    await projectReport(draftReport.date, true);

    const { plaintextToken: fullToken } = await createServiceAccessToken({
      caller: "synthetic-full-reader",
      name: "Full Reader",
      scopes: ["news:read", "daily:read", "quality:read", "sources:read"],
    });
    const authHeaders = { authorization: `Bearer ${fullToken}` };

    // 1. Draft date must be treated as unpublished across daily-report, quality/daily, quality/candidates, quality/trend
    const draftDailyRes = await botDailyReportGet(
      new Request("http://localhost/api/bot/daily-report?date=2026-07-01", { headers: authHeaders }),
    );
    expect(draftDailyRes.status).toBe(200);
    const draftDailyBody = await draftDailyRes.json();
    expect(draftDailyBody.exists).toBe(false);
    expect(draftDailyBody.excludedRecentDuplicates).toEqual([]);
    expect(JSON.stringify(draftDailyBody)).not.toContain("SECRET_DRAFT");

    const draftQualityRes = await botQualityDailyGet(
      new Request("http://localhost/api/bot/quality/daily?date=2026-07-01", { headers: authHeaders }),
    );
    expect(draftQualityRes.status).toBe(200);
    expect(await draftQualityRes.json()).toMatchObject({
      published: false,
      tracked: false,
      status: "no_published_report",
    });

    // 2. Published untracked day distinguishes untracked from zero
    const untrackedQualityRes = await botQualityDailyGet(
      new Request("http://localhost/api/bot/quality/daily?date=2026-06-29", { headers: authHeaders }),
    );
    expect(untrackedQualityRes.status).toBe(200);
    expect(await untrackedQualityRes.json()).toMatchObject({
      date: "2026-06-29",
      published: true,
      tracked: false,
      status: "untracked",
      funnel: null,
      rates: null,
    });

    // 3. Published tracked day returns explicit numerator/denominator and omits internal usage/model details
    const publishedDailyRes = await botDailyReportGet(
      new Request("http://localhost/api/bot/daily-report?date=2026-06-30", { headers: authHeaders }),
    );
    expect(publishedDailyRes.status).toBe(200);
    expect((await publishedDailyRes.json()).excludedRecentDuplicates).toEqual([
      {
        title: "跨日重复候选",
        matchedRecentDate: "2026-06-29",
        matchedRecentTitle: "06-29 旧报道",
        excludedReason: "近 7 天日报已覆盖",
        clusterId: null,
        isFollowUp: false,
        newItemCountOnDate: 0,
        newSourceCountOnDate: 0,
      },
    ]);

    const trackedQualityRes = await botQualityDailyGet(
      new Request("http://localhost/api/bot/quality/daily?date=2026-06-30", { headers: authHeaders }),
    );
    expect(trackedQualityRes.status).toBe(200);
    const trackedQuality = await trackedQualityRes.json();
    expect(trackedQuality).toMatchObject({
      date: "2026-06-30",
      published: true,
      tracked: true,
      status: "tracked",
    });
    expect(trackedQuality.rates.hotTopicCoverage).toMatchObject({
      numerator: 1,
      denominator: 2,
      rate: 0.5,
      status: "known",
    });
    expect(JSON.stringify(trackedQuality)).not.toContain("9999");
    expect(JSON.stringify(trackedQuality)).not.toContain("tokenUsageSource");

    // 4. Candidates with cross-day filter
    const crossDayRes = await botQualityCandidatesGet(
      new Request("http://localhost/api/bot/quality/candidates?date=2026-06-30&scope=cross_day", { headers: authHeaders }),
    );
    expect(crossDayRes.status).toBe(200);
    const crossDayBody = await crossDayRes.json();
    expect(crossDayBody.pagination.total).toBeGreaterThanOrEqual(1);
    expect(crossDayBody.items.every((c: { crossDay: boolean }) => c.crossDay === true)).toBe(true);

    // 5. Quality trend spans 06-29..07-01: includes 2 published days (1 tracked, 1 untracked), excludes draft 07-01
    const trendRes = await botQualityTrendGet(
      new Request("http://localhost/api/bot/quality/trend?from=2026-06-29&to=2026-07-01", { headers: authHeaders }),
    );
    expect(trendRes.status).toBe(200);
    const trendBody = await trendRes.json();
    expect(trendBody).toMatchObject({
      days: 3,
      publishedDays: 2,
      trackedDays: 1,
      untrackedDays: 1,
    });
    expect(trendBody.points.map((p: { date: string }) => p.date)).toEqual(["2026-06-29", "2026-06-30"]);
    expect(JSON.stringify(trendBody)).not.toContain("SECRET_DRAFT");
    expect(JSON.stringify(trendBody)).not.toContain("tokens_provider");

    // 6. Source stats strips rssUrl and healthMessage, excludes disabled sources, distinguishes inactiveDays=null
    const statsRes = await botSourcesStatsGet(
      new Request("http://localhost/api/bot/sources/stats", { headers: authHeaders }),
    );
    expect(statsRes.status).toBe(200);
    const statsText = await statsRes.text();
    expect(statsText).not.toContain("secret-feed.alpha.example");
    expect(statsText).not.toContain("stacktrace secret");
    expect(statsText).not.toContain("Disabled Internal Source");
    const statsBody = JSON.parse(statsText);
    expect(statsBody.summary.totalEnabledSources).toBe(2);
    const alphaStat = statsBody.sources.find((s: { id: string }) => s.id === "src-a");
    expect(alphaStat).toMatchObject({
      id: "src-a",
      healthStatus: "failed",
      hasHealthError: true,
      itemCount: 2,
      displayableItemCount: 1,
      isPrimary: true,
      weight: 160,
    });

    // 7. Event timeline sorts chronologically, respects publishedAtKnown, returns only verifiable active follow_up & published daily appearances, excludes filtered/fullText
    const timelineRes = await botEventTimelineGet(
      new Request("http://localhost/api/bot/events/timeline?clusterId=cluster-main&order=asc", { headers: authHeaders }),
    );
    expect(timelineRes.status).toBe(200);
    const timelineText = await timelineRes.text();
    expect(timelineText).not.toContain("SECRET_FULL_TEXT");
    expect(timelineText).not.toContain("SECRET_MODERATION_DETAIL");
    expect(timelineText).not.toContain("被过滤内容不应返回");
    expect(timelineText).not.toContain("无关事件簇");
    expect(timelineText).not.toContain("隐藏后续事件簇");
    const timelineBody = JSON.parse(timelineText);
    expect(timelineBody.found).toBe(true);
    expect(timelineBody.timeline.map((t: { id: string; timeSource: string }) => [t.id, t.timeSource])).toEqual([
      ["item-1", "published_at"],
      ["item-2", "captured_at"],
    ]);
    expect(timelineBody.relatedEvents).toEqual([
      expect.objectContaining({
        clusterId: "cluster-followup",
        relation: "follow_up",
      }),
    ]);
    expect(timelineBody.publishedDailyAppearances).toEqual([
      expect.objectContaining({
        date: "2026-06-30",
        relation: "cited_in_published_daily",
      }),
    ]);

    // 8. Briefing returns channel entries without filtered items
    const briefingRes = await botBriefingGet(
      new Request("http://localhost/api/bot/briefing?date=2026-06-30&limit=10", { headers: authHeaders }),
    );
    expect(briefingRes.status).toBe(200);
    const briefingText = await briefingRes.text();
    expect(briefingText).not.toContain("被过滤内容不应返回");
  });

  it("validates input boundaries and enforces physical pagination with stable tie-breaking over large datasets", async () => {
    await setAdminSessionCookie();

    // 1. Large token dataset (115 tokens with identical timestamps) -> physical paging without overlaps/gaps
    const tiedDate = new Date("2026-06-15T12:00:00.000Z");
    await prisma.serviceAccessToken.createMany({
      data: Array.from({ length: 115 }, (_, idx) => ({
        id: `tok-${String(idx).padStart(4, "0")}`,
        caller: idx % 2 === 0 ? "caller-even" : "caller-odd",
        name: `Synthetic Token ${idx}`,
        tokenPrefix: `inf_pat_t${String(idx).padStart(3, "0")}...0000`,
        tokenHash: `hash-${String(idx).padStart(4, "0")}`,
        scopesJson: '["news:read"]',
        createdAt: tiedDate,
        updatedAt: tiedDate,
      })),
    });

    const seenTokenIds = new Set<string>();
    for (let page = 1; page <= 4; page += 1) {
      const res = await adminListTokens(
        new Request(`http://localhost/api/admin/settings/access-tokens?page=${page}&pageSize=30&sort=created_desc`),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination.total).toBe(115);
      for (const item of body.tokens as Array<{ id: string }>) {
        expect(seenTokenIds.has(item.id)).toBe(false);
        seenTokenIds.add(item.id);
      }
    }
    expect(seenTokenIds.size).toBe(115);

    // Combine status=active with search: expired and revoked tokens matching search must be excluded
    await prisma.serviceAccessToken.createMany({
      data: [
        {
          id: "tok-search-active",
          caller: "caller-combo",
          name: "ComboFilter Match Active",
          tokenPrefix: "inf_pat_cm01...0001",
          tokenHash: "hash-combo-active",
          scopesJson: '["news:read"]',
          expiresAt: new Date(Date.now() + 86_400_000),
          createdAt: tiedDate,
          updatedAt: tiedDate,
        },
        {
          id: "tok-search-expired",
          caller: "caller-combo",
          name: "ComboFilter Match Expired",
          tokenPrefix: "inf_pat_cm02...0002",
          tokenHash: "hash-combo-expired",
          scopesJson: '["news:read"]',
          expiresAt: new Date(Date.now() - 86_400_000),
          createdAt: tiedDate,
          updatedAt: tiedDate,
        },
        {
          id: "tok-search-revoked",
          caller: "caller-combo",
          name: "ComboFilter Match Revoked",
          tokenPrefix: "inf_pat_cm03...0003",
          tokenHash: "hash-combo-revoked",
          scopesJson: '["news:read"]',
          revokedAt: new Date(),
          createdAt: tiedDate,
          updatedAt: tiedDate,
        },
      ],
    });
    const comboRes = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?status=active&search=ComboFilter&page=1&pageSize=10"),
    );
    expect(comboRes.status).toBe(200);
    const comboBody = await comboRes.json();
    expect(comboBody.pagination.total).toBe(1);
    expect(comboBody.tokens.map((t: { id: string }) => t.id)).toEqual(["tok-search-active"]);

    // Default (status=all) search excludes revoked tokens in SQL before pagination while keeping expired tokens visible
    const allComboRes = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?search=ComboFilter&page=1&pageSize=10"),
    );
    expect(allComboRes.status).toBe(200);
    const allComboBody = await allComboRes.json();
    expect(allComboBody.pagination.total).toBe(2);
    expect(allComboBody.tokens.map((t: { id: string }) => t.id).sort()).toEqual([
      "tok-search-active",
      "tok-search-expired",
    ]);

    // Deleting the sole item on page 2 (pageSize=1) clamps back to page 1 with accurate total
    const pageTwoBeforeDelete = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?search=ComboFilter&page=2&pageSize=1&sort=created_desc"),
    );
    expect(pageTwoBeforeDelete.status).toBe(200);
    const pageTwoBody = await pageTwoBeforeDelete.json();
    expect(pageTwoBody.pagination).toMatchObject({ page: 2, total: 2, totalPages: 2 });
    const lastPageTokenId = pageTwoBody.tokens[0].id as string;
    await revokeServiceAccessToken(lastPageTokenId);

    const clampedPageRes = await adminListTokens(
      new Request("http://localhost/api/admin/settings/access-tokens?search=ComboFilter&page=2&pageSize=1&sort=created_desc"),
    );
    expect(clampedPageRes.status).toBe(200);
    const clampedPageBody = await clampedPageRes.json();
    expect(clampedPageBody.pagination).toMatchObject({ page: 1, total: 1, totalPages: 1 });
    expect(clampedPageBody.tokens).toHaveLength(1);
    expect(clampedPageBody.tokens[0].id).not.toBe(lastPageTokenId);

    // 2. Large sources dataset (105 sources with identical timestamps) -> physical paging with stable sort
    const { plaintextToken: fullToken } = await createServiceAccessToken({
      caller: "synthetic-paging",
      name: "Paging Test",
      scopes: ["news:read", "daily:read", "quality:read", "sources:read"],
    });
    const authHeaders = { authorization: `Bearer ${fullToken}` };

    await prisma.source.createMany({
      data: Array.from({ length: 105 }, (_, idx) => ({
        id: `src-bulk-${String(idx).padStart(4, "0")}`,
        name: "Same Source Name",
        rssUrl: `https://bulk-${idx}.example/feed.xml`,
        siteUrl: `https://bulk-${idx}.example`,
        enabled: true,
        healthStatus: "healthy",
        createdAt: tiedDate,
        updatedAt: tiedDate,
      })),
    });

    const seenSourceIds = new Set<string>();
    for (let page = 1; page <= 3; page += 1) {
      const res = await botSourcesStatsGet(
        new Request(`http://localhost/api/bot/sources/stats?page=${page}&pageSize=40&sort=name_asc`, {
          headers: authHeaders,
        }),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination.total).toBe(105);
      for (const item of body.sources as Array<{ id: string }>) {
        expect(seenSourceIds.has(item.id)).toBe(false);
        seenSourceIds.add(item.id);
      }
    }
    expect(seenSourceIds.size).toBe(105);

    // 3. Large daily candidates dataset (120 candidates with tied relevance) -> physical paging with stable tie-breaking
    const bulkReport = await prisma.dailyReport.create({
      data: {
        date: "2026-06-20",
        timezone: "Asia/Shanghai",
        status: "published",
        title: "06-20 大样本日报",
        openingSummary: "摘要",
        closingThought: "结语",
        summaryJson: JSON.stringify({ headline: "大样本", blocks: [] }),
        renderedMarkdown: "# 大样本",
        inputHash: "hash-bulk",
        publishedAt: tiedDate,
        candidateSnapshot: JSON.stringify({
          candidates: Array.from({ length: 120 }, (_, i) => ({
            id: i + 1,
            title: `候选标题 ${i + 1}`,
          })),
          quality: {
            assessments: Array.from({ length: 120 }, (_, i) => ({
              candidateId: i + 1,
              relevanceScore: 80,
              isWorthReading: true,
              historyDecision: "new",
              suggestedBlockKey: "hot-topics",
            })),
          },
        }),
      },
    });
    await projectReport(bulkReport.date, true);

    const seenOrdinals = new Set<number>();
    for (let page = 1; page <= 3; page += 1) {
      const res = await botQualityCandidatesGet(
        new Request(
          `http://localhost/api/bot/quality/candidates?date=2026-06-20&sort=relevance_desc&page=${page}&pageSize=50`,
          { headers: authHeaders },
        ),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination.total).toBe(120);
      for (const item of body.items as Array<{ ordinal: number }>) {
        expect(seenOrdinals.has(item.ordinal)).toBe(false);
        seenOrdinals.add(item.ordinal);
      }
    }
    expect(seenOrdinals.size).toBe(120);

    // 4. Input boundary rejections
    const overTrend = await botQualityTrendGet(
      new Request("http://localhost/api/bot/quality/trend?days=181", { headers: authHeaders }),
    );
    expect(overTrend.status).toBe(400);

    const invertedTrend = await botQualityTrendGet(
      new Request("http://localhost/api/bot/quality/trend?from=2026-06-30&to=2026-06-20", { headers: authHeaders }),
    );
    expect(invertedTrend.status).toBe(400);

    const overNewsSpan = await botNewsGet(
      new Request("http://localhost/api/bot/news?start=2024-01-01&end=2026-06-30", { headers: authHeaders }),
    );
    expect(overNewsSpan.status).toBe(400);

    const overPageSize = await botNewsGet(
      new Request("http://localhost/api/bot/news?pageSize=51", { headers: authHeaders }),
    );
    expect(overPageSize.status).toBe(400);

    const invalidDate = await botDailyReportGet(
      new Request("http://localhost/api/bot/daily-report?date=2026-02-30", { headers: authHeaders }),
    );
    expect(invalidDate.status).toBe(400);

    const conflictingCandidateFilter = await botQualityCandidatesGet(
      new Request("http://localhost/api/bot/quality/candidates?date=2026-06-20&review=true&cited=true", {
        headers: authHeaders,
      }),
    );
    expect(conflictingCandidateFilter.status).toBe(400);

    const missingTimelineId = await botEventTimelineGet(
      new Request("http://localhost/api/bot/events/timeline", { headers: authHeaders }),
    );
    expect(missingTimelineId.status).toBe(400);

    // Revoke token directly and ensure immediate rejection
    const tokenRecord = await prisma.serviceAccessToken.findUniqueOrThrow({
      where: { tokenHash: hashServiceAccessToken(fullToken) },
    });
    await revokeServiceAccessToken(tokenRecord.id);
    const revokedNow = await botSourcesStatsGet(
      new Request("http://localhost/api/bot/sources/stats", { headers: authHeaders }),
    );
    expect(revokedNow.status).toBe(401);
  });
});
