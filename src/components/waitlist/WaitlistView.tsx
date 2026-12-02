"use client";
// [E4] Strona kolejki /waitlist/<id> (CONTRACT.md §5): pozycja, oferta, kupiony bilet, przepadła oferta, wypisanie.
// Właściciel: Kamil. Adres strony to jedyny klucz do zapisu (D33) — żadnego localStorage.
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, NETWORK_MESSAGE } from "@/components/reservation/api";
import { Notice } from "@/components/reservation/Notice";
import { TripSummary } from "@/components/reservation/TripSummary";
import { formatDate, formatTime } from "@/lib/format";
import { seatLabel } from "@/lib/seats";
import type { EventDetailsResponse, ReservationResponse, TrainEvent, WaitlistResponse } from "@/lib/types";

const POLL_INTERVAL_MS = 5_000;

/** Po tych statusach nic się już nie zmieni — przestajemy odpytywać. */
const FINAL = new Set<WaitlistResponse["status"]>(["done", "left", "missed"]);

type State =
  | { kind: "loading" }
  | { kind: "notFound" }
  | { kind: "error"; message: string }
  | { kind: "ready"; entry: WaitlistResponse };

export function WaitlistView({ waitlistId }: { waitlistId: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [stale, setStale] = useState(false);
  const inFlight = useRef<AbortController | null>(null);

  const entry = state.kind === "ready" ? state.entry : null;
  const event = useEventDetails(entry?.eventId ?? null, entry?.status ?? null);
  const seatId = useOfferSeat(entry?.status === "offered" ? (entry.reservationId ?? null) : null);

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

    if (res.kind === "ok") {
      setStale(false);
      return setState({ kind: "ready", entry: res.data });
    }
    if (res.kind === "error" && res.status === 404) return setState({ kind: "notFound" });
    // Chwilowy błąd przy odpytywaniu: zostawiamy ostatni znany stan z dopiskiem.
    const message = res.kind === "network" ? NETWORK_MESSAGE : res.error.message;
    setStale(true);
    setState((s) => (s.kind === "ready" ? s : { kind: "error", message }));
  }, [waitlistId]);

  const finished = state.kind === "notFound" || (entry !== null && FINAL.has(entry.status));

  useEffect(() => {
    void load();
    if (finished) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [load, finished]);

  if (state.kind === "loading") {
    return (
      <p role="status" className="text-neutral-600">
        Sprawdzamy Twoje miejsce w kolejce…
      </p>
    );
  }
  if (state.kind === "notFound") {
    return (
      <Notice tone="error" title="Nie znaleziono zapisu" actions={[{ href: "/", label: "Rozkład jazdy", primary: true }]}>
        Sprawdź, czy adres strony jest kompletny — to on jest kluczem do Twojego zapisu na listę oczekujących.
      </Notice>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="space-y-3">
        <Notice tone="error" title="Nie udało się wczytać zapisu">
          {state.message}
        </Notice>
        <button
          type="button"
          onClick={() => void load()}
          className="rounded-lg bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-700"
        >
          Spróbuj ponownie
        </button>
      </div>
    );
  }

  const current = state.entry;
  return (
    <div className="space-y-6">
      {event && <EventHeader event={event.event} seatId={current.status === "offered" ? seatId : null} />}
      <StatusPanel entry={current} seatId={seatId} soldOut={event?.soldOut ?? null} />
      {(current.status === "waiting" || current.status === "offered") && (
        <>
          <LeaveButton waitlistId={waitlistId} onDone={(next) => setState({ kind: "ready", entry: next })} onReload={load} />
          <KeepAddress />
        </>
      )}
      {stale && (
        <p role="status" className="text-sm text-amber-800">
          Nie udało się odświeżyć stanu kolejki — spróbujemy ponownie za chwilę.
        </p>
      )}
    </div>
  );
}

