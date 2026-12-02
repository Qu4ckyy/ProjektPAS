"use client";
// [E4] Strona kolejki /waitlist/<id>: status, pozycja, „Wypisz mnie”, oferta (CONTRACT.md §5). Właściciel: Kamil.
// STUB — minimalna wersja ze szkieletu; Kamil dopracowuje w K4 (wszystkie stany z §5, potwierdzenie wypisania).
// Adres strony to jedyny klucz do zapisu (D33) — żadnego localStorage.
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, NETWORK_MESSAGE } from "@/components/reservation/api";
import { formatTime } from "@/lib/format";
import type { WaitlistResponse } from "@/lib/types";

const POLL_INTERVAL_MS = 5_000;

type State =
  | { kind: "loading" }
  | { kind: "notFound" }
  | { kind: "error"; message: string }
  | { kind: "ready"; entry: WaitlistResponse };

const FINAL = new Set<WaitlistResponse["status"]>(["done", "left", "missed"]);

export function WaitlistView({ waitlistId }: { waitlistId: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [leaving, setLeaving] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const leavingRef = useRef(false);

  const load = useCallback(async () => {
    // Bez nakładania żądań: poprzednie jeszcze trwa → pomijamy ten takt.
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    const res = await apiFetch<WaitlistResponse>(`/api/waitlist/${encodeURIComponent(waitlistId)}`, {
      signal: controller.signal,
    });
    if (inFlight.current === controller) inFlight.current = null;
    if (controller.signal.aborted) return;
    if (res.kind === "ok") return setState({ kind: "ready", entry: res.data });
    if (res.kind === "network") return setState((s) => (s.kind === "ready" ? s : { kind: "error", message: NETWORK_MESSAGE }));
    if (res.status === 404) return setState({ kind: "notFound" });
    setState((s) => (s.kind === "ready" ? s : { kind: "error", message: res.error.message }));
  }, [waitlistId]);

  const finished = state.kind === "notFound" || (state.kind === "ready" && FINAL.has(state.entry.status));

  useEffect(() => {
    void load();
    if (finished) return;
    const timer = setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [load, finished]);

  async function leave() {
    if (leavingRef.current) return;
    if (!window.confirm("Na pewno wypisać Cię z listy oczekujących?")) return;
    leavingRef.current = true;
    setLeaving(true);
    const res = await apiFetch<WaitlistResponse>(`/api/waitlist/${encodeURIComponent(waitlistId)}`, { method: "DELETE" });
    leavingRef.current = false;
    setLeaving(false);
    if (res.kind === "ok") return setState({ kind: "ready", entry: res.data });
    if (res.kind === "network") return window.alert(NETWORK_MESSAGE);
    window.alert(res.error.message);
    void load();
  }

  if (state.kind === "loading") return <p role="status" className="text-neutral-600">Ładowanie zapisu…</p>;
  if (state.kind === "notFound") {
    return (
      <Box tone="error" title="Nie znaleziono zapisu">
        Sprawdź adres strony. <Link href="/" className="underline">Rozkład jazdy</Link>
      </Box>
    );
  }
  if (state.kind === "error") return <Box tone="error" title="Nie udało się wczytać zapisu">{state.message}</Box>;

  const { entry } = state;
  const leaveButton = (
    <button
      type="button"
      onClick={() => void leave()}
      disabled={leaving}
      className="rounded-lg border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-800 hover:border-neutral-500 disabled:opacity-50"
    >
      {leaving ? "Wypisuję…" : "Wypisz mnie"}
    </button>
  );

  switch (entry.status) {
    case "waiting":
      return (
        <div className="space-y-4">
          <Box tone="info" title={`Jesteś ${entry.position}. w kolejce`}>
            Zachowaj ten adres — po nim sprawdzisz kolejkę i wypiszesz się. Strona odświeża się sama.
          </Box>
          {leaveButton}
        </div>
      );
    case "offered":
      return (
        <div className="space-y-4">
          <Box tone="success" title="Zwolniło się miejsce!">
            Czeka na Ciebie{entry.offerExpiresAt ? ` do ${formatTime(entry.offerExpiresAt)}` : ""}.
          </Box>
          <Link
            href={`/reservations/${encodeURIComponent(entry.reservationId ?? "")}`}
            className="block w-full rounded-lg bg-emerald-700 px-4 py-3 text-center font-semibold text-white hover:bg-emerald-800"
          >
            Przejdź do płatności
          </Link>
          {leaveButton}
        </div>
      );
    case "done":
      return (
        <Box tone="success" title="Kupiłeś bilet">
          <Link href={`/reservations/${encodeURIComponent(entry.reservationId ?? "")}`} className="underline">
            Zobacz rezerwację
          </Link>
        </Box>
      );
    case "missed":
      return (
        <Box tone="warning" title="Nie zdążyłeś zapłacić">
          <Link href={`/events/${encodeURIComponent(entry.eventId)}`} className="underline">
            Zapisz się ponownie
          </Link>
        </Box>
      );
    case "left":
      return <Box tone="info" title="Wypisałeś się z listy oczekujących" />;
  }
}

const TONES = {
  info: "border-neutral-200 bg-neutral-50 text-neutral-800",
  warning: "border-amber-200 bg-amber-50 text-amber-900",
  error: "border-red-200 bg-red-50 text-red-900",
  success: "border-emerald-200 bg-emerald-50 text-emerald-900",
} as const;

function Box({ tone, title, children }: { tone: keyof typeof TONES; title: string; children?: React.ReactNode }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`rounded-xl border p-5 ${TONES[tone]}`}>
      <h2 className="text-lg font-semibold">{title}</h2>
      {children && <div className="mt-1 text-sm leading-relaxed">{children}</div>}
    </div>
  );
}
