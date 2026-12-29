import { adminErrorResponse } from "@/lib/admin/http";
import { requireAdmin } from "@/lib/admin/session";
import { revokeServiceAccessToken } from "@/lib/service-access/tokens";

export const dynamic = "force-dynamic";

const ADMIN_PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
};

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    await requireAdmin();
    const { id } = await context.params;
    const token = await revokeServiceAccessToken(id);

    return Response.json({ token }, { headers: ADMIN_PRIVATE_HEADERS });
  } catch (error) {
    const res = adminErrorResponse(error, 400, "删除服务访问令牌失败");
    return new Response(res.body, {
      status: res.status,
      headers: {
        ...Object.fromEntries(res.headers.entries()),
        ...ADMIN_PRIVATE_HEADERS,
      },
    });
  }
}
