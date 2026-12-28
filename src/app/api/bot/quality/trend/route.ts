import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getQualityTrendForService } from "@/lib/service-access/queries";
import {
  handleServiceRestError,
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
    const data = await getQualityTrendForService({
      days: parseOptionalIntParam(searchParams, "days"),
      from: parseOptionalStringParam(searchParams, "from"),
      to: parseOptionalStringParam(searchParams, "to"),
    });

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "质量趋势查询失败。");
  }
}
