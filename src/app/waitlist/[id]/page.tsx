// [E4] Strona kolejki /waitlist/<waitlistId> (CONTRACT.md §5). Właściciel: Kamil.
// Stan bierze z GET /api/waitlist/:id (co 5 s) — adres strony to jedyny klucz do zapisu (D33).
import type { Metadata } from "next";
import { WaitlistView } from "@/components/waitlist/WaitlistView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Lista oczekujących" };

type Props = { params: Promise<{ id: string }> };

export default async function WaitlistPage({ params }: Props) {
  const { id } = await params;
  return (
    <div className="mx-auto max-w-xl space-y-6">
      <h1 className="text-2xl font-bold">Lista oczekujących</h1>
      <WaitlistView waitlistId={id} />
    </div>
  );
}
