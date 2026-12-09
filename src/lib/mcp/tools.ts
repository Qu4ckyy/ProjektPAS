// [E5] Narzędzia serwera MCP — CONTRACT.md §0c D44, §3 „MCP — narzędzia”. Właściciel: Mateusz (karta C).
// Adaptery na partner.ts (D40): ta sama logika co API partnera, kanał "mcp". Partner tylko z klucza (Z93) —
// route /api/mcp wkłada go do authInfo.extra.partnerId, argumenty narzędzi nigdy go nie ustawiają.
// Opisy narzędzi po angielsku (asystenci lepiej je rozumieją), teksty dla człowieka w wynikach po polsku.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { hasDeparted } from "@/lib/events";
import { formatDate, formatPrice, formatTime } from "@/lib/format";
import { getPartnerEventDetails, getPartnerEvents, getPartnerReservation, reservePartnerSeat } from "@/lib/partner";
import { isWindow, parseSeatId, seatLabel } from "@/lib/seats";
import type { ErrorCode, Partner, TrainEvent } from "@/lib/types";
import { FIELD_LIMITS } from "@/lib/validation";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type ToolContext = { http?: { authInfo?: { extra?: Record<string, unknown> } } };

/** Najwyżej tyle kursów w wyniku search_events (§3). */
const MAX_SEARCH_RESULTS = 20;

const INTERNAL_MESSAGE = "Wystąpił nieoczekiwany błąd. Spróbuj ponownie.";

/**
 * APP_URL bez "/" na końcu (D10) — paymentUrl i waitlistUrl nigdy z nagłówka Host. Brak albo zły → null:
 * rezerwacja bez linku do płatności jest bezużyteczna, więc reserve_seat wtedy nie rezerwuje wcale.
 */
export function appUrl(): string | null {
  const raw = process.env.APP_URL?.trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? raw : null;
  } catch {
    return null;
  }
}

function ok(data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

/** Błąd narzędzia: isError z { error: { code, message } } — nigdy wyjątek (D44, Z91). */
export function toolError(code: ErrorCode, message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }] };
}

function internalError(context: string, detail: unknown): ToolResult {
  console.error(`[mcp] ${context}:`, detail);
  return toolError("INTERNAL_ERROR", INTERNAL_MESSAGE);
}

/** Partner z authInfo.extra (ustawia go route po authenticatePartner). Brak → narzędzie odmawia. */
function partnerOf(ctx: ToolContext): Pick<Partner, "_id"> | null {
  const id = ctx.http?.authInfo?.extra?.partnerId;
  return typeof id === "string" ? { _id: id } : null;
}

/** Wyjątek w narzędziu → INTERNAL_ERROR bez szczegółów (Z12, Z91); stack tylko w logu. */
async function guarded(name: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    return internalError(name, err);
  }
}

const UNAUTHORIZED = () => toolError("UNAUTHORIZED", "Brak albo nieprawidłowy klucz API.");

// --- Formatowanie ---

/** „pt., 4 czerwca 2027, 08:15” — Europe/Warsaw (Z20). */
export function departureLocal(iso: string | Date): string {
  return `${formatDate(iso)}, ${formatTime(iso)}`;
}

const warsawDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Dzień odjazdu w Europe/Warsaw jako "YYYY-MM-DD". */
export function warsawDate(iso: string | Date): string {
  return warsawDay.format(new Date(iso));
}

/** Bez wielkości liter i polskich znaków: „Kraków” = „krakow”, „Łódź” = „lodz”. */
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/ł/g, "l").normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
}

