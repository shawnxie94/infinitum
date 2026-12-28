import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getSourceStatsForService } from "@/lib/service-access/queries";
import {
  handleServiceRestError,
  parseOptionalIntParam,
  parseOptionalStringParam,
} from "@/lib/service-access/rest-params";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateServiceRequest(request, { requiredScope: "sources:read" });
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const { searchParams } = new URL(request.url);
    const data = await getSourceStatsForService({
      healthStatus: parseOptionalStringParam(searchParams, "healthStatus") as never,
      inactivity: parseOptionalStringParam(searchParams, "inactivity") as never,
      groupId: parseOptionalStringParam(searchParams, "groupId"),
      groupName: parseOptionalStringParam(searchParams, "groupName"),
      search: parseOptionalStringParam(searchParams, "search") ?? parseOptionalStringParam(searchParams, "q"),
      sort: parseOptionalStringParam(searchParams, "sort") as never,
      page: parseOptionalIntParam(searchParams, "page"),
      pageSize: parseOptionalIntParam(searchParams, "pageSize"),
    });

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "信源统计查询失败。");
  }
}
