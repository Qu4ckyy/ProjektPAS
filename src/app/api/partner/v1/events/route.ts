// [E5] GET /api/partner/v1/events — to samo co publiczne GET /api/events (CONTRACT.md §3). Właściciel: Kamil.
import { partnerJson } from "@/lib/errors";
import { getPartnerEvents } from "@/lib/partner";
import { partnerMethodNotAllowed, withPartnerApi } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";

export const GET = withPartnerApi("GET /api/partner/v1/events", async () => partnerJson(await getPartnerEvents()));

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { POST, PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/events", ["GET"]);
