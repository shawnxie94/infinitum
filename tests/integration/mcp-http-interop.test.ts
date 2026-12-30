import http from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as botBriefingGet } from "@/app/api/bot/briefing/route";
import { GET as botDigestGet } from "@/app/api/bot/digest/route";
import { GET as botDailyReportGet } from "@/app/api/bot/daily-report/route";
import { GET as botEventTimelineGet } from "@/app/api/bot/events/timeline/route";
import { GET as botNewsGet } from "@/app/api/bot/news/route";
import { GET as botQualityCandidatesGet } from "@/app/api/bot/quality/candidates/route";
import { GET as botQualityDailyGet } from "@/app/api/bot/quality/daily/route";
import { GET as botQualityTrendGet } from "@/app/api/bot/quality/trend/route";
import { GET as botSourcesStatsGet } from "@/app/api/bot/sources/stats/route";
import { DELETE as mcpDelete, GET as mcpGet, POST as mcpPost } from "@/app/mcp/route";
import { invalidateDailyReportCache } from "@/lib/daily-report/cache";
import { projectReport } from "@/lib/daily-report/quality-store";
import { prisma } from "@/lib/db";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { invalidateFeedCache } from "@/lib/feed/cache";
import { createServiceAccessToken, revokeServiceAccessToken } from "@/lib/service-access/tokens";
import { updateEventBriefingConfig } from "@/lib/settings/service";

async function readNodeRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function sendWebResponse(res: http.ServerResponse, webResponse: Response) {
  res.statusCode = webResponse.status;
  webResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const body = Buffer.from(await webResponse.arrayBuffer());
  res.end(body);
}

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

