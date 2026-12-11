// [E5] Sprawdzenie podpisu zdarzenia partnera — kod weryfikacji przeklejony z /docs („Zdarzenia i podpis”, Node).
// Użycie (sekret tylko z env, nigdy w argumentach ani w repo):
//   read -s WEBHOOK_SECRET && export WEBHOOK_SECRET
//   node scripts/verify-webhook.mjs body.json <X-Timestamp> <X-Signature>
// body.json — surowe body z webhook.site („Raw content”), bajt w bajt. Zdarzenie musi być młodsze niż 5 min.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

/** rawBody — dokładnie te bajty, które przyszły (nie JSON.stringify po sparsowaniu). */
export function verifyKonduktorSignature(rawBody, headers, secret) {
  const timestamp = String(headers["x-timestamp"] ?? "");
  const signature = String(headers["x-signature"] ?? "");
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // najwyżej 5 min różnicy
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b); // porównanie stałoczasowe
}

const [file, timestamp, signature] = process.argv.slice(2);
const secret = process.env.WEBHOOK_SECRET?.trim();
if (!file || !timestamp || !signature || !secret) {
  console.error("Użycie: WEBHOOK_SECRET=<z read -s> node scripts/verify-webhook.mjs body.json <X-Timestamp> <X-Signature>");
  process.exit(2);
}
const rawBody = readFileSync(file, "utf8").replace(/\r?\n$/, "");
const ok = verifyKonduktorSignature(rawBody, { "x-timestamp": timestamp, "x-signature": signature }, secret);
console.log(ok);
process.exit(ok ? 0 : 1);
