// [E4] Baner nad licznikiem rezerwacji z listy oczekujących (CONTRACT.md §5, D25). Właściciel: Mateusz.
import { formatTime } from "@/lib/format";

/** „Miejsce z listy oczekujących — czeka na Ciebie do 14:32” — godzina z expiresAt (Europe/Warsaw). */
export function WaitlistOfferBanner({ expiresAt }: { expiresAt: string }) {
  return (
    <div role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-emerald-900">
      <p className="font-semibold">
        Miejsce z listy oczekujących — czeka na Ciebie do {formatTime(expiresAt)}
      </p>
      <p className="mt-1 text-sm">
        Jeśli nie zapłacisz do tej godziny, miejsce dostanie następna osoba z kolejki.
      </p>
    </div>
  );
}
