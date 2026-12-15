// [E5] Zdarzenia dla partnerów: outbox i dostawa — CONTRACT.md §0c D41–D42, §2 partner_events
// i webhook_deliveries, §3 „Partnerzy — szczegóły”, Z82–Z86, Z88, Z89, Z95. Właściciel: Eryk (karta B).
//
// Skąd wiemy o sprzedaży i wygaśnięciu (D41): notifyPartner(reservationId) wołają acceptPayment, potwierdzenie
// partnera, odczyt rezerwacji partnera (API i MCP) i zegar co minutę (/api/cron/partner-events).
//
// Co dokończy zegar, gdy funkcja padnie (Z83) — kolejność zapisów jest taka, że każdy stan pośredni widać:
//   1. zmiana statusu rezerwacji (paid / zamknięcie) bez zdarzenia → sweepPartnerEvents (brak partner.events.*),
//   2. zdarzenie bez dostaw → to samo: flaga partner.events.* zapisywana jest DOPIERO po dostawach,
//      a ponowne notifyPartner trafia w unikalne { reservationId, type } i tylko dokłada dostawy,
//   3. dostawy bez wysyłki (pending) albo porzucone w trakcie (sending z wygasłym lockUntil) → deliverDueWebhooks.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { MongoBulkWriteError, ObjectId, type Collection } from "mongodb";
import { runAfterResponse } from "@/lib/after";
import {
  getDb,
  isDuplicateKeyError,
  PARTNER_EVENTS_COLLECTION,
  PARTNER_WEBHOOKS_COLLECTION,
  RESERVATIONS_COLLECTION,
  WEBHOOK_DELIVERIES_COLLECTION,
} from "@/lib/db";
import { settleLoyalty } from "@/lib/loyalty";
import { bareHost, isAllowedLocalHost, isPublicAddress, signPayload } from "@/lib/partnerWebhooks";
import type {
  PartnerEvent,
  PartnerEventBody,
  PartnerEventType,
  PartnerWebhook,
  Reservation,
  WebhookDelivery,
} from "@/lib/types";
import { isReservationId } from "@/lib/validation";

/** Cała próba — DNS, połączenie, TLS i odpowiedź partnera — w tym czasie, inaczej próba nieudana (D42). */
const DELIVERY_TIMEOUT_MS = 5_000;

/** Rezerwacja z MCP wygasa dla partnera 60 s po expiresAt: okno D8 plus zapas na spóźniony webhook Stripe (D41). */
const MCP_EXPIRY_GRACE_MS = 60_000;

/** Ponowienia po nieudanej próbie: 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h (D42). */
export const RETRY_SCHEDULE_MS = [60_000, 300_000, 900_000, 3_600_000, 10_800_000, 21_600_000, 43_200_000];

/** Po tylu próbach (~22 h) dostawa ma status failed. */
export const MAX_DELIVERY_ATTEMPTS = RETRY_SCHEDULE_MS.length + 1;

/** Zajęta dostawa (sending) — po tym czasie uznajemy ją za porzuconą (padła funkcja). */
const DELIVERY_LOCK_MS = 30_000;

/** Zegar (§3, Z95): najwyżej tyle rezerwacji i dostaw na przebieg, po tyle dostaw naraz. */
const SWEEP_LIMIT = 100;
const DUE_LIMIT = 50;
const DUE_CONCURRENCY = 5;

/**
 * Zegar zaczyna nową pracę (rezerwację w sweep, próbę dostawy) najwyżej przez tyle od startu przebiegu.
 * Próba trwa najwyżej DELIVERY_TIMEOUT_MS, więc odpowiedź wychodzi przed 30 s timeoutu cron-job.org;
 * to, czego nie zaczęliśmy, bierze następny przebieg za minutę.
 */
export const CLOCK_BUDGET_MS = 15_000;

const USER_AGENT = "Konduktor-Webhooks/1.0";

type Collections = {
  reservations: Collection<Reservation>;
  events: Collection<PartnerEvent>;
  webhooks: Collection<PartnerWebhook>;
  deliveries: Collection<WebhookDelivery>;
};

