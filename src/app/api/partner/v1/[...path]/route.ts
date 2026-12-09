// [E5] Nieznana ścieżka pod /api/partner/v1/ → 404 NOT_FOUND w formacie partnera, po auth i limicie
// (CONTRACT.md §0c D35, §3). Właściciel: Kamil.
import { partnerError } from "@/lib/errors";
import { PARTNER_MESSAGES } from "@/lib/partner";
import { withPartnerApi } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";

const notFound = withPartnerApi("/api/partner/v1/[...path]", async () =>
  partnerError(404, "NOT_FOUND", PARTNER_MESSAGES.NOT_FOUND),
);

export { notFound as GET, notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE };
