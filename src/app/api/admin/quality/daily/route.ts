import { requireAdmin } from "@/lib/admin/session";
import { adminErrorResponse } from "@/lib/admin/http";
import { QualityQueryError, queryDailyQuality } from "@/lib/daily-report/quality-query";

export async function GET(request: Request) {
  try {
    await requireAdmin();
  } catch (error) {
    return adminErrorResponse(error);
  }
  try {
    const result = await queryDailyQuality(new URL(request.url).searchParams);
    return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof QualityQueryError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    return Response.json({ error: "日报质量查询失败" }, { status: 500 });
  }
}