async function collections(): Promise<Collections> {
  const db = await getDb();
  return {
    reservations: db.collection<Reservation>(RESERVATIONS_COLLECTION),
    events: db.collection<PartnerEvent>(PARTNER_EVENTS_COLLECTION),
    webhooks: db.collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION),
    deliveries: db.collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION),
  };
}

// --- Outbox (D41) ---

/** Treść zdarzenia z §2 — jawna lista pól, bez e-maila i imienia klienta (Z89). */
function eventBody(id: string, type: PartnerEventType, createdAt: Date, doc: Reservation): PartnerEventBody {
  const base = { reservationId: doc._id.toHexString(), eventId: doc.eventId, seatId: doc.seatId };
  const channel = doc.partner!.channel;
  if (type === "ticket.purchased") {
    return {
      id,
      type,
      createdAt: createdAt.toISOString(),
      data: {
        ...base,
        code: doc.code ?? "",
        amount: doc.amount,
        paidAt: (doc.paidAt ?? createdAt).toISOString(),
        channel,
        paidWith: doc.partner?.confirmedAt ? "partner" : "customer",
      },
    };
  }
  return { id, type, createdAt: createdAt.toISOString(), data: { ...base, expiresAt: doc.expiresAt.toISOString(), channel } };
}

/** E11000 przy insertMany z ordered: false — wszystkie błędy to duplikaty (dostawa już jest). */
function onlyDuplicates(err: unknown): boolean {
  if (err instanceof MongoBulkWriteError) {
    const writeErrors = Array.isArray(err.writeErrors) ? err.writeErrors : [err.writeErrors];
    return writeErrors.length > 0 && writeErrors.every((e) => e.code === 11000);
  }
  return isDuplicateKeyError(err);
}

/**
 * Zdarzenie w outboxie (najwyżej raz na rezerwację i typ, Z84) → dostawy dla webhooków aktywnych w chwili
 * utworzenia zdarzenia → flaga partner.events.* → pierwsza próba po odpowiedzi. Zwraca true dla nowego zdarzenia.
 */
async function emit(cols: Collections, doc: Reservation, type: PartnerEventType): Promise<boolean> {
  const reservationId = doc._id.toHexString();
  const partnerId = doc.partner!.id;
  const createdAt = new Date();
  const id = `evt_${randomBytes(16).toString("hex")}`;
  let event: PartnerEvent = {
    _id: id,
    partnerId,
    reservationId,
    type,
    createdAt,
    // Body zapisane raz — każda próba wysyła te same bajty, a podpis liczy się z nich (D42).
    body: JSON.stringify(eventBody(id, type, createdAt, doc)),
  };
  let created = true;
  try {
    await cols.events.insertOne(event);
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    // Zdarzenie już jest (równoległe notifyPartner albo przerwany przebieg) — dokładamy tylko brakujące kroki.
    const existing = await cols.events.findOne({ reservationId, type });
    if (!existing) throw err;
    event = existing;
    created = false;
  }

  const targets = await cols.webhooks
    .find({ partnerId, active: true, createdAt: { $lte: event.createdAt } }, { projection: { _id: 1 } })
    .toArray();
  if (targets.length > 0) {
    try {
      await cols.deliveries.insertMany(
        targets.map((webhook) => ({
          _id: new ObjectId(),
          eventId: event._id,
          webhookId: webhook._id,
          partnerId,
          status: "pending" as const,
          attempts: 0,
          nextAttemptAt: event.createdAt,
        })),
        { ordered: false },
      );
    } catch (err) {
      if (!onlyDuplicates(err)) throw err;
    }
  }

  const flag = type === "ticket.purchased" ? "partner.events.purchased" : "partner.events.expired";
  await cols.reservations.updateOne({ _id: doc._id }, { $set: { [flag]: event.createdAt } });
  const eventId = event._id;
  await runAfterResponse("partner:deliver", () => deliverEvent(eventId));
  return created;
}

/** Granica „po czasie” dla partnera (D41): api — od razu po expiresAt, mcp — 60 s po. */
function expiryCutoff(doc: Pick<Reservation, "partner">, now: Date): Date {
  return new Date(now.getTime() - (doc.partner?.channel === "mcp" ? MCP_EXPIRY_GRACE_MS : 0));
}

