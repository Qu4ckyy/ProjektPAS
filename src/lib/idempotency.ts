// [E5] Idempotency-Key w POST /api/partner/v1/reservations — działa jak w Stripe (CONTRACT.md §0c D39,
// §2 partner_idempotency). Właściciel: Kamil (karta A).
import { partnerJson } from "@/lib/errors";

export type IdempotentResult = { status: number; body: unknown };

/**
 * Wykonuje run() najwyżej raz na (partner, Idempotency-Key) i odtwarza zapisany wynik przy powtórce.
 * STUB — implementuje Kamil: na razie ignoruje klucz i zawsze woła run().
 */
export async function withIdempotency(
  partnerId: string,
  key: string | null,
  body: unknown,
  run: () => Promise<IdempotentResult>,
): Promise<Response> {
  void partnerId;
  void key;
  void body;
  const result = await run();
  return partnerJson(result.body, result.status);
}
