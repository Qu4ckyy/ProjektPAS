// [E5] /api/mcp — serwer MCP dla asystentów AI, Streamable HTTP bez stanu (CONTRACT.md §0c D44, §3).
// Właściciel: Mateusz (karta C). Przed mcp-handler: klucz partnera i limit 60/min (D36) — bez klucza 401,
// zanim MCP w ogóle ruszy. Partner trafia do narzędzi przez req.auth → ctx.http.authInfo.extra.partnerId.
import { createMcpHandler } from "mcp-handler";
import { partnerInternalError, partnerRateLimited } from "@/lib/errors";
import { registerTools } from "@/lib/mcp/tools";
import { authenticatePartner, PARTNER_RATE_LIMIT, partnerRateLimit, rateLimitHeaders } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const mcp = createMcpHandler(registerTools, {
  serverInfo: { name: "konduktor", version: "1.0.0" },
});

async function handler(req: Request): Promise<Response> {
  try {
    const auth = await authenticatePartner(req);
    if (!auth.ok) return auth.response;
    const limit = await partnerRateLimit(auth.partner._id);
    if (!limit.ok) {
      return partnerRateLimited(limit.retryAfterSeconds, {
        "X-RateLimit-Limit": String(PARTNER_RATE_LIMIT),
        "X-RateLimit-Remaining": "0",
      });
    }
    // Token w authInfo nie jest kluczem — klucz nigdy nie trafia dalej (Z94).
    req.auth = {
      token: "partner",
      clientId: auth.partner._id,
      scopes: [],
      extra: { partnerId: auth.partner._id },
    };
    const res = await mcp(req);
    const headers = new Headers(res.headers);
    for (const [name, value] of Object.entries(rateLimitHeaders(limit))) headers.set(name, value);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  } catch (err) {
    return partnerInternalError(err, "/api/mcp");
  }
}

// GET i DELETE (strumień SSE i zamykanie sesji w transporcie 2025) — serwer jest bezstanowy, więc mcp-handler
// odpowiada na nie 405 z błędem JSON-RPC (po kluczu i limicie, jak każde żądanie). Zepsuty JSON → -32700,
// nie-JSON-RPC → -32600, nieznane narzędzie → -32602; nic z tego nie jest 500 (Z91).
export { handler as GET, handler as POST, handler as DELETE };
