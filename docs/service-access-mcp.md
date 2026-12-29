# Infinitum 服务访问令牌与只读 MCP 接入指南（第一期）

本文档说明 Infinitum 统一服务访问令牌、受保护的 Bot 只读 REST 接口以及 `/mcp` Streamable HTTP 只读工具层的鉴权方式、能力范围、客户端配置示例与已知局限。

## 1. 安全边界与凭据隔离

- **管理员凭据与服务凭据完全隔离**：服务访问令牌仅可用于受保护的只读 REST 接口（`/api/bot/*`）和 `/mcp` 端点，**不能**登录 `/login`、**不能**调用 `/api/admin/*` 管理接口、**不能**读取草稿或后台敏感配置，也**不能**触发任何写入或任务操作。
- **既有公开接口兼容**：原有匿名公开接口（`/api/feed`、`/api/daily`、`/api/bot/digest` 等）行为保持不变。
- **令牌存储与展示**：令牌由 CSPRNG 生成 256-bit 高熵随机串（前缀 `inf_pat_`），数据库仅保存不可逆 SHA-256 摘要及脱敏前后缀标识；明文仅在创建时一次性返回，关闭弹窗后无法再次查看。
- **禁止明文泄露**：令牌**必须**通过 `Authorization: Bearer <TOKEN>` 请求头传递，禁止放在 URL 查询参数（服务端会直接拒绝 `400`）、日志、仓库、工单或未打码截图中。
- **禁止共享缓存**：所有令牌管理接口、受保护的 Bot 只读 REST 和 `/mcp` 响应均强制返回 `Cache-Control: private, no-store, max-age=0` 与 `Vary: Authorization, Origin`（或 `Vary: Cookie`）。

## 2. 创建与删除令牌

登录管理后台，进入 **设置 → 访问令牌**（`/admin?tab=settings&section=access-tokens`）：

1. 点击 **+ 新建令牌**，填写调用方标识（如 `report-reader`、`mcp-client`）与可选名称。
2. 按最小权限原则勾选所需的只读作用域（scope）：

| Scope | 说明 | 允许的 MCP 工具 | 允许的受保护 REST 接口 |
| --- | --- | --- | --- |
| `news:read` | 资讯、速览与事件时间线只读 | `search_news`、`get_briefing`、`get_event_timeline` | `GET /api/bot/news`、`GET /api/bot/briefing`、`GET /api/bot/events/timeline` |
| `daily:read` | 已刊 AI 日报只读 | `get_daily_report` | `GET /api/bot/daily-report` |
| `quality:read` | 已刊日报质量、候选（含跨日）与趋势只读 | `get_daily_quality`、`list_daily_candidates`、`get_quality_trend` | `GET /api/bot/quality/daily`、`GET /api/bot/quality/candidates`、`GET /api/bot/quality/trend` |
| `sources:read` | 启用信源健康与活跃统计只读 | `get_source_stats` | `GET /api/bot/sources/stats` |
| `pipeline:summary:read` | 流水线脱敏统计只读 | `get_pipeline_summary` | `GET /api/bot/pipeline/summary` |

3. 选择有效期（7 / 30 / 90 / 180 / 365 天、自定义日期或长期有效），创建后立即复制保存明文。
4. 如需回收权限或清理已过期令牌，在列表中点击对应令牌的 **删除**，删除后将从列表隐藏；生效中的令牌会立即失效且不可恢复（服务端保留撤销记录用于鉴权拒绝）。

## 3. 受保护的 Bot 只读 REST 接口

所有接口均直接复用服务端查询层与同一已刊版本白名单投影，不支持草稿或未刊修订：

