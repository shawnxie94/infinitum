import { authenticateServiceRequest, createPrivateJsonResponse } from "@/lib/service-access/http";
import { getPipelineSummaryForService, ServiceQueryError } from "@/lib/service-access/queries";
import { handleServiceRestError } from "@/lib/service-access/rest-params";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateServiceRequest(request, { requiredScope: "pipeline:summary:read" });
  if (!auth.ok) return auth.response;
  try {
    const { searchParams } = new URL(request.url);
    const input = Object.fromEntries(searchParams);
    if (Object.keys(input).length !== searchParams.size) throw new ServiceQueryError("请勿重复提交参数。");
    return createPrivateJsonResponse(await getPipelineSummaryForService(input));
  } catch (error) {
    return handleServiceRestError(error, "流水线汇总查询失败。");
  }
}