/** Kurs zapisu: raz po pierwszym odczycie i ponownie po zakończeniu (soldOut do „Zapisz się ponownie”). */
function useEventDetails(eventId: string | null, status: WaitlistResponse["status"] | null): EventDetailsResponse | null {
  const [details, setDetails] = useState<EventDetailsResponse | null>(null);
  const final = status !== null && FINAL.has(status);
  useEffect(() => {
    if (!eventId) return;
    const controller = new AbortController();
    void apiFetch<EventDetailsResponse>(`/api/events/${encodeURIComponent(eventId)}`, { signal: controller.signal }).then(
      (res) => {
        if (!controller.signal.aborted && res.kind === "ok") setDetails(res.data);
      },
    );
    return () => controller.abort();
  }, [eventId, final]);
  return details;
}

/** Miejsce oferty — odpowiedź kolejki ma tylko reservationId, miejsce jest w rezerwacji. */
function useOfferSeat(reservationId: string | null): string | null {
  const [seat, setSeat] = useState<{ reservationId: string; seatId: string } | null>(null);
  useEffect(() => {
    if (!reservationId) return;
    const controller = new AbortController();
    void apiFetch<ReservationResponse>(`/api/reservations/${encodeURIComponent(reservationId)}`, {
      signal: controller.signal,
    }).then((res) => {
      if (!controller.signal.aborted && res.kind === "ok") setSeat({ reservationId, seatId: res.data.seatId });
    });
    return () => controller.abort();
  }, [reservationId]);
  return seat && seat.reservationId === reservationId ? seat.seatId : null;
}

function EventHeader({ event, seatId }: { event: TrainEvent; seatId: string | null }) {
  if (seatId) return <TripSummary event={event} seatId={seatId} />;
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-5">
      <div className="mb-1 inline-block rounded bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-700">
        {event.trainNumber}
      </div>
      <p className="text-xl font-bold">
        {event.from} → {event.to}
      </p>
      <p className="mt-1 text-sm text-neutral-600">
        {formatDate(event.startsAt)} · odjazd <strong>{formatTime(event.startsAt)}</strong>
      </p>
    </div>
  );
}

function StatusPanel({ entry, seatId, soldOut }: { entry: WaitlistResponse; seatId: string | null; soldOut: boolean | null }) {
  const eventHref = `/events/${encodeURIComponent(entry.eventId)}`;
  const reservationHref = `/reservations/${encodeURIComponent(entry.reservationId ?? "")}`;

  switch (entry.status) {
    case "waiting":
      return (
        <div role="status" className="rounded-xl border border-neutral-200 bg-white p-6 text-center">
          <p className="text-sm uppercase tracking-wide text-neutral-500">Twoje miejsce w kolejce</p>
          <p className="mt-1 text-5xl font-bold text-neutral-900">{entry.position}.</p>
          <p className="mt-3 text-neutral-700">
            {entry.position === 1
              ? "Jesteś pierwszy w kolejce — następne wolne miejsce jest Twoje."
              : `Jesteś ${entry.position}. w kolejce.`}{" "}
            Gdy miejsce się zwolni, ta strona pokaże ofertę, a my wyślemy Ci mail z linkiem do zapłaty.
          </p>
          <p className="mt-2 text-xs text-neutral-500">Strona odświeża się sama co kilka sekund.</p>
        </div>
      );
    case "offered":
      return (
        <div role="status" className="space-y-4 rounded-xl border border-emerald-300 bg-emerald-50 p-6">
          <div>
            <p className="text-xl font-bold text-emerald-900">
              Zwolniło się miejsce{seatId ? ` — ${seatLabel(seatId)}` : ""}!
            </p>
            <p className="mt-1 text-emerald-900">
              {entry.offerExpiresAt ? (
                <>
                  Czeka na Ciebie do <strong>{formatTime(entry.offerExpiresAt)}</strong>.
                </>
              ) : (
                "Czeka na Ciebie przez kilka minut."
              )}{" "}
              Jeśli nie zapłacisz do tej godziny, miejsce dostanie następna osoba z kolejki.
            </p>
          </div>
          <Link
            href={reservationHref}
            className="block w-full rounded-lg bg-emerald-700 px-4 py-4 text-center text-lg font-semibold text-white transition hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900"
          >
            Przejdź do płatności
          </Link>
          <p className="text-sm text-emerald-900">Możesz zapłacić kartą, a część ceny także punktami.</p>
        </div>
      );
    case "done":
      return (
        <Notice tone="success" title="Kupiłeś bilet" actions={[{ href: reservationHref, label: "Zobacz bilet", primary: true }]}>
          Miejsce z listy oczekujących jest Twoje. Bilet z kodem znajdziesz pod linkiem poniżej i w mailu.
        </Notice>
      );
    case "missed":
      return (
        <Notice
          tone="warning"
          title="Oferta przepadła"
          actions={[
            soldOut === false
              ? { href: eventHref, label: "Miejsca są wolne — zarezerwuj", primary: true }
              : { href: eventHref, label: "Zapisz się ponownie", primary: true },
          ]}
        >
          Nie zdążyłeś zapłacić albo mail z ofertą do Ciebie nie doszedł, więc miejsce dostała następna osoba z kolejki.
          {soldOut === false
            ? " Na ten kurs są teraz wolne miejsca."
            : " Jeśli kurs dalej jest wyprzedany, możesz zapisać się ponownie — trafisz na koniec kolejki."}
        </Notice>
      );
    case "left":
      return (
        <Notice tone="info" title="Wypisałeś się" actions={[{ href: eventHref, label: "Wróć do kursu" }]}>
          Nie jesteś już na liście oczekujących tego kursu.
        </Notice>
      );
  }
}

