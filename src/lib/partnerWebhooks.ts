// [E5] Webhooki partnerów: rejestracja, wyłączanie, podpis i blokada adresów — CONTRACT.md §0c D42–D43,
// §3 „Partnerzy — szczegóły”, Z86–Z88, Z95. Właściciel: Eryk (karta B).
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { getDb, isDuplicateKeyError, PARTNER_WEBHOOKS_COLLECTION, WEBHOOK_DELIVERIES_COLLECTION } from "@/lib/db";
import type { PartnerWebhook, WebhookDelivery } from "@/lib/types";

/** Partner ma najwyżej tyle aktywnych webhooków (D43, Z95). */
export const MAX_ACTIVE_WEBHOOKS = 5;

const MAX_URL_LENGTH = 2048;

/** webhookId z URL: wh_ + 32 hex (D43). Zły format → 404 bez zapytania do bazy. */
export function isWebhookId(id: unknown): id is string {
  return typeof id === "string" && /^wh_[0-9a-f]{32}$/.test(id);
}

/**
 * X-Signature (D42): HMAC-SHA256 z "<timestamp>.<body>", kluczem jest cały sekret (UTF-8, z prefiksem
 * whsec_), wynik hex małymi literami. Dokładnie to samo liczy partner kodem z /docs.
 */
export function signPayload(secret: string, timestamp: number | string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** Lokalne adresy webhooków tylko poza Vercelem i tylko z PARTNER_WEBHOOK_ALLOW_LOCAL=1 (D43). */
export function allowLocalWebhooks(): boolean {
  return process.env.PARTNER_WEBHOOK_ALLOW_LOCAL === "1" && !process.env.VERCEL_ENV;
}

// --- Adresy (D43, Z86) ---

/**
 * Sieci prywatne i zarezerwowane. Lista z D43 plus zakresy, które też nigdy nie są publicznym serwerem
 * partnera (dokumentacyjne, multicast, „this network”). IPv4 zmapowane na IPv6 i NAT64 odrzucamy w całości,
 * żeby nie dało się nimi przemycić adresu wewnętrznego.
 */
// Osobne listy: BlockList sprawdza adres IPv4 także wobec reguł IPv6 (jako ::ffff:a.b.c.d), więc reguła
// „całe zmapowane IPv4” zablokowałaby każdy adres IPv4.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_V4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["::", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED_V6.addSubnet(network, prefix, "ipv6");
}

/** Czy adres IP jest publiczny (D43, Z86) — przy rejestracji i dla każdego adresu z DNS przed wysyłką. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !BLOCKED_V4.check(ip, "ipv4");
  if (family === 6) return !BLOCKED_V6.check(ip, "ipv6");
  return false;
}

/** Host z URL bez nawiasów IPv6 i bez kropki na końcu („localhost.” to też localhost). */
export function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

/** Lokalny adres dopuszczany przez PARTNER_WEBHOOK_ALLOW_LOCAL (tylko te dwa hosty, D43). */
export function isAllowedLocalHost(host: string): boolean {
  return allowLocalWebhooks() && (host === "localhost" || host === "127.0.0.1");
}

const FORBIDDEN_NAME = /(^|\.)(localhost|local|internal)$/;

/**
 * Walidacja adresu webhooka (D43): string ≤ 2048, https, bez loginu i hasła, domyślny port, host publiczny.
 * new URL normalizuje dziwne zapisy IPv4 (0x7f000001, 2130706433, 127.1 → 127.0.0.1) i IPv6, więc
 * sprawdzamy już postać kanoniczną. Nazwy hostów sprawdza jeszcze DNS przed każdą wysyłką.
 */
export function validateWebhookUrl(raw: unknown): { ok: true; url: URL } | { ok: false; message: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, message: "Podaj url — adres https, na który wyślemy zdarzenia." };
  }
  if (raw.length > MAX_URL_LENGTH) return { ok: false, message: `Adres url może mieć najwyżej ${MAX_URL_LENGTH} znaków.` };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "Nieprawidłowy adres url." };
  }
  if (url.username || url.password) return { ok: false, message: "Adres webhooka nie może zawierać loginu ani hasła." };

  const host = bareHost(url);
  // Lokalnie (bez VERCEL_ENV): http/https na localhost i 127.0.0.1, dowolny port.
  if (isAllowedLocalHost(host) && (url.protocol === "http:" || url.protocol === "https:")) return { ok: true, url };

  if (url.protocol !== "https:") return { ok: false, message: "Adres webhooka musi zaczynać się od https://." };
  if (url.port !== "") return { ok: false, message: "Adres webhooka musi używać domyślnego portu https (443)." };
  if (isIP(host)) {
    if (!isPublicAddress(host)) return { ok: false, message: "Adres webhooka musi być publiczny — ten adres IP jest prywatny albo zarezerwowany." };
    return { ok: true, url };
  }
  if (FORBIDDEN_NAME.test(host) || !host.includes(".")) {
    return { ok: false, message: "Adres webhooka musi być publiczną domeną (nie localhost, .local ani .internal)." };
  }
  return { ok: true, url };
}

