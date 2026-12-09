// [E5] Uwierzytelnienie partnera i limit 60/min na klucz — CONTRACT.md §0c D34–D36, §3 „Partnerzy — szczegóły”.
// Właściciel: Kamil (karta A). Woła: route'y /api/partner/v1/** (Kamil, Eryk) i /api/mcp (Mateusz).
import { createHash } from "node:crypto";
import { getDb, PARTNERS_COLLECTION } from "@/lib/db";
import { partnerError, partnerInternalError, partnerRateLimited } from "@/lib/errors";
import type { Partner } from "@/lib/types";

/** Każdy klucz: 60 żądań na minutę, wspólnie API partnera i MCP (D36). */
export const PARTNER_RATE_LIMIT = 60;

/** Format klucza (D34): sprawdzany przed bazą — śmieci nie kosztują zapytania. */
const API_KEY_PATTERN = /^knd_test_[0-9a-f]{32}$/;

const UNAUTHORIZED_MESSAGE = "Brak albo nieprawidłowy klucz API.";

/** SHA-256 klucza (hex) — tylko to trafia do bazy (D34). */
export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Odpowiedź 401 — zawsze ta sama, niezależnie od powodu (Z76). */
export function unauthorizedResponse(): Response {
  return partnerError(401, "UNAUTHORIZED", UNAUTHORIZED_MESSAGE, {
    "WWW-Authenticate": "Bearer",
  });
}

/** Klucz z nagłówka Authorization: Bearer <klucz>; null, gdy nagłówka brak albo ma inny kształt. */
function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer (\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * D34: Bearer → format → partners po keyHash (aktywny). Porażka → 401.
 * STUB — implementuje Kamil: limit IP `partner-auth` po nieudanym uwierzytelnieniu (D36).
 */
export async function authenticatePartner(
  req: Request,
): Promise<{ ok: true; partner: Partner } | { ok: false; response: Response }> {
  const key = bearerToken(req);
  if (!key || !API_KEY_PATTERN.test(key)) return { ok: false, response: unauthorizedResponse() };
  const db = await getDb();
  const partner = await db.collection<Partner>(PARTNERS_COLLECTION).findOne({ keyHash: hashApiKey(key), active: true });
  if (!partner) return { ok: false, response: unauthorizedResponse() };
  return { ok: true, partner };
}

export type PartnerRateLimitResult =
  { ok: true; limit: number; remaining: number } | { ok: false; retryAfterSeconds: number };

/**
 * Okno przesuwne 60 s na klucz (D36, §2 „Limit partnera”).
 * STUB — implementuje Kamil: na razie zawsze przepuszcza.
 */
export async function partnerRateLimit(partnerId: string): Promise<PartnerRateLimitResult> {
  void partnerId;
  return { ok: true, limit: PARTNER_RATE_LIMIT, remaining: PARTNER_RATE_LIMIT };
}

/** Nagłówki X-RateLimit-* dla odpowiedzi (D36). */
export function rateLimitHeaders(limit: { limit: number; remaining: number }): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(limit.limit),
    "X-RateLimit-Remaining": String(limit.remaining),
  };
}

/**
 * Wrapper route'ów /api/partner/v1/**: auth → limit → handler → X-RateLimit-* → 500 w formacie D35.
 * Użycie: export const GET = withPartnerApi("GET /api/partner/v1/events", async (req, partner, ctx) => …);
 */
export function withPartnerApi<Ctx = unknown>(
  context: string,
  handler: (req: Request, partner: Partner, ctx: Ctx) => Promise<Response>,
) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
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
      const res = await handler(req, auth.partner, ctx);
      for (const [name, value] of Object.entries(rateLimitHeaders(limit))) res.headers.set(name, value);
      return res;
    } catch (err) {
      return partnerInternalError(err, context);
    }
  };
}
