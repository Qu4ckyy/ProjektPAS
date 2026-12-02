// GET /api/events/:id — CONTRACT.md §3. Właściciel: Kamil. takenSeats liczy Eryk (getTakenSeats).
// [E4] Najpierw przesuwa kolejkę (processWaitlist), potem soldOut (D24).
import { NextResponse } from "next/server";
import { jsonError, withErrorHandling } from "@/lib/errors";
import { getEvent } from "@/lib/events";
import type { EventDetailsResponse } from "@/lib/types";
import { getEventAvailability } from "@/lib/waitlist";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

type Ctx = { params: Promise<{ id: string }> };

export const GET = withErrorHandling("GET /api/events/:id", async (_req: Request, { params }: Ctx) => {
  const { id } = await params;
  const event = await getEvent(id);
  if (!event) return jsonError(404, "EVENT_NOT_FOUND", "Nie ma takiego kursu.");
  const { takenSeats, soldOut } = await getEventAvailability(event);
  const body: EventDetailsResponse = { event, takenSeats, soldOut };
  return NextResponse.json(body, { headers: NO_STORE });
});