/** notifyPartner bez łapania błędów — zwraca true, gdy powstało nowe zdarzenie (zegar je liczy). */
async function notify(cols: Collections, reservationId: string): Promise<boolean> {
  if (!isReservationId(reservationId)) return false;
  const _id = new ObjectId(reservationId);
  let doc = await cols.reservations.findOne({ _id });
  if (!doc?.partner) return false;

  if (doc.status !== "paid") {
    if (doc.partner.events?.expired) return false;
    const cutoff = expiryCutoff(doc, new Date());
    const lapsed = !doc.active || doc.status === "expired" || doc.expiresAt <= cutoff;
    if (!lapsed) return false;
    if (doc.active) {
      // Pobrane punkty (MCP + płatność częściowo punktami): settleLoyalty sam zamyka i oddaje punkty (D17).
      if (doc.loyalty?.spend?.status === "done") await settleLoyalty({ reservationId });
      // Atomowe zamknięcie z warunkiem czasu: od tej chwili potwierdzenie (expiresAt > teraz) i płatność
      // (held + active) jej nie przyjmą, a spóźniona płatność dostaje zwrot (D8) — Z82.
      await cols.reservations.updateOne(
        { _id, status: "held", active: true, expiresAt: { $lte: cutoff } },
        { $set: { status: "expired", active: false } },
      );
    }
    // Stan końcowy: zamknięcie mogło nie trafić, bo w międzyczasie przyszło potwierdzenie albo płatność.
    doc = await cols.reservations.findOne({ _id });
    if (!doc?.partner) return false;
  }

  if (doc.status === "paid") return doc.partner.events?.purchased ? false : emit(cols, doc, "ticket.purchased");
  if (!doc.active && !doc.partner.events?.expired) return emit(cols, doc, "reservation.expired");
  return false;
}

/**
 * Tworzy brakujące zdarzenie rezerwacji partnera (D41): paid → ticket.purchased; nieopłacona i zamknięta
 * albo po czasie → atomowe zamknięcie → reservation.expired. Rezerwacja ma najwyżej jedno z dwóch
 * zdarzeń (Z82). Nigdy nie rzuca — błąd w logu, resztę dokończy zegar (Z83).
 */
export async function notifyPartner(reservationId: string): Promise<void> {
  try {
    await notify(await collections(), reservationId);
  } catch (err) {
    console.error(`[partnerEvents] notifyPartner(${reservationId}):`, err);
  }
}

/**
 * Rezerwacje partnerów, którym należy się zdarzenie: paid albo nieopłacone i zamknięte / po czasie (D41) —
 * i bez żadnej z flag partner.events.*. Rezerwacja dostaje najwyżej jedno zdarzenie (Z82), więc „brak obu
 * flag” = „zdarzenie jeszcze nie wyszło”. Indeks partner_open_events (db.ts) ma obie flagi na początku:
 * zapytanie czyta klucze tylko otwartych rezerwacji partnerów, a nie wszystkich, jakie kiedykolwiek były.
 */
export function partnerSweepFilter(now: Date) {
  return {
    "partner.id": { $type: "string" as const },
    "partner.events.purchased": { $exists: false },
    "partner.events.expired": { $exists: false },
    $or: [
      { status: "paid" as const },
      { active: false },
      { "partner.channel": "api" as const, expiresAt: { $lte: now } },
      { "partner.channel": "mcp" as const, expiresAt: { $lte: new Date(now.getTime() - MCP_EXPIRY_GRACE_MS) } },
    ],
  };
}

/**
 * Zegar: brakujące zdarzenia rezerwacji partnerów (partnerSweepFilter), najwyżej 100 na przebieg i tylko
 * do deadline. Zwraca liczbę nowych zdarzeń.
 */
export async function sweepPartnerEvents(deadline = Date.now() + CLOCK_BUDGET_MS): Promise<number> {
  const cols = await collections();
  const missing = await cols.reservations
    .find(partnerSweepFilter(new Date()), { projection: { _id: 1 } })
    .limit(SWEEP_LIMIT)
    .toArray();
  let created = 0;
  for (const { _id } of missing) {
    if (Date.now() >= deadline) break;
    try {
      if (await notify(cols, _id.toHexString())) created++;
    } catch (err) {
      console.error(`[partnerEvents] sweep ${_id.toHexString()}:`, err);
    }
  }
  return created;
}

