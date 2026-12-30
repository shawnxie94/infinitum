import { requireAdmin } from "@/lib/admin/session";
import { adminErrorResponse } from "@/lib/admin/http";
import { readAdminSettings } from "@/lib/settings/runtime-service";

export async function GET(request?: Request) {
  try {
    await requireAdmin();

    const includeSources = !request || new URL(request.url).searchParams.get("includeSources") !== "0";
    return Response.json(await readAdminSettings({ includeSources }));
  } catch (error) {
    return adminErrorResponse(error, 401, "Unauthorized");
  }
}
