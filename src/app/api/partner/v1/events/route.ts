// [E5] GET /api/partner/v1/events — to samo co publiczne GET /api/events (CONTRACT.md §3). Właściciel: Kamil.
import { partnerJson } from "@/lib/errors";
import { getPartnerEvents } from "@/lib/partner";
import { withPartnerApi } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";

export const GET = withPartnerApi("GET /api/partner/v1/events", async () => partnerJson(await getPartnerEvents()));
