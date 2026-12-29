export const SERVICE_ACCESS_SCOPES = [
  "news:read",
  "daily:read",
  "quality:read",
  "sources:read",
  "pipeline:summary:read",
] as const;

export type ServiceAccessScope = (typeof SERVICE_ACCESS_SCOPES)[number];

export type ServiceAccessScopeMeta = {
  scope: ServiceAccessScope;
  label: string;
  description: string;
  tools: readonly McpReadToolName[];
};

export const MCP_READ_TOOL_NAMES = [
  "search_news",
  "get_briefing",
  "get_daily_report",
  "get_daily_quality",
  "list_daily_candidates",
  "get_quality_trend",
  "get_source_stats",
  "get_event_timeline",
  "get_pipeline_summary",
] as const;

export type McpReadToolName = (typeof MCP_READ_TOOL_NAMES)[number];

export const MCP_TOOL_REQUIRED_SCOPE: Record<McpReadToolName, ServiceAccessScope> = {
  search_news: "news:read",
  get_briefing: "news:read",
  get_event_timeline: "news:read",
  get_daily_report: "daily:read",
  get_daily_quality: "quality:read",
  list_daily_candidates: "quality:read",
  get_quality_trend: "quality:read",
  get_source_stats: "sources:read",
  get_pipeline_summary: "pipeline:summary:read",
};

export const SERVICE_ACCESS_SCOPE_CATALOG: readonly ServiceAccessScopeMeta[] = [
  {
    scope: "news:read",
    label: "资讯只读",
    description: "检索公开资讯、读取每日速览与事件时间线",
    tools: ["search_news", "get_briefing", "get_event_timeline"],
  },
  {
    scope: "daily:read",
    label: "日报只读",
    description: "读取已刊 AI 日报结构化正文与来源",
    tools: ["get_daily_report"],
  },
  {
    scope: "quality:read",
    label: "质量只读",
    description: "读取已刊日报单日质量、候选（含跨日）与趋势",
    tools: ["get_daily_quality", "list_daily_candidates", "get_quality_trend"],
  },
  {
    scope: "sources:read",
    label: "信源只读",
    description: "读取启用信源的健康状态与活跃统计",
    tools: ["get_source_stats"],
  },
  {
    scope: "pipeline:summary:read",
    label: "流水线汇总只读",
    description: "读取运行健康、业务流水与当前积压的脱敏统计",
    tools: ["get_pipeline_summary"],
  },
] as const;

const SCOPE_SET = new Set<string>(SERVICE_ACCESS_SCOPES);

export function isServiceAccessScope(value: unknown): value is ServiceAccessScope {
  return typeof value === "string" && SCOPE_SET.has(value);
}

export function normalizeServiceAccessScopes(values: readonly unknown[]): ServiceAccessScope[] {
  const seen = new Set<ServiceAccessScope>();
  for (const value of values) {
    if (isServiceAccessScope(value)) {
      seen.add(value);
    }
  }
  return SERVICE_ACCESS_SCOPES.filter((scope) => seen.has(scope));
}

export function parseStoredServiceAccessScopes(scopesJson: string): ServiceAccessScope[] {
  try {
    const parsed = JSON.parse(scopesJson) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return normalizeServiceAccessScopes(parsed);
  } catch {
    return [];
  }
}

export function getAuthorizedMcpTools(scopes: readonly ServiceAccessScope[]): McpReadToolName[] {
  const granted = new Set<ServiceAccessScope>(scopes);
  return MCP_READ_TOOL_NAMES.filter((toolName) => granted.has(MCP_TOOL_REQUIRED_SCOPE[toolName]));
}