```bash
export INFINITUM_BASE_URL="http://127.0.0.1:3000"
export INFINITUM_SERVICE_TOKEN="inf_pat_EXAMPLE_PLACEHOLDER_REPLACE_ME"

# 1) 单日质量（quality:read）
curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/quality/daily?date=2026-12-28"

# 2) 单日候选与跨日复核（quality:read，支持 scope=cross_day / crossDay=1 / page / pageSize）
curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/quality/candidates?date=2026-12-28&scope=cross_day&page=1&pageSize=25"

# 3) 质量趋势（quality:read，时间跨度 1-180 天）
curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/quality/trend?days=7"

# 4) 信源统计（sources:read，物理分页）
curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/sources/stats?healthStatus=all&page=1&pageSize=20"

# 5) 资讯检索 / 每日速览 / 事件时间线（news:read）
curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/news?query=OpenAI&range=7d&page=1&pageSize=20"

curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/briefing?date=2026-12-28&limit=30"

curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/events/timeline?clusterId=EXAMPLE_CLUSTER_ID&order=asc"

# 6) 已刊日报（daily:read）
curl -sS -H "Authorization: Bearer ${INFINITUM_SERVICE_TOKEN}" \
  "${INFINITUM_BASE_URL}/api/bot/daily-report?date=2026-12-28&includeMarkdown=0"
```

### 鉴权错误码

- `400 Bad Request`：在 URL 查询参数中携带了令牌，或时间跨度/分页/日期参数不合法。
- `401 Unauthorized`（附 `WWW-Authenticate: Bearer ...`）：缺少令牌、格式非法、令牌已过期或已撤销。
- `403 Forbidden`（附 `WWW-Authenticate: Bearer ..., error="insufficient_scope"`）：令牌有效但缺少该接口所需的只读 scope，或 `/mcp` 请求的 `Origin` 不在允许范围内。

## 4. `/mcp` Streamable HTTP 接入

- **端点路径**：`POST /mcp`（无状态 Streamable HTTP；`GET /mcp` 与 `DELETE /mcp` 返回 `405 Method Not Allowed`）。
- **协议与 SDK**：基于官方 `@modelcontextprotocol/sdk` 实现，支持协议协商、`tools/list` 按授权发现以及 `tools/call` 逐次鉴权与结构化结果输出（`structuredContent` + JSON `text`）。
- **Origin 校验**：无 `Origin` 头的非浏览器客户端默认放行；携带 `Origin` 头时仅允许同源或通过环境变量 `MCP_ALLOWED_ORIGINS`（逗号分隔）显式配置的来源，防止 DNS Rebinding。

### 工具清单（仅暴露当前令牌已授权的只读工具）

1. `search_news`（`news:read`）：按关键词、入库时间范围（最大 366 天）、原文发布时间、分组、信源和条目类型检索公开资讯，`pageSize` 上限 50。
2. `get_briefing`（`news:read`）：按上海日期、频道和标签读取每日事件速览及原文独立链接证据，`limit` 上限 100。
3. `get_daily_report`（`daily:read`）：按上海日期（省略时取最近已刊日）读取已刊 AI 日报正文分节、来源与可选 Markdown。
4. `get_daily_quality`（`quality:read`）：读取已刊版本单日选稿漏斗、分栏统计、阶段去向和带 `numerator`/`denominator`/`status` 的覆盖率；未追踪与零值显式区分（`tracked: false` / `null` / `zero_denominator` / `unknown`）。
5. `list_daily_candidates`（`quality:read`）：按已刊版本物理分页查询候选及跨日关联（`scope: "cross_day"` 或 `crossDay: true`）、阶段去向和白名单必要证据，`pageSize` 上限 100。
6. `get_quality_trend`（`quality:read`）：按日期窗口（最多 180 天）聚合已刊日报质量指标，先累计分子分母再算比率，返回 `knownDays` 与 `untrackedDays`。
7. `get_source_stats`（`sources:read`）：数据库侧过滤、稳定排序与物理分页返回启用信源的健康状态与活跃统计（无入库内容时 `inactiveDays` 为 `null`），不暴露 `rssUrl` 与内部错误信息。
8. `get_event_timeline`（`news:read`）：按 `clusterId` 或 `itemId` 返回活跃事件簇的成员文章时间线（标明 `published_at` 与 `captured_at`），以及数据库中可证实的 `follow_up` 关联与已刊日报引用记录。
9. `get_pipeline_summary`（`pipeline:summary:read`）独立授权，既有权限不包含该工具。

