import { resolvePublicOrigin } from "@/lib/http/public-origin";
import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getBriefingForService } from "@/lib/service-access/queries";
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
    const data = await getBriefingForService(
      {
        date: parseOptionalStringParam(searchParams, "date"),
        channelId: parseOptionalStringParam(searchParams, "channelId"),
        tag: parseOptionalStringParam(searchParams, "tag") as never,
        limit: parseOptionalIntParam(searchParams, "limit"),
      },
      { siteOrigin: resolvePublicOrigin(request) },
    );

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "速览查询失败。");
  }
}
