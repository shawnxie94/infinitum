import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { listDailyCandidatesForService } from "@/lib/service-access/queries";
import {
  handleServiceRestError,
  parseOptionalBooleanParam,
  parseOptionalIntParam,
  parseOptionalStringParam,
} from "@/lib/service-access/rest-params";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateServiceRequest(request, { requiredScope: "quality:read" });
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const { searchParams } = new URL(request.url);
    const data = await listDailyCandidatesForService({
      date: parseOptionalStringParam(searchParams, "date"),
      scope: parseOptionalStringParam(searchParams, "scope") as never,
      crossDay: parseOptionalBooleanParam(searchParams, "crossDay"),
      stage: parseOptionalStringParam(searchParams, "stage") as never,
      citation: parseOptionalStringParam(searchParams, "citation") as never,
      suggested: parseOptionalStringParam(searchParams, "suggested"),
      cited: parseOptionalBooleanParam(searchParams, "cited"),
      top: parseOptionalBooleanParam(searchParams, "top"),
      hot: parseOptionalBooleanParam(searchParams, "hot"),
      review: parseOptionalBooleanParam(searchParams, "review"),
      low: parseOptionalBooleanParam(searchParams, "low"),
      minRelevance: parseOptionalIntParam(searchParams, "minRelevance"),
      q: parseOptionalStringParam(searchParams, "q"),
      number: parseOptionalIntParam(searchParams, "number"),
      sort: parseOptionalStringParam(searchParams, "sort") as never,
      page: parseOptionalIntParam(searchParams, "page"),
      pageSize: parseOptionalIntParam(searchParams, "pageSize"),
    });

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "日报候选查询失败。");
  }
}
