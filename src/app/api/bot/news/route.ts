import { resolvePublicOrigin } from "@/lib/http/public-origin";
import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { searchNewsForService } from "@/lib/service-access/queries";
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
    const data = await searchNewsForService(
      {
        query: parseOptionalStringParam(searchParams, "query") ?? parseOptionalStringParam(searchParams, "q"),
        range: parseOptionalStringParam(searchParams, "range") as never,
        start: parseOptionalStringParam(searchParams, "start"),
        end: parseOptionalStringParam(searchParams, "end"),
        publishedStart: parseOptionalStringParam(searchParams, "publishedStart"),
        publishedEnd: parseOptionalStringParam(searchParams, "publishedEnd"),
        groupId: parseOptionalStringParam(searchParams, "groupId"),
        sourceId: parseOptionalStringParam(searchParams, "sourceId"),
        entryType: parseOptionalStringParam(searchParams, "entryType") as never,
        sort: parseOptionalStringParam(searchParams, "sort") as never,
        page: parseOptionalIntParam(searchParams, "page"),
        pageSize: parseOptionalIntParam(searchParams, "pageSize"),
      },
      { siteOrigin: resolvePublicOrigin(request) },
    );

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "资讯检索失败。");
  }
}
