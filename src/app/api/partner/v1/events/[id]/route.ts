// [E5] GET /api/partner/v1/events/:id — to samo co publiczne GET /api/events/:id, z soldOut (CONTRACT.md §3).
// Właściciel: Kamil.
import { partnerError, partnerJson } from "@/lib/errors";
import { getPartnerEventDetails } from "@/lib/partner";
import { partnerMethodNotAllowed, withPartnerApi } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = withPartnerApi<Ctx>("GET /api/partner/v1/events/:id", async (_req, _partner, { params }) => {
  const { id } = await params;
  const details = await getPartnerEventDetails(id);
  if (!details) return partnerError(404, "EVENT_NOT_FOUND", "Nie ma takiego kursu.");
  return partnerJson(details);
});

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { POST, PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/events/:id", ["GET"]);
