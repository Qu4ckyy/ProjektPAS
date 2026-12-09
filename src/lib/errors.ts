// Format błędów — CONTRACT.md §4.
import { NextResponse } from "next/server";
import type { ApiError, ErrorCode, PartnerApiError } from "@/lib/types";

type ErrorExtra = Pick<ApiError, "maxPoints" | "balance" | "pointsUsed">;

/** extra — dodatkowe pola odmów punktowych (CONTRACT.md §4 [E3]). */
export function jsonError(status: number, error: ErrorCode, message: string, extra?: ErrorExtra) {
  return NextResponse.json({ error, message, ...extra }, { status });
}

/** 429 z nagłówkiem Retry-After (CONTRACT.md §3, D7). */
export function rateLimited(retryAfterSeconds: number) {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  return NextResponse.json(
    { error: "RATE_LIMITED", message: `Za dużo żądań. Spróbuj ponownie za ${seconds} s.` },
    { status: 429, headers: { "Retry-After": String(seconds) } },
  );
}

export function internalError(err: unknown, context: string) {
  // Szczegóły tylko w logach serwera — nigdy w odpowiedzi (Z12).
  console.error(`[${context}]`, err);
  return jsonError(500, "INTERNAL_ERROR", "Wystąpił nieoczekiwany błąd. Spróbuj ponownie.");
}

/**
 * Owija handler w try/catch: każdy nieobsłużony wyjątek → 500 INTERNAL_ERROR.
 * Użycie: export const GET = withErrorHandling("GET /api/events", async () => { ... });
 */
export function withErrorHandling<Args extends unknown[]>(
  context: string,
  handler: (...args: Args) => Promise<Response>,
) {
  return async (...args: Args): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      return internalError(err, context);
    }
  };
}

// --- [E5] API partnera i MCP (D35): { error: { code, message } } ---

/** Odmowa w formacie partnera. headers — np. X-RateLimit-*, WWW-Authenticate, Retry-After. */
export function partnerError(status: number, code: ErrorCode, message: string, headers?: HeadersInit) {
  const body: PartnerApiError = { error: { code, message } };
  const merged = new Headers(headers);
  merged.set("Cache-Control", "no-store");
  return NextResponse.json(body, { status, headers: merged });
}

/** 429 partnera z Retry-After (D36). headers — X-RateLimit-Limit / X-RateLimit-Remaining. */
export function partnerRateLimited(retryAfterSeconds: number, headers?: HeadersInit) {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  const merged = new Headers(headers);
  merged.set("Retry-After", String(seconds));
  return partnerError(429, "RATE_LIMITED", `Za dużo żądań. Spróbuj ponownie za ${seconds} s.`, merged);
}

/** 500 partnera bez szczegółów — wyjątek tylko w logach (Z12, Z89). */
export function partnerInternalError(err: unknown, context: string) {
  console.error(`[${context}]`, err);
  return partnerError(500, "INTERNAL_ERROR", "Wystąpił nieoczekiwany błąd. Spróbuj ponownie.");
}

/** Sukces w API partnera — JSON bez cache. */
export function partnerJson(body: unknown, status = 200, headers?: HeadersInit) {
  const merged = new Headers(headers);
  merged.set("Cache-Control", "no-store");
  return NextResponse.json(body, { status, headers: merged });
}
