// Maile przez Resend (karta C) — CONTRACT.md §0a D19, D21, §3 „Mail z biletem”, Z46–Z48;
// [E4] §0b D25, D29, §3 „Mail z ofertą”, Z65, Z67, Z68, Z73, Z74. Właściciel: Mateusz.
// Wysyłka raz: atomowe zajęcie ticketEmail / offerEmail + Idempotency-Key w Resend. Błąd maila nigdy nie psuje
// biletu; mail z ofertą, który nie dojdzie, oddaje miejsce następnej osobie (markOfferUndeliverable).
import { ObjectId, type Collection } from "mongodb";
import { getDb, RESEND_EVENTS_COLLECTION, RESERVATIONS_COLLECTION, WAITLIST_COLLECTION } from "@/lib/db";
import { getEvent } from "@/lib/events";
import { formatDate, formatPrice, formatTime } from "@/lib/format";
import { formatPoints } from "@/lib/points";
import { seatLabel } from "@/lib/seats";
import {
  WAITLIST_ID_REGEX,
  type Reservation,
  type ResendEventLog,
  type TrainEvent,
  type WaitlistEntry,
} from "@/lib/types";

export type MailProvider = "resend" | "log";

const RESEND_URL = "https://api.resend.com/emails";
const DEFAULT_FROM = "Konduktor <onboarding@resend.dev>";
const SEND_TIMEOUT_MS = 10_000;

/** Po tylu próbach zostaje "failed" (CONTRACT.md §3). */
export const MAX_EMAIL_ATTEMPTS = 5;

/** Wysyłka "sending" dłużej niż tyle = przerwana (padła funkcja); Idempotency-Key i tak nie wyśle drugi raz. */
const STALE_SENDING_MS = 2 * 60_000;

/** Ile zaległych maili na jeden przebieg crona. */
const RETRY_BATCH = 20;

/** [E4] Oferta bez offerEmail dłużej niż tyle od updatedAt = runAfterResponse nie ruszył, wysyła zegar. */
const OFFER_EMAIL_PICKUP_MS = 30_000;

/** [E4] Provider log działa tylko lokalnie (D21) — bez APP_URL link w konsoli prowadzi na localhost. */
const LOCAL_BASE_URL = "http://localhost:3000";

/** log tylko poza produkcją Vercela (D21); domyślnie log lokalnie, resend na produkcji. */
export function mailProvider(): MailProvider {
  const raw = process.env.MAIL_PROVIDER?.trim().toLowerCase();
  if (process.env.VERCEL_ENV === "production") {
    if (raw && raw !== "resend") console.error(`[mail] MAIL_PROVIDER=${raw} jest niedozwolone na produkcji — używam resend.`);
    return "resend";
  }
  return raw === "resend" ? "resend" : "log";
}

async function reservationsCollection(): Promise<Collection<Reservation>> {
  return (await getDb()).collection<Reservation>(RESERVATIONS_COLLECTION);
}

/** Klucz idempotencji Resend — ten sam przy każdej próbie (Z46). */
export function ticketEmailIdempotencyKey(reservationId: string): string {
  return `ticket-${reservationId}`;
}

/** [E4] Klucz idempotencji maila z ofertą — jeden mail na rezerwację oferty (Z68). */
export function offerEmailIdempotencyKey(reservationId: string): string {
  return `offer-${reservationId}`;
}

/**
 * Adres aplikacji do linku w mailu — z APP_URL, nigdy z nagłówka Host (D10). Celowo nie z checkout.ts:
 * checkout → reservations → payments → mail zrobiłoby cykl importów.
 */
function appBaseUrl(): string | null {
  const raw = process.env.APP_URL?.trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? raw : null;
  } catch {
    return null;
  }
}

// --- Treść (Z48) ---

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escape wszystkiego, co pochodzi od klienta albo z bazy — imię nie może wstrzyknąć HTML ani linku. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

export type TicketEmailContent = { subject: string; html: string; text: string };

type TicketEmailData = Pick<
  Reservation,
  "code" | "customerName" | "seatId" | "amount" | "pointsUsed" | "cardAmount" | "pointsEarned"
>;

