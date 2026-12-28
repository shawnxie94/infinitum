import { adminErrorResponse } from "@/lib/admin/http";
import { requireAdmin } from "@/lib/admin/session";
import { SERVICE_ACCESS_SCOPE_CATALOG } from "@/lib/service-access/scopes";
import {
  createServiceAccessToken,
  listServiceAccessTokens,
  ServiceTokenValidationError,
} from "@/lib/service-access/tokens";

export const dynamic = "force-dynamic";

const ADMIN_PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
};

function parsePositiveInt(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw.trim() === "") {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ServiceTokenValidationError("分页参数必须为正整数。");
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ServiceTokenValidationError(`分页参数需在 1-${max} 之间。`);
  }
  return parsed;
}

export async function GET(request: Request) {
  try {
    await requireAdmin();
    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status");
    if (status && !["all", "active", "revoked", "expired"].includes(status)) {
      throw new ServiceTokenValidationError("状态筛选参数无效。");
    }
    const sort = searchParams.get("sort");
    if (sort && !["created_desc", "created_asc", "expires_asc", "last_used_desc"].includes(sort)) {
      throw new ServiceTokenValidationError("排序参数无效。");
    }

    const page = parsePositiveInt(searchParams.get("page"), 1, 10000);
    const pageSize = parsePositiveInt(searchParams.get("pageSize"), 10, 100);
    const caller = searchParams.get("caller");
    const search = searchParams.get("search") ?? searchParams.get("q");

    const result = await listServiceAccessTokens({
      status,
      caller,
      search,
      sort,
      page,
      pageSize,
    });

    return Response.json(
      {
        ...result,
        scopeCatalog: SERVICE_ACCESS_SCOPE_CATALOG,
      },
      { headers: ADMIN_PRIVATE_HEADERS },
    );
  } catch (error) {
    const res = adminErrorResponse(error, 400, "加载服务访问令牌失败");
    return new Response(res.body, {
      status: res.status,
      headers: {
        ...Object.fromEntries(res.headers.entries()),
        ...ADMIN_PRIVATE_HEADERS,
      },
    });
  }
}

export async function POST(request: Request) {
  try {
    await requireAdmin();

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new ServiceTokenValidationError("请求体必须为合法 JSON。");
    }

    const created = await createServiceAccessToken({
      caller: body?.caller,
      name: body?.name,
      scopes: body?.scopes,
      expiresInDays: body?.expiresInDays,
      expiresAt: body?.expiresAt,
    });

    return Response.json(created, {
      status: 201,
      headers: ADMIN_PRIVATE_HEADERS,
    });
  } catch (error) {
    const res = adminErrorResponse(error, 400, "创建服务访问令牌失败");
    return new Response(res.body, {
      status: res.status,
      headers: {
        ...Object.fromEntries(res.headers.entries()),
        ...ADMIN_PRIVATE_HEADERS,
      },
    });
  }
}
