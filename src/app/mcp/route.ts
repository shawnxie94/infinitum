import { resolvePublicOrigin } from "@/lib/http/public-origin";
import {
  authenticateServiceRequest,
  createPrivateJsonResponse,
  PRIVATE_NO_STORE_HEADERS,
  validateMcpRequestOrigin,
} from "@/lib/service-access/http";
import { handleStatelessMcpPostRequest } from "@/lib/service-access/mcp";

export const dynamic = "force-dynamic";

function applyPrivateSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(PRIVATE_NO_STORE_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function POST(request: Request) {
  const originCheck = validateMcpRequestOrigin(request);
  if (!originCheck.ok) {
    return originCheck.response;
  }

  const auth = await authenticateServiceRequest(request, { recordUsage: true });
  if (!auth.ok) {
    return auth.response;
  }

  const mcpResponse = await handleStatelessMcpPostRequest(request, {
    principal: auth.principal,
    bearerToken: auth.bearerToken,
    siteOrigin: resolvePublicOrigin(request),
  });

  return applyPrivateSecurityHeaders(mcpResponse);
}

export async function GET(request: Request) {
  const originCheck = validateMcpRequestOrigin(request);
  if (!originCheck.ok) {
    return originCheck.response;
  }

  const auth = await authenticateServiceRequest(request, { recordUsage: false });
  if (!auth.ok) {
    return auth.response;
  }

  // Stateless Streamable HTTP server: no unsolicited server-to-client SSE stream.
  return createPrivateJsonResponse(
    {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method Not Allowed: this stateless MCP endpoint only accepts POST requests.",
      },
      id: null,
    },
    {
      status: 405,
      headers: {
        Allow: "POST",
      },
    },
  );
}

export async function DELETE(request: Request) {
  const originCheck = validateMcpRequestOrigin(request);
  if (!originCheck.ok) {
    return originCheck.response;
  }

  const auth = await authenticateServiceRequest(request, { recordUsage: false });
  if (!auth.ok) {
    return auth.response;
  }

  return createPrivateJsonResponse(
    {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method Not Allowed: stateless MCP endpoint does not maintain server sessions.",
      },
      id: null,
    },
    {
      status: 405,
      headers: {
        Allow: "POST",
      },
    },
  );
}
