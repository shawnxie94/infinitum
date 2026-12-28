import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getDailyQualityForService } from "@/lib/service-access/queries";
import {
  handleServiceRestError,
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
    const data = await getDailyQualityForService({
      date: parseOptionalStringParam(searchParams, "date"),
    });

    return createPrivateJsonResponse(data);
  } catch (error) {
    return handleServiceRestError(error, "单日质量查询失败。");
  }
}
