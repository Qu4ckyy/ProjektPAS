"use client";
// [E4] „Powiadom mnie, gdy zwolni się miejsce” na wyprzedanym kursie (CONTRACT.md §5, D23). Właściciel: Kamil.
// Te same komunikaty walidacji co /reserve (fields.ts + validateWaitlistBody), jedno żądanie naraz.
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { apiFetch, NETWORK_MESSAGE } from "@/components/reservation/api";
import { type FieldErrors, type FormFields, validateFields } from "@/components/reservation/fields";
import type { JoinWaitlistResponse } from "@/lib/types";
import { FIELD_LIMITS, validateWaitlistBody } from "@/lib/validation";

type Props = {
  eventId: string;
  /** 409 EVENT_NOT_SOLD_OUT — miejsce zwolniło się, zanim klient wysłał formularz (rodzic odświeża mapę). */
  onNotSoldOut: () => void;
};

export function WaitlistForm({ eventId, onNotSoldOut }: Props) {
  const router = useRouter();
  const formId = useId();
  const [fields, setFields] = useState<FormFields>({ customerName: "", email: "" });
  const [touched, setTouched] = useState({ customerName: false, email: false });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Ref, nie tylko state: dwa szybkie kliknięcia trafiają, zanim React przerysuje przycisk.
  const submittingRef = useRef(false);

  const errors: FieldErrors = validateFields(fields);
  const visible: FieldErrors = {
    customerName: touched.customerName ? errors.customerName : undefined,
    email: touched.email ? errors.email : undefined,
  };

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submittingRef.current) return;
    setTouched({ customerName: true, email: true });
    if (errors.customerName || errors.email) {
      document.getElementById(`${formId}-${errors.customerName ? "customerName" : "email"}`)?.focus();
      return;
    }
    const check = validateWaitlistBody(fields);
    if (!check.ok) return setError(check.message);

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const res = await apiFetch<JoinWaitlistResponse>(`/api/events/${encodeURIComponent(eventId)}/waitlist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(check.value),
    });
    if (res.kind === "ok") {
      // Przycisk zostaje zablokowany aż do zmiany strony.
      router.push(`/waitlist/${encodeURIComponent(res.data.waitlistId)}`);
      return;
    }
    submittingRef.current = false;
    setSubmitting(false);
    if (res.kind === "network") return setError(NETWORK_MESSAGE);
    if (res.error.error === "EVENT_NOT_SOLD_OUT") return onNotSoldOut();
    if (res.error.error === "RATE_LIMITED" && res.retryAfterSeconds) {
      return setError(`Za dużo prób. Spróbuj ponownie za ${res.retryAfterSeconds} s.`);
    }
    setError(res.error.message);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4 rounded-xl border border-neutral-200 bg-white p-5">
      <h2 className="text-lg font-semibold">Powiadom mnie, gdy zwolni się miejsce</h2>
      <p className="text-sm text-neutral-600">
        Zapiszemy Cię na listę oczekujących. Gdy miejsce się zwolni, pierwsza osoba z kolejki dostaje je od razu jako
        rezerwację i mail z linkiem do zapłaty. Wypisać się możesz w każdej chwili.
      </p>
      {(["customerName", "email"] as const).map((name) => (
        <div key={name}>
          <label htmlFor={`${formId}-${name}`} className="mb-1 block text-sm font-medium text-neutral-800">
            {name === "customerName" ? "Imię i nazwisko" : "E-mail"}
          </label>
          <input
            id={`${formId}-${name}`}
            type={name === "email" ? "email" : "text"}
            autoComplete={name === "email" ? "email" : "name"}
            inputMode={name === "email" ? "email" : "text"}
            maxLength={FIELD_LIMITS[name] + 50}
            value={fields[name]}
            aria-invalid={Boolean(visible[name])}
            aria-describedby={visible[name] ? `${formId}-${name}-error` : undefined}
            onChange={(e) => setFields((f) => ({ ...f, [name]: e.target.value }))}
            onBlur={() => setTouched((t) => ({ ...t, [name]: true }))}
            className={`block w-full rounded-lg border px-3 py-2.5 text-base outline-none focus:ring-2 ${
              visible[name] ? "border-red-400 focus:ring-red-200" : "border-neutral-300 focus:border-neutral-500 focus:ring-neutral-200"
            }`}
          />
          {visible[name] && (
            <p id={`${formId}-${name}-error`} className="mt-1 text-sm text-red-700">
              {visible[name]}
            </p>
          )}
        </div>
      ))}
      {error && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={submitting}
        className="w-full rounded-lg bg-emerald-700 px-4 py-3 font-semibold text-white transition hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900 disabled:cursor-wait disabled:opacity-60"
      >
        {submitting ? "Zapisuję…" : "Powiadom mnie, gdy zwolni się miejsce"}
      </button>
    </form>
  );
}