// --- Rejestracja i wyłączanie (D43) ---

/**
 * Webhook w bazie. Aktywny zajmuje jeden z 5 slotów partnera (0–4); unikalny indeks { partnerId, slot } tylko
 * dla aktywnych (db.ts, uniq_active_slot) nie wpuści szóstego nawet przy wyścigu (Z95). Wyłączenie
 * (active: false) wyjmuje webhook z indeksu i zwalnia slot. Webhooki sprzed slotów (bez pola) też liczą się do limitu.
 */
type StoredWebhook = PartnerWebhook & { slot?: number };

async function webhooksCollection() {
  return (await getDb()).collection<StoredWebhook>(PARTNER_WEBHOOKS_COLLECTION);
}

export type RegisterWebhookResult =
  | { ok: true; webhookId: string; secret: string }
  | { ok: false; status: 400 | 409; code: "VALIDATION_ERROR" | "WEBHOOK_LIMIT"; message: string };

const LIMIT_MESSAGE = `Masz już ${MAX_ACTIVE_WEBHOOKS} aktywnych webhooków.`;

/** Każda nieudana próba to slot zajęty przez równoległy POST — po 5 takich limit jest pełny. Zapas na DELETE w tle. */
const SLOT_ATTEMPTS = 2 * MAX_ACTIVE_WEBHOOKS;

/** Losowy wolny slot partnera albo null, gdy ma już 5 aktywnych. Losowy, żeby równoległe POST-y rzadziej się zderzały. */
async function freeSlot(webhooks: Awaited<ReturnType<typeof webhooksCollection>>, partnerId: string): Promise<number | null> {
  const active = await webhooks.find({ partnerId, active: true }, { projection: { slot: 1 } }).toArray();
  const taken = new Set(active.map((w) => w.slot));
  const withoutSlot = active.filter((w) => typeof w.slot !== "number").length;
  const free: number[] = [];
  for (let slot = 0; slot < MAX_ACTIVE_WEBHOOKS - withoutSlot; slot++) if (!taken.has(slot)) free.push(slot);
  return free.length > 0 ? free[randomInt(free.length)] : null;
}

/**
 * POST /api/partner/v1/webhooks (D43). body — sparsowany JSON. Limit 5 aktywnych także przy wyścigu: insert
 * z wolnym slotem; E11000 = ten slot zajął w międzyczasie równoległy POST → liczymy wolne jeszcze raz.
 */
export async function registerWebhook(partnerId: string, body: unknown): Promise<RegisterWebhookResult> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, status: 400, code: "VALIDATION_ERROR", message: "Oczekiwano obiektu JSON z polem url." };
  }
  const url = validateWebhookUrl((body as Record<string, unknown>).url);
  if (!url.ok) return { ok: false, status: 400, code: "VALIDATION_ERROR", message: url.message };

  const webhooks = await webhooksCollection();
  const webhook: PartnerWebhook = {
    _id: `wh_${randomBytes(16).toString("hex")}`,
    partnerId,
    url: url.url.toString(),
    secret: `whsec_${randomBytes(32).toString("hex")}`,
    active: true,
    createdAt: new Date(),
  };
  for (let attempt = 0; attempt < SLOT_ATTEMPTS; attempt++) {
    const slot = await freeSlot(webhooks, partnerId);
    if (slot === null) break;
    try {
      await webhooks.insertOne({ ...webhook, slot });
      return { ok: true, webhookId: webhook._id, secret: webhook.secret };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
  }
  return { ok: false, status: 409, code: "WEBHOOK_LIMIT", message: LIMIT_MESSAGE };
}

/**
 * DELETE /api/partner/v1/webhooks/:id (D43, Z88): wyłącza webhook tego partnera i anuluje czekające
 * dostawy; próba dostawy i tak sprawdza active tuż przed wysyłką. false → brak albo cudzy (404).
 */
export async function disableWebhook(partnerId: string, id: string): Promise<boolean> {
  if (!isWebhookId(id)) return false;
  const webhooks = await webhooksCollection();
  const found = await webhooks.findOneAndUpdate(
    { _id: id, partnerId },
    [{ $set: { active: false, disabledAt: { $ifNull: ["$disabledAt", "$$NOW"] } } }],
    { returnDocument: "after", projection: { _id: 1 } },
  );
  if (!found) return false;
  await (await getDb())
    .collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION)
    .updateMany({ webhookId: id, status: { $in: ["pending", "sending"] } }, { $set: { status: "cancelled" } });
  return true;
}
