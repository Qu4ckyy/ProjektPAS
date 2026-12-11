// [E5] Uwierzytelnienie partnera i limit 60/min na klucz — CONTRACT.md §0c D34–D36, §3 „Partnerzy — szczegóły”.
// Właściciel: Kamil (karta A). Woła: route'y /api/partner/v1/** (Kamil, Eryk) i /api/mcp (Mateusz).
// Klucz w czystej postaci nigdy nie trafia do bazy ani do logów (Z76, Z94).
import { createHash } from "node:crypto";
import { getDb, PARTNERS_COLLECTION } from "@/lib/db";
import { partnerError, partnerInternalError, partnerRateLimited } from "@/lib/errors";
import { rateLimit, slidingWindowLimit } from "@/lib/rateLimit";
import type { Partner } from "@/lib/types";
import { MAX_BODY_BYTES, readBodyBytes } from "@/lib/validation";

/** Każdy klucz: 60 żądań na minutę, wspólnie API partnera i MCP (D36). */
export const PARTNER_RATE_LIMIT = 60;

/** Okno przesuwne limitu partnera: ostatnie 60 s (D36). */
export const PARTNER_RATE_WINDOW_MS = 60_000;

/** Format klucza (D34): sprawdzany przed bazą — śmieci nie kosztują zapytania. */
const API_KEY_PATTERN = /^knd_test_[0-9a-f]{32}$/;

/**
 * Dokładnie „<schemat> <klucz>”: schemat Bearer bez względu na wielkość liter, jedna spacja, jeden token.
 * "Bearer", "Bearer  <klucz>" (dwie spacje), "Bearer a b", "Basic …" → brak klucza.
 */
const BEARER_PATTERN = /^bearer ([^\s]+)$/i;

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

/**
 * Klucz tylko z nagłówka Authorization (D34) — query (?key=), body i X-Api-Key są ignorowane.
 * null, gdy nagłówka brak albo ma inny kształt niż „Bearer <klucz>”.
 */
function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = BEARER_PATTERN.exec(header);
  return match ? match[1] : null;
}

async function findPartner(key: string | null): Promise<Partner | null> {
  // Format przed bazą — zły klucz nie kosztuje zapytania. Porównanie hashy robi unikalny indeks keyHash.
  if (!key || !API_KEY_PATTERN.test(key)) return null;
  const db = await getDb();
  return db.collection<Partner>(PARTNERS_COLLECTION).findOne({ keyHash: hashApiKey(key), active: true });
}

/**
 * D34, D36: Bearer → format → partners po keyHash (aktywny). Każda porażka → ten sam 401 z WWW-Authenticate.
 * Dopiero po porażce liczy się limit IP `partner-auth` (40 / 10 s, jak D7) → 429 w formacie D35. Dzięki
 * temu zgadujący klucze z jednego adresu nie zablokują poprawnego klucza z tego samego adresu.
 */
export async function authenticatePartner(
  req: Request,
): Promise<{ ok: true; partner: Partner } | { ok: false; response: Response }> {
  const partner = await findPartner(bearerToken(req));
  if (partner) return { ok: true, partner };

  const limit = await rateLimit(req, "partner-auth");
  if (!limit.ok) return { ok: false, response: partnerRateLimited(limit.retryAfterSeconds) };
  return { ok: false, response: unauthorizedResponse() };
}

export type PartnerRateLimitResult =
  | { ok: true; limit: number; remaining: number }
  | { ok: false; limit: number; retryAfterSeconds: number };

/**
 * Okno przesuwne 60 s na klucz (D36, §2 „Limit partnera”): 60 przyjętych żądań, 61. → odmowa.
 * Odrzucone 429 nie zużywają miejsca w oknie. Wspólny licznik dla API i MCP. now — dla testów.
 */
export async function partnerRateLimit(partnerId: string, now?: Date): Promise<PartnerRateLimitResult> {
  return slidingWindowLimit(`partner:${partnerId}`, PARTNER_RATE_LIMIT, PARTNER_RATE_WINDOW_MS, now);
}