/** „Wypisz mnie” z potwierdzeniem i blokadą podwójnego kliknięcia (D30). */
function LeaveButton({
  waitlistId,
  onDone,
  onReload,
}: {
  waitlistId: string;
  onDone: (entry: WaitlistResponse) => void;
  onReload: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const leavingRef = useRef(false);

  async function leave() {
    if (leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    setError(null);
    const res = await apiFetch<WaitlistResponse>(`/api/waitlist/${encodeURIComponent(waitlistId)}`, { method: "DELETE" });
    leavingRef.current = false;
    setLeaving(false);
    setConfirming(false);
    if (res.kind === "ok") return onDone(res.data);
    if (res.kind === "network") return setError(NETWORK_MESSAGE);
    // ALREADY_PAID: bilet zdążył się opłacić — odświeżamy stan, strona pokaże „Kupiłeś bilet”.
    setError(res.error.message);
    void onReload();
  }

  if (!confirming) {
    return (
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="rounded-lg border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-800 hover:border-neutral-500"
        >
          Wypisz mnie
        </button>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
      </div>
    );
  }
  return (
    <div role="alertdialog" aria-label="Potwierdź wypisanie" className="space-y-3 rounded-xl border border-red-200 bg-red-50 p-4">
      <p className="text-sm text-red-900">
        Na pewno? Stracisz miejsce w kolejce — jeśli masz ofertę, miejsce od razu dostanie następna osoba. Ponowny
        zapis trafi na koniec kolejki.
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => void leave()}
          disabled={leaving}
          className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white hover:bg-red-800 disabled:cursor-wait disabled:opacity-60"
        >
          {leaving ? "Wypisuję…" : "Tak, wypisz mnie"}
        </button>
        <button
          type="button"
          onClick={() => setConfirming(false)}
          disabled={leaving}
          className="rounded-lg border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-800 hover:border-neutral-500 disabled:opacity-60"
        >
          Zostaję w kolejce
        </button>
      </div>
    </div>
  );
}

/** D33: adres strony to jedyny klucz do zapisu — prosimy, żeby go zachował. */
function KeepAddress() {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="rounded-xl border border-neutral-200 bg-neutral-50 p-4 text-sm text-neutral-700">
      <p>
        <strong>Zachowaj ten adres</strong> — po nim sprawdzisz kolejkę i wypiszesz się. Nie zapisujemy go nigdzie w
        przeglądarce.
      </p>
      <button
        type="button"
        onClick={() => void copy()}
        className="mt-2 rounded-lg border border-neutral-300 bg-white px-3 py-1.5 font-medium hover:border-neutral-500"
      >
        {copied ? "Skopiowano" : "Kopiuj adres"}
      </button>
    </div>
  );
}
