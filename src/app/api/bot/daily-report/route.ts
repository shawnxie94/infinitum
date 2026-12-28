import { resolvePublicOrigin } from "@/lib/http/public-origin";
import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getDailyReportForService } from "@/lib/service-access/queries";
import {
  handleServiceRestError,
  parseOptionalBooleanParam,
  parseOptionalStringParam,
} from "@/lib/service-access/rest-params";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateServiceRequest(request, { requiredScope: "daily:read" });
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const { searchParams } = new URL(request.url);
    const data = await getDailyReportForService(
      {
        date: parseOptionalStringParam(searchParams, "date"),
        includeMarkdown: parseOptionalBooleanParam(searchParams, "includeMarkdown"),
      },
      { siteOrigin: resolvePublicOrigin(request) },
    );

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "日报查询失败。");
  }
}