// --- Dostawa (D42) ---

type SendResult = { ok: true; status: number } | { ok: false; status?: number; error: string };

/** Próba nieudana przed odpowiedzią partnera; code trafia do lastError. */
class DeliveryError extends Error {
  constructor(readonly code: "blocked_address" | "dns_error" | "timeout") {
    super(code);
  }
}

/**
 * Z86 (DNS rebinding): lookup dla połączenia. Node woła go zamiast własnego rozwiązywania nazwy i łączy się
 * tylko z adresami, które tu zwrócimy — sprawdzamy więc dokładnie te adresy, z którymi będzie połączenie,
 * bez drugiego zapytania DNS (domena z TTL 0 nie podmieni adresu na 169.254.169.254 między sprawdzeniem
 * a połączeniem). Każdy adres hosta musi być publiczny; jeden prywatny blokuje całą próbę.
 * localhost przepuszczamy tylko przy PARTNER_WEBHOOK_ALLOW_LOCAL (allowLocal).
 */
function pinnedLookup(allowLocal: boolean): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { all: true, verbatim: true }).then(
      (found) => {
        if (!allowLocal && !found.every((a) => isPublicAddress(a.address))) {
          return callback(new DeliveryError("blocked_address"), "");
        }
        const family = options.family === 4 || options.family === 6 ? options.family : 0;
        const addresses = family === 0 ? found : found.filter((a) => a.family === family);
        if (addresses.length === 0) return callback(new DeliveryError("dns_error"), "");
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
      },
      () => callback(new DeliveryError("dns_error"), ""),
    );
  };
}

/**
 * POST na adres partnera. node:https zamiast fetch, bo tylko tu można podać własny lookup (bez nowej
 * zależności). Za przekierowaniem nie idzie (Z86), treści odpowiedzi nie czyta (Z89) — oddaje sam status.
 */
function post(url: URL, allowLocal: boolean, headers: Record<string, string>, body: string): Promise<number> {
  const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
  const options: RequestOptions = {
    method: "POST",
    headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
    lookup: pinnedLookup(allowLocal),
    agent: false, // nowe połączenie na każdą próbę — nic z puli połączeń sprzed sprawdzenia
    signal,
  };
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, (res) => {
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    req.on("error", (err) => reject(signal.aborted || err.name === "AbortError" ? new DeliveryError("timeout") : err));
    req.end(body);
  });
}

/** Jedna wysyłka: POST z gotowym body, nagłówki i podpis liczone przy tej próbie (D42). */
async function send(webhook: PartnerWebhook, event: PartnerEvent): Promise<SendResult> {
  let url: URL;
  try {
    url = new URL(webhook.url);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  const host = bareHost(url);
  const allowLocal = isAllowedLocalHost(host);
  if (!allowLocal && url.protocol !== "https:") return { ok: false, error: "blocked_address" };
  // Adres IP w URL: Node łączy się z nim bez lookup, więc sprawdzamy go tutaj.
  if (!allowLocal && isIP(host) && !isPublicAddress(host)) return { ok: false, error: "blocked_address" };

  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const status = await post(
      url,
      allowLocal,
      {
        "Content-Type": "application/json",
        "X-Timestamp": String(timestamp),
        "X-Signature": signPayload(webhook.secret, timestamp, event.body),
        "X-Event-Id": event._id,
        "X-Event-Type": event.type,
        "User-Agent": USER_AGENT,
      },
      event.body,
    );
    if (status >= 200 && status < 300) return { ok: true, status };
    return { ok: false, status, error: status >= 300 && status < 400 ? "redirect" : `http_${status}` };
  } catch (err) {
    return { ok: false, error: err instanceof DeliveryError ? err.code : "network_error" };
  }
}

/** Do wysłania teraz: pending z nadszłym terminem albo sending porzucone przez padniętą funkcję. */
function dueFilter(now: Date) {
  return {
    $or: [
      { status: "pending" as const, nextAttemptAt: { $lte: now } },
      { status: "sending" as const, lockUntil: { $lt: now } },
    ],
  };
}

type AttemptResult = "delivered" | "failed" | "cancelled" | "skipped";

