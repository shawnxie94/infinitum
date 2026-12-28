import { resolvePublicOrigin } from "@/lib/http/public-origin";
import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getEventTimelineForService } from "@/lib/service-access/queries";
import {
  handleServiceRestError,
  parseOptionalIntParam,
  parseOptionalStringParam,
} from "@/lib/service-access/rest-params";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateServiceRequest(request, { requiredScope: "news:read" });
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const { searchParams } = new URL(request.url);
    const data = await getEventTimelineForService(
      {
        clusterId: parseOptionalStringParam(searchParams, "clusterId"),
        itemId: parseOptionalStringParam(searchParams, "itemId"),
        order: parseOptionalStringParam(searchParams, "order") as never,
        page: parseOptionalIntParam(searchParams, "page"),
        pageSize: parseOptionalIntParam(searchParams, "pageSize"),
      },
      { siteOrigin: resolvePublicOrigin(request) },
    );

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "事件时间线查询失败。");
  }
}
