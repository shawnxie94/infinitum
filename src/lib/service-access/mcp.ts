import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ErrorCode, McpError, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  getPipelineSummaryForService,
  getPipelineSummaryInputSchema,
  getBriefingForService,
  getBriefingInputSchema,
  getDailyQualityForService,
  getDailyQualityInputSchema,
  getDailyReportForService,
  getDailyReportInputSchema,
  getEventTimelineForService,
  getQualityTrendForService,
  getQualityTrendInputSchema,
  getSourceStatsForService,
  getSourceStatsInputSchema,
  listDailyCandidatesForService,
  listDailyCandidatesInputSchema,
  searchNewsForService,
  searchNewsInputSchema,
  ServiceQueryError,
} from "@/lib/service-access/queries";
import {
  MCP_TOOL_REQUIRED_SCOPE,
  type McpReadToolName,
  type ServiceAccessScope,
} from "@/lib/service-access/scopes";
import {
  verifyServiceAccessToken,
  type VerifiedServiceAccessPrincipal,
} from "@/lib/service-access/tokens";

const READ_ONLY_TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const eventTimelineToolInputSchema = z.object({
  clusterId: z.string().trim().min(1).max(64).optional().describe("事件簇 ID（与 itemId 二选一或同时提供，优先按事件簇查询）"),
  itemId: z.string().trim().min(1).max(64).optional().describe("公开文章条目 ID（若归属活跃事件簇将自动解析对应事件簇）"),
  order: z.enum(["asc", "desc"]).default("asc").describe("按时间排序方向：asc 升序（默认）或 desc 降序"),
  page: z.number().int().min(1).max(1000).default(1).describe("页码（从 1 开始）"),
  pageSize: z.number().int().min(1).max(100).default(50).describe("每页条数（1-100）"),
});

function formatToolSuccess<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
  };
}

function formatToolError(message: string, code: string) {
  const payload = { error: message, code };
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
  };
}