/** Nagłówki X-RateLimit-* dla odpowiedzi (D36). */
export function rateLimitHeaders(limit: { limit: number; remaining: number }): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(limit.limit),
    "X-RateLimit-Remaining": String(limit.remaining),
  };
}

/** 429 partnera po przekroczeniu limitu klucza: Retry-After i X-RateLimit-Remaining: 0 (D36). */
export function partnerLimitExceeded(limit: { limit: number; retryAfterSeconds: number }): Response {
  return partnerRateLimited(limit.retryAfterSeconds, rateLimitHeaders({ limit: limit.limit, remaining: 0 }));
}

/**
 * Body żądania partnera: najwyżej 10 kB, poprawne UTF-8, JSON i obiekt (nie tablica, nie null).
 * Inaczej gotowa odpowiedź 400 VALIDATION_ERROR w formacie D35.
 */
export async function readPartnerBody(
  req: Request,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const bytes = await readBodyBytes(req, MAX_BODY_BYTES);
  if (!bytes.ok) return { ok: false, response: partnerError(400, "VALIDATION_ERROR", bytes.message) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value));
  } catch {
    return { ok: false, response: partnerError(400, "VALIDATION_ERROR", "Nieprawidłowy JSON w treści żądania.") };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      response: partnerError(400, "VALIDATION_ERROR", "Oczekiwano obiektu JSON w treści żądania."),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Wrapper route'ów /api/partner/v1/**: auth → limit → handler. Każda odpowiedź po uwierzytelnieniu
 * (także 4xx i 500) ma X-RateLimit-Limit i X-RateLimit-Remaining; wyjątek → 500 w formacie D35 (Z12).
 * Użycie: export const GET = withPartnerApi("GET /api/partner/v1/events", async (req, partner, ctx) => …);
 */
export function withPartnerApi<Ctx = unknown>(
  context: string,
  handler: (req: Request, partner: Partner, ctx: Ctx) => Promise<Response>,
) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
    let headers: Record<string, string> = {};
    try {
      const auth = await authenticatePartner(req);
      if (!auth.ok) return auth.response;
      const limit = await partnerRateLimit(auth.partner._id);
      if (!limit.ok) return partnerLimitExceeded(limit);
      headers = rateLimitHeaders(limit);
      const res = await handler(req, auth.partner, ctx);
      for (const [name, value] of Object.entries(headers)) res.headers.set(name, value);
      return res;
    } catch (err) {
      const res = partnerInternalError(err, context);
      for (const [name, value] of Object.entries(headers)) res.headers.set(name, value);
      return res;
    }
  };
}

/** Metody, które może dostać route partnera — reszta (HEAD, OPTIONS) obsługuje Next sam. */
const PARTNER_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type PartnerMethod = (typeof PARTNER_METHODS)[number];

/**
 * 405 w formacie D35 dla metod, których endpoint nie obsługuje (np. GET /webhooks), z nagłówkiem Allow.
 * Jak każda odpowiedź partnera: po uwierzytelnieniu i limicie (bez klucza → 401, żądanie liczy się do 60/min).
 * Bez tego Next odpowiada pustym 405, którego partner nie odczyta jak reszty błędów.
 * Użycie w route: export const { PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/events", ["GET"]);
 */
export function partnerMethodNotAllowed(
  path: string,
  allowed: readonly PartnerMethod[],
): Record<PartnerMethod, ReturnType<typeof withPartnerApi>> {
  const allow = allowed.join(", ");
  const handler = withPartnerApi(`${path} (405)`, async () =>
    partnerError(405, "METHOD_NOT_ALLOWED", `Ten endpoint obsługuje tylko: ${allow}.`, { Allow: allow }),
  );
  return Object.fromEntries(PARTNER_METHODS.map((method) => [method, handler])) as Record<
    PartnerMethod,
    ReturnType<typeof withPartnerApi>
  >;
}