/** "YYYY-MM-DD", który jest prawdziwą datą (2027-02-30 → false). */
function isRealDate(value: string): boolean {
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function freeSeatIds(event: TrainEvent, takenSeats: string[], soldOut: boolean): string[] {
  if (soldOut) return []; // Wolne miejsce wyprzedanego kursu czeka na kolejkę (D24, D28).
  const taken = new Set(takenSeats);
  return event.seats.filter((seatId) => !taken.has(seatId));
}

// --- Schematy wejścia ---

const eventIdSchema = z.string().trim().min(1).max(100).describe("Train connection id, e.g. ic-1500-2027-06-04");

const searchInput = z.object({
  query: z
    .string()
    .max(100)
    .optional()
    .describe("Free text matched against train number, title and stations (case and Polish accents ignored)"),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .refine(isRealDate, "date must be a real calendar date")
    .optional()
    .describe("Departure day in Europe/Warsaw, YYYY-MM-DD"),
  onlyAvailable: z.boolean().optional().describe("true = skip sold out connections"),
});

const seatsInput = z.object({ eventId: eventIdSchema });

const reserveInput = z.object({
  eventId: eventIdSchema,
  seatId: z.string().max(FIELD_LIMITS.seatId).describe('Seat id from get_seats, e.g. "1-12"'),
  customerName: z
    .string()
    .max(FIELD_LIMITS.customerName)
    .describe("Passenger's full name exactly as given by the user — never invent it"),
  email: z.string().max(FIELD_LIMITS.email).describe("User's e-mail exactly as given by the user — never invent it"),
});

const reservationInput = z.object({
  reservationId: z.string().max(100).describe("reservationId returned by reserve_seat"),
});

// --- Narzędzia ---

/**
 * Złe argumenty (schemat zod) → błąd narzędzia w naszym formacie VALIDATION_ERROR (D44, Z91), a nie goły tekst SDK.
 * SDK łapie każdy wyjątek z walidacji i handlera w prywatnym createToolError(message) — podmieniamy go na tej
 * instancji. Handlery same nigdy nie rzucają (guarded), więc tu trafia praktycznie tylko walidacja wejścia.
 * Test „złe argumenty → VALIDATION_ERROR” w tests/mcp.test.ts pilnuje, że po aktualizacji SDK to nadal działa.
 */
function installToolErrorFormat(server: McpServer): void {
  (server as unknown as { createToolError: (message: string) => ToolResult }).createToolError = (message) => {
    const validation = /^Input validation error: Invalid arguments for tool [\w-]+: ([\s\S]*)$/.exec(message);
    if (validation) return toolError("VALIDATION_ERROR", `Nieprawidłowe argumenty narzędzia: ${validation[1]}`);
    return internalError("tool", message);
  };
}

export function registerTools(server: McpServer): void {
  installToolErrorFormat(server);
  server.registerTool(
    "search_events",
    {
      title: "Search train connections",
      description:
        "Find upcoming Konduktor train connections. Use it first when the user asks for a train, a day or a route. " +
        "Returns up to 20 connections sorted by departure, with price, number of free seats and soldOut. " +
        "All dates and times are in Europe/Warsaw; departureLocal is ready to show to the user. " +
        "Departed trains are never returned.",
      inputSchema: searchInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, date, onlyAvailable }) =>
      guarded("search_events", async () => {
        const now = new Date();
        const needle = query ? normalizeText(query) : "";
        const matching = (await getPartnerEvents())
          .filter((event) => !hasDeparted(event, now))
          .filter((event) => !date || warsawDate(event.startsAt) === date)
          .filter(
            (event) =>
              !needle ||
              [event.title, event.trainNumber, event.from, event.to].some((field) =>
                normalizeText(field).includes(needle),
              ),
          );

        const events = [];
        for (const event of matching) {
          if (events.length >= MAX_SEARCH_RESULTS) break;
          const details = await getPartnerEventDetails(event._id);
          if (!details) continue;
          if (onlyAvailable && details.soldOut) continue;
          events.push({
            eventId: event._id,
            title: event.title,
            trainNumber: event.trainNumber,
            from: event.from,
            to: event.to,
            departure: event.startsAt,
            departureLocal: departureLocal(event.startsAt),
            price: event.price,
            priceLabel: formatPrice(event.price),
            freeSeats: freeSeatIds(event, details.takenSeats, details.soldOut).length,
            soldOut: details.soldOut,
          });
        }
        return ok({ events });
      }),
  );

  server.registerTool(
    "get_seats",
    {
      title: "Get free seats",
      description:
        "List free seats on one train connection (eventId from search_events), with wagon, seat number and whether " +
        "it is a window seat. If soldOut is true there are no free seats and waitlistUrl is where the user can join " +
        "the waiting list on our website.",
      inputSchema: seatsInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ eventId }) =>
      guarded("get_seats", async () => {
        const details = await getPartnerEventDetails(eventId);
        if (!details) return toolError("EVENT_NOT_FOUND", "Nie ma takiego kursu.");
        const { event, takenSeats, soldOut } = details;
        if (hasDeparted(event)) {
          return toolError("EVENT_DEPARTED", "Ten pociąg już odjechał — nie można zarezerwować miejsca.");
        }
        const base = appUrl();
        if (soldOut && !base)
          return internalError("get_seats", "Brak lub zły APP_URL — nie da się zbudować waitlistUrl.");
        // Tylko numery miejsc — nic o tym, kto je zajął (Z90).
        const freeSeats = freeSeatIds(event, takenSeats, soldOut).map((seatId) => {
          const parsed = parseSeatId(seatId);
          return {
            seatId,
            wagon: parsed?.wagon ?? null,
            seat: parsed?.seat ?? null,
            window: parsed ? isWindow(parsed.seat) : false,
            label: seatLabel(seatId),
          };
        });
        return ok({
          eventId: event._id,
          title: event.title,
          departureLocal: departureLocal(event.startsAt),
          price: event.price,
          priceLabel: formatPrice(event.price),
          soldOut,
          freeSeats,
          ...(soldOut ? { waitlistUrl: `${base}/events/${encodeURIComponent(event._id)}` } : {}),
        });
      }),
  );

  server.registerTool(
    "reserve_seat",
    {
      title: "Reserve a seat",
      description:
        "Hold one seat for the user and get a payment link. Ask the user for their full name and e-mail first and " +
        "pass them exactly — never invent or guess them. The assistant cannot pay: after reserving, always give the " +
        "user paymentUrl and tell them until when the seat is held (expiresAtLocal, Europe/Warsaw); without payment " +
        "the seat is released. Calling it again with the same data returns the same reservation.",
      inputSchema: reserveInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      guarded("reserve_seat", async () => {
        const partner = partnerOf(ctx);
        if (!partner) return UNAUTHORIZED();
        // Najpierw link — bez APP_URL nie zakładamy rezerwacji, której nikt nie opłaci.
        const base = appUrl();
        if (!base) return internalError("reserve_seat", "Brak lub zły APP_URL — nie da się zbudować paymentUrl.");

        const result = await reservePartnerSeat(partner, args, "mcp");
        if (!result.ok) return toolError(result.code, result.message);
        const until = formatTime(result.expiresAt);
        return ok({
          reservationId: result.reservationId,
          expiresAt: result.expiresAt.toISOString(),
          expiresAtLocal: until,
          amount: result.amount,
          priceLabel: formatPrice(result.amount),
          paymentUrl: `${base}/reservations/${result.reservationId}`,
          message: `Przekaż użytkownikowi link do płatności — miejsce czeka do ${until}.`,
        });
      }),
  );

  server.registerTool(
    "get_reservation",
    {
      title: "Check a reservation",
      description:
        "Check a reservation made by this assistant (reservationId from reserve_seat): held (waiting for payment, " +
        "paymentUrl included), paid (code is the ticket code) or expired. Use it when the user says they paid.",
      inputSchema: reservationInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ reservationId }, ctx) =>
      guarded("get_reservation", async () => {
        const partner = partnerOf(ctx);
        if (!partner) return UNAUTHORIZED();
        const reservation = await getPartnerReservation(partner, reservationId);
        if (!reservation) return toolError("RESERVATION_NOT_FOUND", "Nie znaleziono rezerwacji.");
        const base = appUrl();
        if (reservation.status === "held" && !base) {
          return internalError("get_reservation", "Brak lub zły APP_URL — nie da się zbudować paymentUrl.");
        }
        return ok({
          ...reservation,
          ...(reservation.status === "held" ? { paymentUrl: `${base}/reservations/${reservation.reservationId}` } : {}),
        });
      }),
  );
}