async function seedFixtureData() {
  const group = await prisma.sourceGroup.create({
    data: { id: "mcp-grp", name: "MCP 测试组", sortOrder: 0 },
  });
  await updateEventBriefingConfig({
    minRankScore: 0,
    channels: [
      { id: "important", name: "重点事件", sourceGroupIds: [group.id], enabled: true, sortOrder: 0, dailyReportMinQuota: 50 },
    ],
  });

  const source = await prisma.source.create({
    data: {
      id: "mcp-src-1",
      name: "MCP News Source",
      rssUrl: "https://internal-secret.mcp.example/feed.xml",
      siteUrl: "https://mcp-news.example",
      groupId: group.id,
      enabled: true,
      healthStatus: "healthy",
      isPrimary: true,
      weight: 140,
    },
  });

  const cluster = await prisma.contentCluster.create({
    data: {
      id: "mcp-cluster-1",
      title: "MCP 协议互操作发布",
      summary: "MCP 工具层实现发布。",
      score: 94,
      displayQualityScore: 94,
      itemCount: 1,
      status: "active",
      latestPublishedAt: new Date("2026-06-30T08:00:00.000Z"),
      fingerprint: "mcp-fp-1",
      eventType: "product_release",
    },
  });

  const followUpCluster = await prisma.contentCluster.create({
    data: {
      id: "mcp-cluster-2",
      title: "MCP 客户端生态跟进",
      summary: "后续客户端支持更新。",
      score: 86,
      displayQualityScore: 86,
      itemCount: 1,
      status: "active",
      latestPublishedAt: new Date("2026-07-01T08:00:00.000Z"),
      fingerprint: "mcp-fp-2",
      eventType: "industry_news",
    },
  });

  await prisma.item.createMany({
    data: [
      {
        id: "mcp-item-1",
        sourceId: source.id,
        clusterId: cluster.id,
        originalUrl: "https://mcp-news.example/article-1",
        canonicalUrl: "https://mcp-news.example/article-1",
        urlHash: "mcp-hash-1",
        originalTitle: "MCP 协议互操作发布",
        summaryText: "MCP 工具层实现发布摘要。",
        qualityScore: 94,
        eventType: "product_release",
        publishedAt: new Date("2026-06-30T08:00:00.000Z"),
        publishedAtKnown: true,
        createdAt: new Date("2026-06-30T08:05:00.000Z"),
        status: "processed",
        moderationStatus: "allowed",
      },
      {
        id: "mcp-item-2",
        sourceId: source.id,
        clusterId: followUpCluster.id,
        originalUrl: "https://mcp-news.example/article-2",
        canonicalUrl: "https://mcp-news.example/article-2",
        urlHash: "mcp-hash-2",
        originalTitle: "MCP 客户端生态跟进",
        summaryText: "后续客户端支持摘要。",
        qualityScore: 86,
        eventType: "industry_news",
        publishedAt: new Date("2026-07-01T08:00:00.000Z"),
        publishedAtKnown: true,
        createdAt: new Date("2026-07-01T08:05:00.000Z"),
        status: "processed",
        moderationStatus: "allowed",
      },
    ],
  });

  await prisma.clusterDecision.create({
    data: {
      id: "mcp-dec-1",
      kind: "cluster_pair",
      source: "llm",
      relation: "follow_up",
      leftClusterId: cluster.id,
      rightClusterId: followUpCluster.id,
      pairKey: "mcp-pair-1",
      inputHash: "mcp-in-1",
    },
  });

  const report = await prisma.dailyReport.create({
    data: {
      date: "2026-06-30",
      timezone: "Asia/Shanghai",
      status: "published",
      title: "06-30日报 | MCP 发布",
      openingSummary: "MCP 协议互操作发布成为今日核心事件。",
      closingThought: "结语观察。",
      summaryJson: JSON.stringify({
        headline: "MCP 发布",
        blocks: [
          { type: "text", title: "摘要", body: "MCP 协议互操作发布成为今日核心事件。" },
          {
            type: "section",
            blockKey: "hot-topics",
            title: "热点事件",
            items: [
              {
                title: "MCP 协议互操作发布",
                body: "工具层上线。",
                sourceIds: [1],
              },
            ],
          },
        ],
      }),
      renderedMarkdown: "# 06-30日报 | MCP 发布",
      inputHash: "mcp-report-hash",
      publishedAt: new Date("2026-06-30T10:00:00.000Z"),
      candidateSnapshot: JSON.stringify({
        candidates: [
          {
            id: 1,
            itemId: "mcp-item-1",
            clusterId: cluster.id,
            title: "MCP 协议互操作发布",
            sourceName: "MCP News Source",
            candidateScore: 94,
            sourceCount: 1,
            itemCount: 1,
          },
          {
            id: 2,
            itemId: "mcp-item-2",
            clusterId: followUpCluster.id,
            title: "MCP 客户端跨日跟进候选",
            sourceName: "MCP News Source",
            candidateScore: 90,
            sourceCount: 1,
            itemCount: 1,
          },
        ],
        quality: {
          assessments: [
            { candidateId: 1, relevanceScore: 95, isWorthReading: true, historyDecision: "new", suggestedBlockKey: "hot-topics" },
            { candidateId: 2, relevanceScore: 91, isWorthReading: true, historyDecision: "follow_up", suggestedBlockKey: "hot-topics", matchedRecentTopicTitle: "昨日 MCP 预告" },
          ],
        },
      }),
      sources: {
        create: [
          {
            sourceNumber: 1,
            sourceKey: "cluster:mcp-cluster-1",
            clusterId: cluster.id,
            itemId: "mcp-item-1",
            sourceName: "MCP News Source",
            title: "MCP 协议互操作发布",
            url: "https://mcp-news.example/article-1",
            sectionName: "热点事件",
            topic: "MCP 协议互操作发布",
          },
        ],
      },
    },
  });
  await projectReport(report.date, true);
}