#### 流水线汇总

`GET /api/bot/pipeline/summary?start=2026-01-01&end=2026-01-07&groupBy=day` 与 MCP 使用相同参数。起止日必填，格式为 `YYYY-MM-DD`，含首尾共 1–31 个已结束的上海自然日。按东八区零点左闭右开取数，响应时间戳使用 UTC ISO 格式。`groupBy` 默认为 `none`，传 `day` 时按日升序补齐空日。

- `health` 统计运行健康。任务和抓取按启动时间，未启动任务按创建时间只计排除数。阶段耗时按同类任务计算，分位数取最近秩，并发阶段不可相加为墙钟时间。抓取失败数累计源和条目失败。AI 回执按创建时间统计，估算含混合用量，缺失用量不补零。任务级遥测单列。
- `pipeline` 统计入库批次当前审核态、普通条目的初筛记录、采集时间线、现存拆分链接和决策。归组和合并判定按创建时间，处置按应用时间，实体建议处置按更新时间。缺少历史证据的指标返回 `null` 和原因。
- `snapshot` 展示当前全龄队列和积压，不进入日桶。各项统计共用 `asOf` 计算时间窗口和重试资格，逐条执行只读查询，不开启写事务。并发更新时，各查询可能读到不同版本的数据。补偿按当前重试资格分列。后台六卡兼容统计中，信源和实体为当前值，其余使用滚动 24 小时。优先合并沿用后台独立条件，含关键词重叠候选。
- 仅输出计数、耗时、受控类别和口径。未知值归入 `other` 或 `unknown`，不输出文章、信源名称、链接、模型响应、错误原文或凭据。

### 客户端接入示例（安全占位）

#### A. 官方 TypeScript SDK（已实测互操作）

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "my-mcp-client", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL("http://127.0.0.1:3000/mcp"),
  {
    requestInit: {
      headers: {
        Authorization: `Bearer ${process.env.INFINITUM_SERVICE_TOKEN}`,
      },
    },
  },
);

await client.connect(transport);
const { tools } = await client.listTools();
const quality = await client.callTool({
  name: "get_daily_quality",
  arguments: { date: "2026-12-28" },
});
await client.close();
```

#### B. 通用支持 Streamable HTTP + 自定义请求头的 MCP 客户端配置

适用于支持远端 Streamable HTTP 与静态 `Authorization` 请求头的 MCP 客户端（例如 Cursor、VS Code MCP、MCP Inspector 等）：

```json
{
  "mcpServers": {
    "infinitum-read": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${INFINITUM_SERVICE_TOKEN}"
      }
    }
  }
}
```

> 请将 `${INFINITUM_SERVICE_TOKEN}` 替换为运行环境注入的环境变量，勿直接写入受版本控制的配置文件。

## 5. 第一期已知局限

- **鉴权机制**：第一期仅支持管理后台预发的 Bearer 访问令牌，不包含 OAuth 2.1 Dynamic Client Registration（DCR）或浏览器 PKCE 授权流。
- **传输模式**：`/mcp` 采用无状态 Streamable HTTP（`POST` 返回 JSON 响应），不维护服务端长连接会话，也不提供 `GET /mcp` 主动推送 SSE 流。
- **权限范围**：仅提供白名单只读工具，不支持写入、触发抓取/生成任务、读取草稿或后台全量配置。
- **客户端兼容性说明**：已在隔离环境下使用官方 `@modelcontextprotocol/sdk`（`Client` + `StreamableHTTPClientTransport`）实测协议协商、工具发现、调用与错误语义；不对未经实测的第三方 MCP 宿主作已实测接入声明。

## 6. 数据库升级与回退

- 新增表 `service_access_tokens` 及索引由 `prisma/schema.prisma` 与 `scripts/setup-sqlite.mjs` 幂等管理，旧库升级与重入均不修改任何既有业务表数据。
- 回退应用版本时可保留 `service_access_tokens` 表与索引，旧版代码会自然忽略该表，无需删表或整库恢复。