/**
 * Jedna próba dostawy: atomowe zajęcie (attempts + 1, lockUntil) → webhook nadal active (inaczej cancelled,
 * Z88) → wysyłka → delivered / pending z następnym terminem / failed po 8. próbie. Kto nie zajął, nie wysyła.
 */
async function attemptDelivery(cols: Collections, deliveryId: ObjectId): Promise<AttemptResult> {
  const now = new Date();
  const claimed = await cols.deliveries.findOneAndUpdate(
    { _id: deliveryId, ...dueFilter(now) },
    { $set: { status: "sending", lockUntil: new Date(now.getTime() + DELIVERY_LOCK_MS) }, $inc: { attempts: 1 } },
    { returnDocument: "after" },
  );
  if (!claimed) return "skipped";
  const mine = { _id: claimed._id, status: "sending" as const, attempts: claimed.attempts };

  const [event, webhook] = await Promise.all([
    cols.events.findOne({ _id: claimed.eventId }),
    cols.webhooks.findOne({ _id: claimed.webhookId }),
  ]);
  if (!event || !webhook?.active) {
    await cols.deliveries.updateOne(mine, { $set: { status: "cancelled" }, $unset: { lockUntil: "" } });
    return "cancelled";
  }

  const result = await send(webhook, event);
  const finishedAt = new Date();
  if (result.ok) {
    await cols.deliveries.updateOne(mine, {
      $set: { status: "delivered", deliveredAt: finishedAt, lastStatus: result.status },
      $unset: { lockUntil: "", lastError: "" },
    });
    return "delivered";
  }
  const last = claimed.attempts >= MAX_DELIVERY_ATTEMPTS;
  await cols.deliveries.updateOne(mine, {
    $set: {
      status: last ? "failed" : "pending",
      // lastError — krótki kod do diagnozy, bez treści odpowiedzi partnera; nigdy nie wraca w API (Z89).
      lastError: result.error,
      ...(result.status === undefined ? {} : { lastStatus: result.status }),
      ...(last ? {} : { nextAttemptAt: new Date(finishedAt.getTime() + RETRY_SCHEDULE_MS[claimed.attempts - 1]) }),
    },
    $unset: { lockUntil: "", ...(result.status === undefined ? { lastStatus: "" } : {}) },
  });
  return "failed";
}

/** Pierwsza próba wszystkich dostaw jednego zdarzenia (po odpowiedzi API). Nigdy nie rzuca. */
export async function deliverEvent(eventId: string): Promise<void> {
  try {
    const cols = await collections();
    const due = await cols.deliveries.find({ eventId, ...dueFilter(new Date()) }, { projection: { _id: 1 } }).toArray();
    await Promise.all(due.map((delivery) => attemptDelivery(cols, delivery._id)));
  } catch (err) {
    console.error(`[partnerEvents] deliverEvent(${eventId}):`, err);
  }
}

/**
 * Zegar: zaległe dostawy (pending z nadszłym terminem, porzucone sending) — najwyżej 50, po 5 naraz, nowe
 * próby zaczynamy tylko do deadline (Z95). delivered / failed — wyniki prób w tym przebiegu.
 */
export async function deliverDueWebhooks(deadline = Date.now() + CLOCK_BUDGET_MS): Promise<{ delivered: number; failed: number }> {
  const cols = await collections();
  const due = await cols.deliveries
    .find(dueFilter(new Date()), { projection: { _id: 1 } })
    .sort({ nextAttemptAt: 1 })
    .limit(DUE_LIMIT)
    .toArray();
  const counts = { delivered: 0, failed: 0 };
  let next = 0;
  const worker = async () => {
    while (next < due.length && Date.now() < deadline) {
      const delivery = due[next++];
      try {
        const result = await attemptDelivery(cols, delivery._id);
        if (result === "delivered") counts.delivered++;
        else if (result === "failed") counts.failed++;
      } catch (err) {
        // Błąd bazy przy jednej dostawie nie zatrzymuje reszty; lockUntil sam wygaśnie.
        console.error(`[partnerEvents] dostawa ${delivery._id.toHexString()}:`, err);
      }
    }
  };
  await Promise.all(Array.from({ length: DUE_CONCURRENCY }, worker));
  return counts;
}