describe("MCP Streamable HTTP Real SDK Interoperability", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", baseUrl);
        const body =
          req.method && !["GET", "HEAD"].includes(req.method)
            ? await readNodeRequestBody(req)
            : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, v);
          }
        }
        const webReq = new Request(url.toString(), {
          method: req.method,
          headers,
          body: body && body.length > 0 ? new Uint8Array(body) : undefined,
        });

        let webRes: Response;
        if (url.pathname === "/mcp") {
          if (req.method === "POST") webRes = await mcpPost(webReq);
          else if (req.method === "GET") webRes = await mcpGet(webReq);
          else if (req.method === "DELETE") webRes = await mcpDelete(webReq);
          else webRes = new Response("Method Not Allowed", { status: 405 });
        } else if (url.pathname === "/api/bot/news") {
          webRes = await botNewsGet(webReq);
        } else if (url.pathname === "/api/bot/briefing") {
          webRes = await botBriefingGet(webReq);
        } else if (url.pathname === "/api/bot/daily-report") {
          webRes = await botDailyReportGet(webReq);
        } else if (url.pathname === "/api/bot/digest") {
          webRes = await botDigestGet(webReq);
        } else if (url.pathname === "/api/bot/quality/daily") {
          webRes = await botQualityDailyGet(webReq);
        } else if (url.pathname === "/api/bot/quality/candidates") {
          webRes = await botQualityCandidatesGet(webReq);
        } else if (url.pathname === "/api/bot/quality/trend") {
          webRes = await botQualityTrendGet(webReq);
        } else if (url.pathname === "/api/bot/sources/stats") {
          webRes = await botSourcesStatsGet(webReq);
        } else if (url.pathname === "/api/bot/events/timeline") {
          webRes = await botEventTimelineGet(webReq);
        } else {
          webRes = new Response("Not Found", { status: 404 });
        }

        await sendWebResponse(res, webRes);
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv("SITE_URL", "https://infinitum.example.com");
    invalidateDailyReportCache();
    invalidateEventBriefingCache();
    invalidateFeedCache();
    await resetDb();
    await seedFixtureData();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function createSdkClient(token: string) {
    const client = new Client({ name: "synthetic-mcp-sdk-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });
    return { client, transport };
  }

  const publicExclusions = [
    {
      title: "Z 已报道", excludedReason: "重复", matchedRecentDate: "2026-06-29",
      matchedRecentTitle: "前日报道", clusterId: "cluster-z", isFollowUp: true,
      newItemCountOnDate: 3, newSourceCountOnDate: 2,
    },
    {
      title: "A 已报道", excludedReason: "无新增", matchedRecentDate: null,
      matchedRecentTitle: null, clusterId: null, isFollowUp: false,
      newItemCountOnDate: 0, newSourceCountOnDate: 0,
    },
  ];

  it.each([
    { state: "published", exists: true, expected: publicExclusions },
    { state: "empty", exists: true, expected: [] },
    { state: "draft", exists: false, expected: [] },
    { state: "missing", exists: false, expected: [] },
  ])("matches anonymous digest exclusions across MCP and REST for $state reports", async ({ state, exists, expected }) => {
    const date = state === "missing" ? "2026-06-28" : "2026-06-30";
    if (state !== "missing") {
      await prisma.dailyReport.update({
        where: { date_timezone: { date, timezone: "Asia/Shanghai" } },
        data: {
          status: state === "draft" ? "draft" : "published",
          publishedAt: state === "draft" ? null : undefined,
          candidateSnapshot: JSON.stringify({
            excludedRecentDuplicates: state === "empty" ? [] : [
              { ...publicExclusions[0], id: 5, itemId: "private", candidateScore: 96 },
              null, "invalid", { title: "缺少原因" }, { title: 1, excludedReason: "非法标题" },
              { title: "A 已报道", excludedReason: "无新增", usage: { totalTokens: 42 } },
            ],
          }),
        },
      });
      invalidateDailyReportCache();
    }
    const { plaintextToken } = await createServiceAccessToken({ caller: "daily", name: "daily", scopes: ["daily:read"] });
    const { client, transport } = createSdkClient(plaintextToken);
    await client.connect(transport);
    try {
      for (const includeMarkdown of [true, false]) {
        const query = `date=${date}&includeMarkdown=${includeMarkdown}`;
        const digest = await fetch(`${baseUrl}/api/bot/digest?${query}`);
        expect(digest.status).toBe(200);
        const { dailyReport } = await digest.json();
        expect(dailyReport.excludedRecentDuplicates).toEqual(expected);
        const rest = await fetch(`${baseUrl}/api/bot/daily-report?${query}`, {
          headers: { Authorization: `Bearer ${plaintextToken}` },
        });
        expect(rest.status).toBe(200);
        const body = await rest.json();
        expect(body.exists).toBe(exists);
        expect(body.renderedMarkdown).toEqual(exists && includeMarkdown ? expect.any(String) : null);
        expect(body.excludedRecentDuplicates).toEqual(dailyReport.excludedRecentDuplicates);
        const result = await client.callTool({ name: "get_daily_report", arguments: { date, includeMarkdown } });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual(body);
      }
    } finally {
      await client.close();
    }
  });

  it("exposes just the read-only pipeline summary for its dedicated scope", async () => {
    const { plaintextToken } = await createServiceAccessToken({
      caller: "pipeline", name: "pipeline", scopes: ["pipeline:summary:read"],
    });
    const { client, transport } = createSdkClient(plaintextToken);
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["get_pipeline_summary"]);
      expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      const result = await client.callTool({ name: tools[0].name, arguments: { start: "2024-02-29", end: "2024-02-29", groupBy: "day" } });
      expect(result.structuredContent).toMatchObject({ dayCount: 1, buckets: [{ date: "2024-02-29" }] });
      expect((await client.callTool({ name: tools[0].name, arguments: { start: "2024-02-29", end: "2024-02-28" } })).isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("negotiates protocol via real MCP SDK, discovers scope-filtered tools, invokes all 8 tools, and matches Protected Bot REST payloads", async () => {
    const { plaintextToken: fullToken } = await createServiceAccessToken({
      caller: "synthetic-mcp-full",
      name: "Full MCP Client",
      scopes: ["news:read", "daily:read", "quality:read", "sources:read"],
    });

    const { client, transport } = createSdkClient(fullToken);
    await client.connect(transport);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "get_briefing",
        "get_daily_quality",
        "get_daily_report",
        "get_event_timeline",
        "get_quality_trend",
        "get_source_stats",
        "list_daily_candidates",
        "search_news",
      ]);
      for (const tool of listed.tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }

      const restHeaders = { Authorization: `Bearer ${fullToken}` };

      // 1. search_news vs /api/bot/news
      const newsMcp = await client.callTool({
        name: "search_news",
        arguments: { query: "MCP", range: "all", page: 1, pageSize: 10 },
      });
      const newsRest = await (await fetch(`${baseUrl}/api/bot/news?query=MCP&range=all&page=1&pageSize=10`, { headers: restHeaders })).json();
      expect(newsMcp.isError).not.toBe(true);
      expect(newsMcp.structuredContent).toEqual(newsRest);

      // 2. get_briefing vs /api/bot/briefing
      const briefingMcp = await client.callTool({
        name: "get_briefing",
        arguments: { date: "2026-06-30", limit: 10 },
      });
      const briefingRest = await (await fetch(`${baseUrl}/api/bot/briefing?date=2026-06-30&limit=10`, { headers: restHeaders })).json();
      expect(briefingMcp.isError).not.toBe(true);
      expect((briefingMcp.structuredContent as Record<string, unknown>).channels).toEqual(briefingRest.channels);

      // 3. get_daily_report vs /api/bot/daily-report
      const dailyMcp = await client.callTool({
        name: "get_daily_report",
        arguments: { date: "2026-06-30", includeMarkdown: true },
      });
      const dailyRest = await (await fetch(`${baseUrl}/api/bot/daily-report?date=2026-06-30&includeMarkdown=true`, { headers: restHeaders })).json();
      expect(dailyMcp.isError).not.toBe(true);
      expect(dailyMcp.structuredContent).toEqual(dailyRest);

      // 4. get_daily_quality vs /api/bot/quality/daily
      const qualityMcp = await client.callTool({
        name: "get_daily_quality",
        arguments: { date: "2026-06-30" },
      });
      const qualityRest = await (await fetch(`${baseUrl}/api/bot/quality/daily?date=2026-06-30`, { headers: restHeaders })).json();
      expect(qualityMcp.isError).not.toBe(true);
      expect(qualityMcp.structuredContent).toEqual(qualityRest);

      // 5. list_daily_candidates (including cross_day) vs /api/bot/quality/candidates
      const candMcp = await client.callTool({
        name: "list_daily_candidates",
        arguments: { date: "2026-06-30", scope: "cross_day", page: 1, pageSize: 20 },
      });
      const candRest = await (
        await fetch(`${baseUrl}/api/bot/quality/candidates?date=2026-06-30&scope=cross_day&page=1&pageSize=20`, { headers: restHeaders })
      ).json();
      expect(candMcp.isError).not.toBe(true);
      expect(candMcp.structuredContent).toEqual(candRest);

      // 6. get_quality_trend vs /api/bot/quality/trend
      const trendMcp = await client.callTool({
        name: "get_quality_trend",
        arguments: { from: "2026-06-29", to: "2026-06-30" },
      });
      const trendRest = await (await fetch(`${baseUrl}/api/bot/quality/trend?from=2026-06-29&to=2026-06-30`, { headers: restHeaders })).json();
      expect(trendMcp.isError).not.toBe(true);
      expect(trendMcp.structuredContent).toEqual(trendRest);

      // 7. get_source_stats vs /api/bot/sources/stats (ignore generatedAt ms delta)
      const sourceMcp = await client.callTool({
        name: "get_source_stats",
        arguments: { sort: "name_asc", page: 1, pageSize: 20 },
      });
      const sourceRest = await (await fetch(`${baseUrl}/api/bot/sources/stats?sort=name_asc&page=1&pageSize=20`, { headers: restHeaders })).json();
      expect(sourceMcp.isError).not.toBe(true);
      const sourceMcpObj = sourceMcp.structuredContent as Record<string, unknown>;
      expect(sourceMcpObj.summary).toEqual(sourceRest.summary);
      expect(sourceMcpObj.sources).toEqual(sourceRest.sources);
      expect(JSON.stringify(sourceMcpObj)).not.toContain("internal-secret.mcp.example");

      // 8. get_event_timeline vs /api/bot/events/timeline
      const timelineMcp = await client.callTool({
        name: "get_event_timeline",
        arguments: { clusterId: "mcp-cluster-1", order: "asc" },
      });
      const timelineRest = await (await fetch(`${baseUrl}/api/bot/events/timeline?clusterId=mcp-cluster-1&order=asc`, { headers: restHeaders })).json();
      expect(timelineMcp.isError).not.toBe(true);
      expect(timelineMcp.structuredContent).toEqual(timelineRest);
    } finally {
      await client.close();
    }
  });

  it("enforces scope discovery, cross-identity isolation, mid-session revocation, Origin checks, and input validation", async () => {
    const { plaintextToken: qualityOnlyToken, token: qualityRecord } = await createServiceAccessToken({
      caller: "synthetic-quality-caller",
      name: "Quality Only",
      scopes: ["quality:read"],
    });
    const { plaintextToken: sourcesOnlyToken } = await createServiceAccessToken({
      caller: "synthetic-sources-caller",
      name: "Sources Only",
      scopes: ["sources:read"],
    });
    const { plaintextToken: expiredToken } = await createServiceAccessToken(
      {
        caller: "synthetic-expired-mcp",
        name: "Expired",
        scopes: ["news:read"],
        expiresInDays: 1,
      },
      new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    );

    // HTTP level security checks: missing auth (401), expired auth (401), query token (400), cross-site Origin (403)
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("cache-control")).toBe("private, no-store, max-age=0");

    const expiredRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${expiredToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(expiredRes.status).toBe(401);

    const queryTokenRes = await fetch(`${baseUrl}/mcp?access_token=${encodeURIComponent(qualityOnlyToken)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${qualityOnlyToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(queryTokenRes.status).toBe(400);

    const evilOriginRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Origin: "https://evil-attacker.example",
        Authorization: `Bearer ${qualityOnlyToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(evilOriginRes.status).toBe(403);

    // Connect two concurrent SDK clients with distinct scopes (cross-identity isolation)
    const qualityClientPair = createSdkClient(qualityOnlyToken);
    const sourcesClientPair = createSdkClient(sourcesOnlyToken);
    await Promise.all([
      qualityClientPair.client.connect(qualityClientPair.transport),
      sourcesClientPair.client.connect(sourcesClientPair.transport),
    ]);

    try {
      const [qualityTools, sourcesTools] = await Promise.all([
        qualityClientPair.client.listTools(),
        sourcesClientPair.client.listTools(),
      ]);

      expect(qualityTools.tools.map((t) => t.name).sort()).toEqual([
        "get_daily_quality",
        "get_quality_trend",
        "list_daily_candidates",
      ]);
      expect(sourcesTools.tools.map((t) => t.name)).toEqual(["get_source_stats"]);

      // Direct invocation of unauthorized tool is rejected (not registered for caller's scope)
      const deniedDaily = await qualityClientPair.client.callTool({ name: "get_daily_report", arguments: {} });
      expect(deniedDaily.isError).toBe(true);
      expect(JSON.stringify(deniedDaily)).toContain("not found");

      const unauthToolA = await qualityClientPair.client.callTool({ name: "get_source_stats", arguments: {} });
      expect(unauthToolA.isError).toBe(true);
      expect(JSON.stringify(unauthToolA)).toContain("not found");

      const unauthToolB = await sourcesClientPair.client.callTool({ name: "get_daily_quality", arguments: {} });
      expect(unauthToolB.isError).toBe(true);
      expect(JSON.stringify(unauthToolB)).toContain("not found");

      // Input boundary rejection inside MCP tool call
      const badTrendCall = await qualityClientPair.client.callTool({
        name: "get_quality_trend",
        arguments: { from: "2026-07-10", to: "2026-07-01" },
      });
      expect(badTrendCall.isError).toBe(true);

      // Valid call succeeds before revocation
      const beforeRevoke = await qualityClientPair.client.callTool({
        name: "get_daily_quality",
        arguments: { date: "2026-06-30" },
      });
      expect(beforeRevoke.isError).not.toBe(true);

      // Revoke quality client token mid-session; next call fails immediately while sources client stays unaffected
      await revokeServiceAccessToken(qualityRecord.id);

      await expect(
        qualityClientPair.client.callTool({
          name: "get_daily_quality",
          arguments: { date: "2026-06-30" },
        }),
      ).rejects.toThrow();

      const otherIdentityStillWorks = await sourcesClientPair.client.callTool({
        name: "get_source_stats",
        arguments: {},
      });
      expect(otherIdentityStillWorks.isError).not.toBe(true);
    } finally {
      await qualityClientPair.client.close();
      await sourcesClientPair.client.close();
    }
  });
});
