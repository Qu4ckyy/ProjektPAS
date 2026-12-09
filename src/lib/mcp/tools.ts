// [E5] Narzędzia serwera MCP — CONTRACT.md §0c D44, §3 „MCP — narzędzia”. Właściciel: Mateusz (karta C).
// Adaptery na partner.ts (D40): ta sama logika co API partnera, kanał "mcp". Partner tylko z klucza (Z93).
// SZKIELET — pełne wyniki (departureLocal, priceLabel, filtry search_events, wagon/okno w get_seats) robi M2.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { formatPrice, formatTime } from "@/lib/format";
import { getPartnerEventDetails, getPartnerEvents, getPartnerReservation, reservePartnerSeat } from "@/lib/partner";
import type { ErrorCode, Partner } from "@/lib/types";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** APP_URL bez "/" na końcu — paymentUrl nigdy z nagłówka Host (D10, D44). */
export function appUrl(): string {
  return (process.env.APP_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
}

function ok(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/** Błąd narzędzia: isError z { error: { code, message } } — nigdy wyjątek (D44, Z91). */
export function toolError(code: ErrorCode, message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
  };
}

/** Partner z authInfo.extra — ustawia go route /api/mcp po authenticatePartner. */
function partnerOf(ctx: { http?: { authInfo?: { extra?: Record<string, unknown> } } }): Pick<Partner, "_id"> | null {
  const id = ctx.http?.authInfo?.extra?.partnerId;
  return typeof id === "string" ? { _id: id } : null;
}

/** Wyjątek w narzędziu → INTERNAL_ERROR bez szczegółów (Z12). */
async function guarded(name: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    console.error(`[mcp] ${name}:`, err);
    return toolError("INTERNAL_ERROR", "Wystąpił nieoczekiwany błąd. Spróbuj ponownie.");
  }
}

const UNAUTHORIZED = () => toolError("UNAUTHORIZED", "Brak albo nieprawidłowy klucz API.");

export function registerTools(server: McpServer): void {
  server.registerTool(
    "search_events",
    {
      title: "Search train connections",
      description: "List upcoming train connections sold by Konduktor, with price and free seat count.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      guarded("search_events", async () => {
        const events = await getPartnerEvents();
        return ok({
          events: events.slice(0, 20).map((e) => ({
            eventId: e._id,
            title: e.title,
            departure: e.startsAt,
            price: e.price,
            priceLabel: formatPrice(e.price),
          })),
        });
      }),
  );

  server.registerTool(
    "get_seats",
    {
      title: "Get free seats",
      description: "List free seats on one train connection.",
      inputSchema: z.object({ eventId: z.string().max(100) }),
      annotations: { readOnlyHint: true },
    },
    async ({ eventId }) =>
      guarded("get_seats", async () => {
        const details = await getPartnerEventDetails(eventId);
        if (!details) return toolError("EVENT_NOT_FOUND", "Nie ma takiego kursu.");
        const taken = new Set(details.takenSeats);
        return ok({
          eventId,
          title: details.event.title,
          soldOut: details.soldOut,
          freeSeats: details.soldOut
            ? []
            : details.event.seats.filter((s) => !taken.has(s)).map((seatId) => ({ seatId })),
        });
      }),
  );

  server.registerTool(
    "reserve_seat",
    {
      title: "Reserve a seat",
      description:
        "Hold a seat for the user and return a payment link. Ask the user for their name and e-mail — never make them up.",
      inputSchema: z.object({
        eventId: z.string(),
        seatId: z.string(),
        customerName: z.string(),
        email: z.string(),
      }),
    },
    async (args, ctx) =>
      guarded("reserve_seat", async () => {
        const partner = partnerOf(ctx);
        if (!partner) return UNAUTHORIZED();
        const result = await reservePartnerSeat(partner, args, "mcp");
        if (!result.ok) return toolError(result.code, result.message);
        const local = formatTime(result.expiresAt);
        return ok({
          reservationId: result.reservationId,
          expiresAt: result.expiresAt.toISOString(),
          expiresAtLocal: local,
          amount: result.amount,
          priceLabel: formatPrice(result.amount),
          paymentUrl: `${appUrl()}/reservations/${result.reservationId}`,
          message: `Przekaż użytkownikowi link do płatności — miejsce czeka do ${local}.`,
        });
      }),
  );

  server.registerTool(
    "get_reservation",
    {
      title: "Check a reservation",
      description: "Check the status of a reservation made by this assistant (held, paid or expired).",
      inputSchema: z.object({ reservationId: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ reservationId }, ctx) =>
      guarded("get_reservation", async () => {
        const partner = partnerOf(ctx);
        if (!partner) return UNAUTHORIZED();
        const reservation = await getPartnerReservation(partner, reservationId);
        if (!reservation) return toolError("RESERVATION_NOT_FOUND", "Nie znaleziono rezerwacji.");
        return ok({
          ...reservation,
          ...(reservation.status === "held"
            ? {
                paymentUrl: `${appUrl()}/reservations/${reservation.reservationId}`,
              }
            : {}),
        });
      }),
  );
}