/** Temat, HTML i wersja tekstowa maila z biletem. baseUrl null → bez linku. */
export function buildTicketEmail(doc: TicketEmailData, event: TrainEvent, baseUrl: string | null): TicketEmailContent {
  const code = doc.code ?? "";
  const pointsUsed = doc.pointsUsed ?? 0;
  const cardAmount = doc.cardAmount ?? doc.amount - pointsUsed;
  const pointsEarned = doc.pointsEarned ?? 0;
  const ticketUrl = baseUrl ? `${baseUrl}/reservations/${encodeURIComponent(code)}` : null;

  const rows: [string, string][] = [
    ["Pociąg", `${event.trainNumber} ${event.from} → ${event.to}`],
    ["Odjazd", `${formatDate(event.startsAt)}, ${formatTime(event.startsAt)}`],
    ["Przyjazd", formatTime(event.arrivesAt)],
    ["Miejsce", seatLabel(doc.seatId)],
    ["Pasażer", doc.customerName],
  ];
  const payment: [string, string][] = [
    ["Zapłacono kartą", formatPrice(cardAmount)],
    ...(pointsUsed > 0
      ? ([["Zapłacono punktami", `${formatPoints(pointsUsed)} (${formatPrice(pointsUsed)})`]] as [string, string][])
      : []),
    ["Zebrane punkty", formatPoints(pointsEarned)],
  ];

  const subject = `Bilet ${code} — ${event.trainNumber} ${event.from} → ${event.to}`;

  const text = [
    "Dziękujemy za zakup biletu w Konduktorze.",
    "",
    `Kod biletu: ${code}`,
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    ...payment.map(([label, value]) => `${label}: ${value}`),
    ...(ticketUrl ? ["", `Bilet online: ${ticketUrl}`] : []),
    "",
    "Pokaż kod biletu konduktorowi.",
  ].join("\n");

  const tableRows = (items: [string, string][]) =>
    items
      .map(
        ([label, value]) =>
          `<tr><td style="padding:4px 12px 4px 0;color:#525252">${escapeHtml(label)}</td>` +
          `<td style="padding:4px 0;font-weight:600;color:#171717">${escapeHtml(value)}</td></tr>`,
      )
      .join("");

  const html = `<!doctype html>
<html lang="pl">
<body style="margin:0;padding:24px;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e5e5">
    <div style="background:#047857;color:#ffffff;padding:16px 20px;font-size:18px;font-weight:700">Konduktor · bilet kolejowy</div>
    <div style="padding:20px">
      <p style="margin:0 0 16px;color:#171717">Dziękujemy za zakup biletu.</p>
      <p style="margin:0;color:#525252;font-size:12px;text-transform:uppercase;letter-spacing:1px">Kod biletu</p>
      <p style="margin:4px 0 16px;font-family:'Courier New',monospace;font-size:28px;font-weight:700;letter-spacing:4px;color:#171717">${escapeHtml(code)}</p>
      <table style="border-collapse:collapse;font-size:14px">${tableRows(rows)}</table>
      <hr style="border:none;border-top:1px dashed #d4d4d4;margin:16px 0">
      <table style="border-collapse:collapse;font-size:14px">${tableRows(payment)}</table>
      ${
        ticketUrl
          ? `<p style="margin:20px 0 0"><a href="${escapeHtml(ticketUrl)}" style="display:inline-block;background:#047857;color:#ffffff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600">Otwórz bilet</a></p>`
          : ""
      }
      <p style="margin:20px 0 0;color:#737373;font-size:12px">Pokaż kod biletu konduktorowi.</p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

// --- Wysyłka (wspólna dla biletu i oferty) ---

type SendOutcome =
  | { status: "sent"; resendId: string }
  /** config: brak klucza — awaria po naszej stronie, nie adresu (bez markOfferUndeliverable). */
  | { status: "retry" | "failed"; error: string; config?: boolean };

export type ResendTag = { name: string; value: string };

type ResendMessage = { to: string; content: TicketEmailContent; idempotencyKey: string; tags?: ResendTag[] };

/**
 * Jedno wywołanie POST /emails i klasyfikacja odpowiedzi (CONTRACT.md §3): 2xx sent, 409 idempotencji = już
 * wysłany, 429 / 5xx / sieć retry, inne 4xx failed. Timeout 10 s. Treść błędu Resend tylko w lastError i logu.
 */
async function sendViaResend(message: ResendMessage): Promise<SendOutcome> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) return { status: "failed", error: "Brak RESEND_API_KEY", config: true };

  let res: Response;
  try {
    res = await fetch(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": message.idempotencyKey,
      },
      body: JSON.stringify({
        from: process.env.MAIL_FROM?.trim() || DEFAULT_FROM,
        to: [message.to],
        subject: message.content.subject,
        html: message.content.html,
        text: message.content.text,
        ...(message.tags ? { tags: message.tags } : {}),
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    return { status: "retry", error: `Sieć: ${err instanceof Error ? err.name : "błąd"}` };
  }

  let body: { id?: unknown; name?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // Treść błędu bywa pusta — liczy się kod HTTP.
  }
  const name = typeof body.name === "string" ? body.name : "";
  if (res.ok) return { status: "sent", resendId: typeof body.id === "string" ? body.id : "" };
  // Ten sam klucz już wysłał mail (albo wysyła go równolegle) — drugiego nie będzie.
  if (res.status === 409 && (name === "invalid_idempotent_request" || name === "concurrent_idempotent_requests")) {
    return { status: "sent", resendId: "" };
  }
  const error = `HTTP ${res.status}${name ? ` ${name}` : ""}`;
  if (res.status === 429 || res.status >= 500) return { status: "retry", error };
  return { status: "failed", error };
}

/** Atomowe zajęcie wysyłki: brak, retry albo przerwane sending — tylko dla opłaconej (Z46). */
async function claimTicketEmail(reservations: Collection<Reservation>, _id: ObjectId): Promise<Reservation | null> {
  const now = new Date();
  return reservations.findOneAndUpdate(
    {
      _id,
      status: "paid",
      $or: [
        { ticketEmail: { $exists: false } },
        { "ticketEmail.status": "retry", "ticketEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS } },
        {
          "ticketEmail.status": "sending",
          "ticketEmail.at": { $lt: new Date(now.getTime() - STALE_SENDING_MS) },
          "ticketEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS },
        },
      ],
    },
    { $set: { "ticketEmail.status": "sending", "ticketEmail.at": now }, $inc: { "ticketEmail.attempts": 1 } },
    { returnDocument: "after" },
  );
}

/** Mail z biletem dla opłaconej rezerwacji — raz (Z46). Nigdy nie rzuca: bilet działa bez maila (Z47). */
export async function sendTicketEmail(reservationId: string): Promise<void> {
  try {
    if (!ObjectId.isValid(reservationId)) return;
    const reservations = await reservationsCollection();
    const _id = new ObjectId(reservationId);
    const doc = await claimTicketEmail(reservations, _id);
    if (!doc?.code) return;

    const event = await getEvent(doc.eventId);
    if (!event) {
      await reservations.updateOne(
        { _id },
        { $set: { "ticketEmail.status": "failed", "ticketEmail.lastError": "Brak kursu" } },
      );
      return;
    }
    const content = buildTicketEmail(doc, event, appBaseUrl());

    let outcome: SendOutcome;
    if (mailProvider() === "log") {
      console.log(`[mail] (log) do ${doc.email}: ${content.subject}\n${content.text}`);
      outcome = { status: "sent", resendId: "log" };
    } else {
      outcome = await sendViaResend({
        to: doc.email,
        content,
        idempotencyKey: ticketEmailIdempotencyKey(reservationId),
      });
    }

    if (outcome.status === "sent") {
      await reservations.updateOne(
        { _id },
        { $set: { "ticketEmail.status": "sent", "ticketEmail.resendId": outcome.resendId, "ticketEmail.at": new Date() } },
      );
      return;
    }
    const status = outcome.status === "retry" && doc.ticketEmail!.attempts < MAX_EMAIL_ATTEMPTS ? "retry" : "failed";
    console.error(`[mail] Bilet ${reservationId}: ${outcome.error} → ${status} (próba ${doc.ticketEmail!.attempts}).`);
    await reservations.updateOne(
      { _id },
      { $set: { "ticketEmail.status": status, "ticketEmail.lastError": outcome.error, "ticketEmail.at": new Date() } },
    );
  } catch (err) {
    console.error(`[mail] Nie udało się wysłać biletu ${reservationId}:`, err);
  }
}

/** Dzienny cron (i ponowienia): zaległe retry, przerwane sending i nigdy niezaczęte. Zwraca liczbę wysłanych. */
export async function retryTicketEmails(): Promise<number> {
  const reservations = await reservationsCollection();
  const staleBefore = new Date(Date.now() - STALE_SENDING_MS);
  const pending = await reservations
    .find(
      {
        status: "paid",
        $or: [
          { "ticketEmail.status": "retry", "ticketEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS } },
          {
            "ticketEmail.status": "sending",
            "ticketEmail.at": { $lt: staleBefore },
            "ticketEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS },
          },
          // after() padło, zanim ktoś zajął wysyłkę — mail nigdy nie ruszył (uwaga Eryka do PR #19).
          { ticketEmail: { $exists: false }, paidAt: { $lt: staleBefore } },
        ],
      },
      { projection: { _id: 1 } },
    )
    .limit(RETRY_BATCH)
    .toArray();

  let sent = 0;
  for (const { _id } of pending) {
    await sendTicketEmail(_id.toHexString());
    const after = await reservations.findOne({ _id }, { projection: { ticketEmail: 1 } });
    if (after?.ticketEmail?.status === "sent") sent++;
  }
  return sent;
}

// --- [E4] Mail z ofertą z listy oczekujących (karta C, D29) ---

type OfferEmailData = Pick<WaitlistEntry, "customerName" | "seatId" | "reservationId" | "offerExpiresAt">;

/**
 * Temat, HTML i tekst maila z ofertą (§3 „Mail z ofertą”). Dane klienta przez escape (Z74), link tylko z
 * baseUrl (APP_URL), bez obrazków. Godziny w Europe/Warsaw.
 */
export function buildOfferEmail(entry: OfferEmailData, event: TrainEvent, baseUrl: string): TicketEmailContent {
  const until = formatTime(entry.offerExpiresAt ?? new Date());
  const payUrl = `${baseUrl}/reservations/${encodeURIComponent(entry.reservationId ?? "")}`;
  const route = `${event.trainNumber} ${event.from} → ${event.to}`;

  const rows: [string, string][] = [
    ["Pociąg", route],
    ["Odjazd", `${formatDate(event.startsAt)}, ${formatTime(event.startsAt)}`],
    ["Miejsce", seatLabel(entry.seatId ?? "")],
    ["Cena", formatPrice(event.price)],
  ];

  const subject = `Zwolniło się miejsce — ${route}, zapłać do ${until}`;

  const text = [
    `Dzień dobry, ${entry.customerName}!`,
    "",
    "Zwolniło się miejsce, na które czekasz na liście oczekujących.",
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    `Miejsce czeka na Ciebie do ${until}.`,
    `Zapłać tutaj: ${payUrl}`,
    "",
    "Możesz zapłacić częściowo punktami.",
    "Jeśli nie zapłacisz do tej godziny, miejsce dostanie następna osoba z kolejki.",
  ].join("\n");

  const tableRows = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#525252">${escapeHtml(label)}</td>` +
        `<td style="padding:4px 0;font-weight:600;color:#171717">${escapeHtml(value)}</td></tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html lang="pl">
<body style="margin:0;padding:24px;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e5e5">
    <div style="background:#047857;color:#ffffff;padding:16px 20px;font-size:18px;font-weight:700">Konduktor · zwolniło się miejsce</div>
    <div style="padding:20px">
      <p style="margin:0 0 12px;color:#171717">Dzień dobry, ${escapeHtml(entry.customerName)}!</p>
      <p style="margin:0 0 16px;color:#171717">Zwolniło się miejsce, na które czekasz na liście oczekujących.</p>
      <table style="border-collapse:collapse;font-size:14px">${tableRows}</table>
      <p style="margin:20px 0 0;font-size:16px;color:#171717">Miejsce czeka na Ciebie do <strong>${escapeHtml(until)}</strong>.</p>
      <p style="margin:16px 0 0"><a href="${escapeHtml(payUrl)}" style="display:inline-block;background:#047857;color:#ffffff;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:600">Przejdź do płatności</a></p>
      <p style="margin:16px 0 0;color:#525252;font-size:14px">Możesz zapłacić częściowo punktami.</p>
      <p style="margin:8px 0 0;color:#737373;font-size:12px">Jeśli nie zapłacisz do tej godziny, miejsce dostanie następna osoba z kolejki.</p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

/**
 * markOfferUndeliverable (karta B) ładowany przy wywołaniu, nie importem na górze: offers.ts importuje
 * sendOfferEmail z mail.ts, więc statyczny import w drugą stronę robiłby cykl offers ↔ mail. Cykl działa
 * w Next, ale psuje vi.mock("@/lib/mail") w testach karty B (offers.ts dostaje wtedy prawdziwy moduł).
 */
async function markOfferUndeliverable(waitlistId: string, reason: "bounced" | "failed"): Promise<void> {
  const offers = await import("@/lib/offers");
  await offers.markOfferUndeliverable(waitlistId, reason);
}

async function waitlistCollection(): Promise<Collection<WaitlistEntry>> {
  return (await getDb()).collection<WaitlistEntry>(WAITLIST_COLLECTION);
}

/**
 * Atomowe zajęcie maila z ofertą (Z68): tylko offered z ważną ofertą, offerEmail brak / retry / przerwane
 * sending (> 2 min), najwyżej MAX_EMAIL_ATTEMPTS prób. Wygrywa jeden — tylko on woła Resend.
 */
async function claimOfferEmail(waitlist: Collection<WaitlistEntry>, waitlistId: string): Promise<WaitlistEntry | null> {
  const now = new Date();
  return waitlist.findOneAndUpdate(
    {
      _id: waitlistId,
      status: "offered",
      offerExpiresAt: { $gt: now },
      $or: [
        { offerEmail: { $exists: false } },
        { "offerEmail.status": "retry", "offerEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS } },
        {
          "offerEmail.status": "sending",
          "offerEmail.at": { $lt: new Date(now.getTime() - STALE_SENDING_MS) },
          "offerEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS },
        },
      ],
    },
    { $set: { "offerEmail.status": "sending", "offerEmail.at": now }, $inc: { "offerEmail.attempts": 1 } },
    { returnDocument: "after" },
  );
}

/** Koniec próby: status maila (tylko jeśli nikt — np. webhook — nie zmienił go w międzyczasie). */
async function finishOfferEmail(
  waitlist: Collection<WaitlistEntry>,
  waitlistId: string,
  set: Record<string, unknown>,
): Promise<boolean> {
  const result = await waitlist.updateOne(
    { _id: waitlistId, "offerEmail.status": "sending" },
    { $set: { ...set, "offerEmail.at": new Date() } },
  );
  return result.modifiedCount === 1;
}

/**
 * Odbicie szybsze niż nasz zapis resendId (Z67): webhook zapisał je jako unmatched — stosujemy je teraz.
 */
async function applyEarlyBounce(waitlist: Collection<WaitlistEntry>, waitlistId: string, resendId: string): Promise<void> {
  const events = (await getDb()).collection<ResendEventLog>(RESEND_EVENTS_COLLECTION);
  const early = await events.findOne({ emailId: resendId, outcome: "unmatched" });
  if (!early) return;
  console.error(`[mail] Oferta ${waitlistId}: odbicie (${early.type}) przyszło przed zapisem resendId → niedoręczona.`);
  await waitlist.updateOne({ _id: waitlistId }, { $set: { "offerEmail.status": "bounced", "offerEmail.at": new Date() } });
  await events.updateOne({ _id: early._id }, { $set: { outcome: "offer_undeliverable" } });
  await markOfferUndeliverable(waitlistId, "bounced");
}

/**
 * Mail z ofertą dla zapisu offered z ważną ofertą — raz (Z68). Nigdy nie rzuca.
 * Wynik: sent; 429 / 5xx / sieć → retry (po MAX_EMAIL_ATTEMPTS → failed + markOfferUndeliverable);
 * inne 4xx → failed + markOfferUndeliverable; brak klucza albo APP_URL → failed bez markOfferUndeliverable
 * (awaria konfiguracji, nie adresu — oferta czeka jak zwykła rezerwacja).
 */
export async function sendOfferEmail(waitlistId: string): Promise<void> {
  try {
    if (typeof waitlistId !== "string" || !WAITLIST_ID_REGEX.test(waitlistId)) return;
    const waitlist = await waitlistCollection();
    const entry = await claimOfferEmail(waitlist, waitlistId);
    if (!entry) return;
    const attempts = entry.offerEmail?.attempts ?? 1;

    const event = await getEvent(entry.eventId);
    if (!event) {
      console.error(`[mail] Oferta ${waitlistId}: brak kursu ${entry.eventId}.`);
      await finishOfferEmail(waitlist, waitlistId, { "offerEmail.status": "failed", "offerEmail.lastError": "Brak kursu" });
      return;
    }

    const provider = mailProvider();
    const baseUrl = appBaseUrl() ?? (provider === "log" ? LOCAL_BASE_URL : null);
    if (!baseUrl) {
      // Mail z ofertą bez linku do zapłaty jest bezużyteczny — nie wysyłamy.
      console.error(`[mail] Oferta ${waitlistId}: brak APP_URL — mail nie wysłany.`);
      await finishOfferEmail(waitlist, waitlistId, { "offerEmail.status": "failed", "offerEmail.lastError": "Brak APP_URL" });
      return;
    }
    const content = buildOfferEmail(entry, event, baseUrl);

    let outcome: SendOutcome;
    if (provider === "log") {
      console.log(`[mail] (log) oferta do ${entry.email}: ${content.subject}\n${content.text}`);
      outcome = { status: "sent", resendId: "log" };
    } else {
      outcome = await sendViaResend({
        to: entry.email,
        content,
        idempotencyKey: offerEmailIdempotencyKey(entry.reservationId ?? waitlistId),
        tags: [
          { name: "kind", value: "offer" },
          { name: "waitlist_id", value: waitlistId },
        ],
      });
    }

    if (outcome.status === "sent") {
      const set: Record<string, unknown> = { "offerEmail.status": "sent" };
      if (outcome.resendId) set["offerEmail.resendId"] = outcome.resendId;
      if (await finishOfferEmail(waitlist, waitlistId, set)) {
        if (outcome.resendId && outcome.resendId !== "log") await applyEarlyBounce(waitlist, waitlistId, outcome.resendId);
      }
      return;
    }

    if (outcome.config) {
      console.error(`[mail] Oferta ${waitlistId}: ${outcome.error} — mail nie wysłany (konfiguracja).`);
      await finishOfferEmail(waitlist, waitlistId, { "offerEmail.status": "failed", "offerEmail.lastError": outcome.error });
      return;
    }
    const status = outcome.status === "retry" && attempts < MAX_EMAIL_ATTEMPTS ? "retry" : "failed";
    console.error(`[mail] Oferta ${waitlistId}: ${outcome.error} → ${status} (próba ${attempts}).`);
    const finished = await finishOfferEmail(waitlist, waitlistId, {
      "offerEmail.status": status,
      "offerEmail.lastError": outcome.error,
    });
    // Mail nie dojdzie (Z65): miejsce od razu dla następnej osoby (D29).
    if (finished && status === "failed") await markOfferUndeliverable(waitlistId, "failed");
  } catch (err) {
    console.error(`[mail] Nie udało się wysłać oferty ${waitlistId}:`, err);
  }
}

/**
 * Zaległe maile z ofertą (zegar co minutę, §3): offered z ważną ofertą i offerEmail retry, bez offerEmail
 * dłużej niż 30 s od updatedAt albo przerwane sending (> 2 min). Najwyżej RETRY_BATCH. Zwraca liczbę wysłanych.
 */
export async function retryOfferEmails(): Promise<number> {
  const waitlist = await waitlistCollection();
  const now = Date.now();
  const pending = await waitlist
    .find(
      {
        status: "offered",
        offerExpiresAt: { $gt: new Date(now) },
        $or: [
          { "offerEmail.status": "retry", "offerEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS } },
          { offerEmail: { $exists: false }, updatedAt: { $lt: new Date(now - OFFER_EMAIL_PICKUP_MS) } },
          {
            "offerEmail.status": "sending",
            "offerEmail.at": { $lt: new Date(now - STALE_SENDING_MS) },
            "offerEmail.attempts": { $lt: MAX_EMAIL_ATTEMPTS },
          },
        ],
      },
      { projection: { _id: 1 } },
    )
    .limit(RETRY_BATCH)
    .toArray();

  let sent = 0;
  for (const { _id } of pending) {
    await sendOfferEmail(_id);
    const after = await waitlist.findOne({ _id }, { projection: { offerEmail: 1 } });
    if (after?.offerEmail?.status === "sent") sent++;
  }
  return sent;
}