async function assertCallAuthorized(
  bearerToken: string,
  requiredScope: ServiceAccessScope,
) {
  const check = await verifyServiceAccessToken(bearerToken, {
    requiredScope,
    recordUsage: true,
  });

  if (!check.ok) {
    if (check.status === 403) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Forbidden: access token lacks required scope "${requiredScope}".`,
      );
    }
    throw new McpError(
      ErrorCode.InvalidRequest,
      "Unauthorized: access token is invalid, expired, or revoked.",
    );
  }

  return check.principal;
}

export function createAuthorizedMcpServer(context: {
  principal: VerifiedServiceAccessPrincipal;
  bearerToken: string;
  siteOrigin: string;
}) {
  const grantedScopes = new Set<ServiceAccessScope>(context.principal.scopes);
  const server = new McpServer(
    {
      name: "infinitum-read-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
      maxToolInputElements: 200,
    },
  );

  const canUse = (toolName: McpReadToolName) => grantedScopes.has(MCP_TOOL_REQUIRED_SCOPE[toolName]);

  const wrapReadTool = async <T extends Record<string, unknown>>(
    toolName: McpReadToolName,
    run: () => Promise<T>,
  ) => {
    await assertCallAuthorized(context.bearerToken, MCP_TOOL_REQUIRED_SCOPE[toolName]);
    try {
      const data = await run();
      return formatToolSuccess(data);
    } catch (error) {
      if (error instanceof McpError) {
        throw error;
      }
      if (error instanceof ServiceQueryError) {
        return formatToolError(error.message, error.code);
      }
      return formatToolError("查询执行失败，请稍后重试。", "internal_error");
    }
  };

  if (canUse("search_news")) {
    server.registerTool(
      "search_news",
      {
        title: "检索公开资讯流",
        description:
          "按关键词、入库时间范围、原文发布时间、分组、信源和类型检索 Infinitum 公开资讯（含事件簇与单条，物理分页，只读）。",
        inputSchema: searchNewsInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("search_news", () =>
          searchNewsForService(args, { siteOrigin: context.siteOrigin }),
        ),
    );
  }

  if (canUse("get_briefing")) {
    server.registerTool(
      "get_briefing",
      {
        title: "获取每日事件速览",
        description:
          "按上海日期与频道获取 Infinitum 每日排序事件速览，含当日新增来源/条目统计与原文独立链接证据（只读）。",
        inputSchema: getBriefingInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("get_briefing", () =>
          getBriefingForService(args, { siteOrigin: context.siteOrigin }),
        ),
    );
  }

  if (canUse("get_daily_report")) {
    server.registerTool(
      "get_daily_report",
      {
        title: "获取已刊 AI 日报",
        description:
          "按上海日期（省略时返回最近一期已刊）获取已刊 AI 日报的结构化分节、引用来源与可选 Markdown；不返回草稿或失败稿件（只读）。",
        inputSchema: getDailyReportInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("get_daily_report", () =>
          getDailyReportForService(args, { siteOrigin: context.siteOrigin }),
        ),
    );
  }

  if (canUse("get_daily_quality")) {
    server.registerTool(
      "get_daily_quality",
      {
        title: "获取已刊日报单日质量",
        description:
          "获取指定上海日期（省略时取最近已刊日）当前已刊版本的选稿漏斗、分栏统计、去向分布及带分子/分母的覆盖率指标；未追踪与未知显式区分于零（只读）。",
        inputSchema: getDailyQualityInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("get_daily_quality", () => getDailyQualityForService(args)),
    );
  }

  if (canUse("list_daily_candidates")) {
    server.registerTool(
      "list_daily_candidates",
      {
        title: "分页查询已刊日报候选（含跨日）",
        description:
          "按当前已刊版本分页查询日报候选及其阶段去向、引用状态、跨日关联和必要证据，支持按跨日/高分未选/前十未选/热点未选/阶段/标题筛选与稳定排序（只读）。",
        inputSchema: listDailyCandidatesInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("list_daily_candidates", () => listDailyCandidatesForService(args)),
    );
  }

  if (canUse("get_quality_trend")) {
    server.registerTool(
      "get_quality_trend",
      {
        title: "获取已刊日报质量趋势",
        description:
          "按日期窗口（最多 180 天）聚合已刊日报质量指标，返回区间累计分子/分母、已知天数、未追踪天数与逐日点位（只读）。",
        inputSchema: getQualityTrendInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("get_quality_trend", () => getQualityTrendForService(args)),
    );
  }

  if (canUse("get_source_stats")) {
    server.registerTool(
      "get_source_stats",
      {
        title: "获取信源健康与活跃统计",
        description:
          "按健康状态、活跃分桶、分组与关键词分页查询已启用信源的抓取与入库统计，未入库信源的停更天数显式返回 null（只读）。",
        inputSchema: getSourceStatsInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("get_source_stats", () => getSourceStatsForService(args)),
    );
  }

  if (canUse("get_pipeline_summary")) {
    server.registerTool(
      "get_pipeline_summary",
      {
        title: "流水线汇总",
        description: "查询连续 1–31 个已结束上海自然日的运行和业务统计，附当前积压快照。",
        inputSchema: getPipelineSummaryInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) => wrapReadTool("get_pipeline_summary", () => getPipelineSummaryForService(args)),
    );
  }

  if (canUse("get_event_timeline")) {
    server.registerTool(
      "get_event_timeline",
      {
        title: "获取事件簇时间线与可证实关联",
        description:
          "按事件簇 ID 或公开文章 ID 查询活跃事件簇的成员文章时间线（区分已知发布时间与入库时间），以及数据库中可证实的 follow_up 进展关联和已刊日报引用记录（只读）。",
        inputSchema: eventTimelineToolInputSchema,
        annotations: READ_ONLY_TOOL_ANNOTATIONS,
      },
      async (args) =>
        wrapReadTool("get_event_timeline", () =>
          getEventTimelineForService(args, { siteOrigin: context.siteOrigin }),
        ),
    );
  }

  return server;
}

export async function handleStatelessMcpPostRequest(
  request: Request,
  context: {
    principal: VerifiedServiceAccessPrincipal;
    bearerToken: string;
    siteOrigin: string;
  },
): Promise<Response> {
  const server = createAuthorizedMcpServer(context);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 256 * 1024, // 256 KiB cap for read-only JSON-RPC payloads
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
