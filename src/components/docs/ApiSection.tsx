// [E5] /docs — sekcja „API” (CONTRACT.md D46, karta A). Właściciel: Kamil.
// Przykłady odpowiedzi skopiowane z lokalnego serwera (klucze partner-a / partner-b, kurs partner-test).
// Partner robi dokładnie to, co tu napisano — zmiana zachowania API = zmiana tej strony (i ataku M3).
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsSection } from "@/components/docs/DocsLayout";
import { getReservationTtlSeconds } from "@/lib/config";
import { PARTNER_MAX_HELD } from "@/lib/partner";
import { PARTNER_RATE_LIMIT } from "@/lib/partnerAuth";

const AUTH = `-H "Authorization: Bearer $PARTNER_KEY"`;

/** Kody błędów API partnera (§4) — status, kod, kiedy. */
const ERROR_CODES: [number, string, string][] = [
  [400, "VALIDATION_ERROR", "złe body (nie JSON, nie obiekt, > 10 kB, brak pola, zły e-mail) albo zły Idempotency-Key"],
  [400, "INVALID_SEAT", "w tym pociągu nie ma takiego miejsca"],
  [400, "IDEMPOTENCY_KEY_REUSED", "ten Idempotency-Key był już użyty z inną treścią żądania"],
  [401, "UNAUTHORIZED", "brak, zły format, nieznany albo wyłączony klucz — zawsze ta sama odpowiedź"],
  [404, "EVENT_NOT_FOUND", "nie ma takiego kursu"],
  [404, "RESERVATION_NOT_FOUND", "nie ma takiej rezerwacji albo należy do kogoś innego"],
  [404, "NOT_FOUND", "nie ma takiego endpointu"],
  [405, "METHOD_NOT_ALLOWED", "endpoint nie obsługuje tej metody — dozwolone podaje nagłówek Allow"],
  [409, "SEAT_TAKEN", "miejsce zajęte — także gdy na kurs czeka lista oczekujących"],
  [409, "EVENT_DEPARTED", "pociąg już odjechał"],
  [409, "PARTNER_HOLD_LIMIT", `masz już ${PARTNER_MAX_HELD} nieopłaconych rezerwacji`],
  [409, "IDEMPOTENCY_IN_PROGRESS", "żądanie z tym Idempotency-Key jeszcze się wykonuje (Retry-After: 1)"],
  [409, "ASSISTANT_RESERVATION", "rezerwację z asystenta AI opłaca klient przez link, nie potwierdzasz jej"],
  [410, "RESERVATION_EXPIRED", "rezerwacja wygasła — miejsce wróciło do puli"],
  [429, "RATE_LIMITED", `ponad ${PARTNER_RATE_LIMIT} żądań na minutę na klucz (Retry-After w sekundach)`],
  [500, "INTERNAL_ERROR", "błąd po naszej stronie — ponów (z tym samym Idempotency-Key)"],
];

function Endpoint({ method, path, children }: { method: string; path: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2 border-t border-neutral-200 pt-5">
      <h3 className="font-mono text-base font-semibold text-neutral-900">
        <span className="mr-2 rounded bg-neutral-900 px-1.5 py-0.5 text-xs text-white">{method}</span>
        {path}
      </h3>
      {children}
    </div>
  );
}

export function ApiSection({ baseUrl }: { baseUrl: string }) {
  const api = `${baseUrl}/api/partner/v1`;
  const ttlMinutes = Math.max(1, Math.round(getReservationTtlSeconds() / 60));

  return (
    <DocsSection id="api" title="API">
      <p>
        Adres bazowy: <code>{api}</code>. Odpowiedzi to JSON, daty w ISO 8601 (UTC), kwoty w groszach
        (<code>1900</code> = 19,00 zł). Każda odpowiedź ma <code>Cache-Control: no-store</code>. W przykładach klucz jest w
        zmiennej <code>$PARTNER_KEY</code>:
      </p>
      <CodeBlock language="bash" code={`export PARTNER_KEY=knd_test_…   # Twój klucz — tylko po stronie serwera`} />

      <h3 className="pt-2 text-base font-semibold text-neutral-900">Szybki start — sprzedaż biletu w 4 krokach</h3>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          <code>GET /events</code> — wybierz kurs, a potem <code>GET /events/:id</code> — wolne miejsca to te spoza{" "}
          <code>takenSeats</code> (gdy <code>soldOut: false</code>).
        </li>
        <li>
          <code>POST /reservations</code> z <code>Idempotency-Key</code> (np. numer zamówienia) — dostajesz{" "}
          <code>reservationId</code> i <code>expiresAt</code>. Miejsce czeka na Ciebie do tej chwili.
        </li>
        <li>Klient płaci u Ciebie.</li>
        <li>
          <code>POST /reservations/:id/confirm</code> przed <code>expiresAt</code> — dostajesz kod biletu i przekazujesz go
          klientowi. Stan zawsze sprawdzisz przez <code>GET /reservations/:id</code>.
        </li>
      </ol>

      <h3 className="pt-2 text-base font-semibold text-neutral-900">Uwierzytelnienie</h3>
      <p>
        Klucz działa <strong>tylko</strong> w nagłówku <code>Authorization: Bearer &lt;klucz&gt;</code> (jedna spacja).
        Klucz w adresie (<code>?key=</code>), w body albo w innym nagłówku nie działa. Brak klucza, zły format, nieznany
        albo wyłączony klucz — zawsze ta sama odpowiedź:
      </p>
      <CodeBlock
        title="401 Unauthorized · WWW-Authenticate: Bearer"
        language="json"
        code={`{"error":{"code":"UNAUTHORIZED","message":"Brak albo nieprawidłowy klucz API."}}`}
      />
      <p>
        Wiele nieudanych prób z jednego adresu IP (ponad 40 w 10 s) daje <code>429</code> — poprawny klucz z tego samego
        adresu działa dalej.
      </p>

      <h3 className="pt-2 text-base font-semibold text-neutral-900">Limit i nagłówki</h3>
      <p>
        <strong>{PARTNER_RATE_LIMIT} żądań na minutę na klucz</strong> w oknie przesuwnym (ostatnie 60 s), wspólnie dla
        API i MCP. Liczy się każde żądanie z poprawnym kluczem, także zakończone błędem <code>4xx</code>; odrzucone{" "}
        <code>429</code> się nie liczą. Każda odpowiedź ma <code>X-RateLimit-Limit</code> i{" "}
        <code>X-RateLimit-Remaining</code>. Po przekroczeniu czekaj tyle sekund, ile podaje <code>Retry-After</code> — to
        chwila, w której najstarsze żądanie wypada z okna. Każdy klucz ma osobny licznik.
      </p>
      <CodeBlock
        title="429 Too Many Requests · Retry-After: 44 · X-RateLimit-Limit: 60 · X-RateLimit-Remaining: 0"
        language="json"
        code={`{"error":{"code":"RATE_LIMITED","message":"Za dużo żądań. Spróbuj ponownie za 44 s."}}`}
      />

      <h3 className="pt-2 text-base font-semibold text-neutral-900">Kody błędów</h3>
      <p>
        Każdy błąd ma kształt <code>{`{ "error": { "code", "message" } }`}</code>. Decyzje podejmuj po <code>code</code>;{" "}
        <code>message</code> jest po polsku dla człowieka i może się zmienić.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[32rem] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-neutral-300 text-neutral-900">
              <th className="py-1.5 pr-3 font-semibold">HTTP</th>
              <th className="py-1.5 pr-3 font-semibold">code</th>
              <th className="py-1.5 font-semibold">Kiedy</th>
            </tr>
          </thead>
          <tbody>
            {ERROR_CODES.map(([status, code, when]) => (
              <tr key={code} className="border-b border-neutral-100 align-top">
                <td className="py-1.5 pr-3 font-mono">{status}</td>
                <td className="py-1.5 pr-3 font-mono text-neutral-900">{code}</td>
                <td className="py-1.5">{when}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Endpoint method="GET" path="/events">
        <p>Wszystkie kursy, po godzinie odjazdu. Te same dane co rozkład jazdy na stronie.</p>
        <CodeBlock language="bash" code={`curl ${api}/events \\\n  ${AUTH}`} />
        <CodeBlock
          title="200 OK (pierwszy kurs z listy, miejsca skrócone)"
          language="json"
          code={`[
  {
    "_id": "ic-1500-2027-06-04",
    "title": "IC 1500 Warszawa Centralna → Kraków Główny",
    "trainNumber": "IC 1500",
    "price": 8900,
    "from": "Warszawa Centralna",
    "to": "Kraków Główny",
    "startsAt": "2027-06-04T06:15:00.000Z",
    "arrivesAt": "2027-06-04T08:42:00.000Z",
    "wagons": [{ "number": 1, "seats": 20 }, { "number": 2, "seats": 20 }],
    "seats": ["1-1", "1-2", "1-3", "…", "2-20"]
  }
]`}
        />
      </Endpoint>

      <Endpoint method="GET" path="/events/:id">
        <p>
          Kurs, zajęte miejsca i <code>soldOut</code>. <code>soldOut: true</code> znaczy: wszystko zajęte albo na kurs
          czeka lista oczekujących — wtedy wolne miejsce należy do kolejki i rezerwacja dostanie <code>409</code>.
          Miejsce ma format <code>&lt;wagon&gt;-&lt;miejsce&gt;</code>, np. <code>2-14</code>.
        </p>
        <CodeBlock language="bash" code={`curl ${api}/events/partner-test \\\n  ${AUTH}`} />
        <CodeBlock
          title="200 OK (miejsca skrócone)"
          language="json"
          code={`{
  "event": {
    "_id": "partner-test",
    "title": "R 10903 Warszawa Centralna → Warszawa Wschodnia",
    "trainNumber": "R 10903",
    "price": 1900,
    "from": "Warszawa Centralna",
    "to": "Warszawa Wschodnia",
    "startsAt": "2027-06-06T10:00:00.000Z",
    "arrivesAt": "2027-06-06T10:07:00.000Z",
    "wagons": [{ "number": 1, "seats": 20 }, { "number": 2, "seats": 20 }],
    "seats": ["1-1", "1-2", "1-3", "…"]
  },
  "takenSeats": [],
  "soldOut": false
}`}
        />
        <CodeBlock
          title="404 Not Found"
          language="json"
          code={`{"error":{"code":"EVENT_NOT_FOUND","message":"Nie ma takiego kursu."}}`}
        />
      </Endpoint>

      <Endpoint method="POST" path="/reservations">
        <p>
          Rezerwuje miejsce dla Twojego klienta. Body: <code>eventId</code>, <code>seatId</code>,{" "}
          <code>customerName</code> (1–100 znaków), <code>email</code> — wszystkie jako tekst, body najwyżej 10 kB. Inne
          pola są ignorowane (cena zawsze z naszego rozkładu).{" "}
          <strong>Rezerwacja wygasa po {ttlMinutes} min — potwierdź ją przed <code>expiresAt</code></strong>, inaczej
          miejsce wraca do puli. Naraz możesz mieć najwyżej <strong>{PARTNER_MAX_HELD} nieopłaconych rezerwacji</strong>{" "}
          (razem z asystentem AI).
        </p>
        <CodeBlock
          language="bash"
          code={`curl -X POST ${api}/reservations \\
  ${AUTH} \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: zam-2027-0001" \\
  -d '{"eventId":"partner-test","seatId":"1-5","customerName":"Jan Kowalski","email":"jan.kowalski@example.com"}'`}
        />
        <CodeBlock
          title="201 Created"
          language="json"
          code={`{"reservationId":"6b194e738a9f8c380a2c71c2","expiresAt":"2026-12-09T12:50:55.244Z"}`}
        />
        <p>
          Ten sam klient na to samo miejsce jeszcze raz (bez <code>Idempotency-Key</code>) → <code>200</code> z tą samą
          rezerwacją. Miejsce zajęte przez kogoś innego:
        </p>
        <CodeBlock
          title="409 Conflict"
          language="json"
          code={`{"error":{"code":"SEAT_TAKEN","message":"To miejsce jest już zajęte."}}`}
        />
        <CodeBlock
          title="400 Bad Request"
          language="json"
          code={`{"error":{"code":"VALIDATION_ERROR","message":"Nieprawidłowy adres e-mail."}}`}
        />
      </Endpoint>

      <Endpoint method="POST" path="/reservations/:id/confirm">
        <p>
          Sprzedaż: potwierdzasz, że klient zapłacił u Ciebie. Bez body. Dostajesz kod biletu — przekaż go klientowi (my nie
          wysyłamy maila z biletem). Ponowne potwierdzenie zwraca <strong>ten sam</strong> kod, więc po błędzie sieci po
          prostu ponów.
        </p>
        <CodeBlock language="bash" code={`curl -X POST ${api}/reservations/6b194e7f8a9f8c380a2c71c4/confirm \\\n  ${AUTH}`} />
        <CodeBlock title="200 OK" language="json" code={`{"code":"BUXU-RG4H"}`} />
        <CodeBlock
          title="410 Gone — po expiresAt"
          language="json"
          code={`{"error":{"code":"RESERVATION_EXPIRED","message":"Rezerwacja wygasła, miejsce wróciło do puli."}}`}
        />
        <CodeBlock
          title="404 Not Found — nie ma albo nie Twoja"
          language="json"
          code={`{"error":{"code":"RESERVATION_NOT_FOUND","message":"Nie znaleziono rezerwacji."}}`}
        />
      </Endpoint>

      <Endpoint method="GET" path="/reservations/:id">
        <p>
          Stan Twojej rezerwacji: <code>held</code> (czeka na potwierdzenie), <code>paid</code> (z <code>code</code>) albo{" "}
          <code>expired</code>. Rezerwacje innych partnerów i ze strony → <code>404</code>.
        </p>
        <CodeBlock language="bash" code={`curl ${api}/reservations/6b194e7f8a9f8c380a2c71c4 \\\n  ${AUTH}`} />
        <CodeBlock
          title="200 OK"
          language="json"
          code={`{"reservationId":"6b194e7f8a9f8c380a2c71c4","eventId":"partner-test","seatId":"2-14","status":"paid","expiresAt":"2026-12-09T12:51:07.332Z","code":"BUXU-RG4H"}`}
        />
      </Endpoint>

      <h3 className="border-t border-neutral-200 pt-5 text-base font-semibold text-neutral-900">
        Idempotency-Key — bezpieczne ponawianie
      </h3>
      <p>
        Dodaj do <code>POST /reservations</code> nagłówek <code>Idempotency-Key</code> (1–255 znaków ASCII bez spacji,
        np. numer zamówienia w Twoim sklepie). Klucz należy do Twojego konta i jest ważny 24 h.
      </p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          Pierwsze żądanie wykonuje się normalnie i zapisujemy wynik (<code>2xx</code> oraz odmowy <code>404</code>,{" "}
          <code>409</code>, <code>410</code>).
        </li>
        <li>
          <strong>Powtórka z tym samym body</strong> (np. po timeoucie) → ta sama odpowiedź, ten sam status i nagłówek{" "}
          <code>Idempotent-Replayed: true</code>. Nic nie wykonuje się drugi raz. Białe znaki i kolejność pól w JSON-ie
          nie mają znaczenia.
        </li>
        <li>
          <strong>Ten sam klucz z innym body</strong> → <code>400 IDEMPOTENCY_KEY_REUSED</code>. Nowa operacja = nowy klucz.
        </li>
        <li>
          <strong>Równoległe żądania</strong> z tym samym kluczem, gdy pierwsze jeszcze trwa →{" "}
          <code>409 IDEMPOTENCY_IN_PROGRESS</code> z <code>Retry-After: 1</code> — ponów po sekundzie, dostaniesz zapisany
          wynik.
        </li>
        <li>
          <code>400</code> walidacji, <code>401</code>, <code>429</code>, <code>5xx</code> i{" "}
          <code>409 PARTNER_HOLD_LIMIT</code> nie są zapisywane — popraw albo poczekaj i ponów z tym samym kluczem.
        </li>
      </ol>
      <CodeBlock
        title="Powtórka: 201 Created · Idempotent-Replayed: true"
        language="json"
        code={`{"reservationId":"6b194e738a9f8c380a2c71c2","expiresAt":"2026-12-09T12:50:55.244Z"}`}
      />
      <CodeBlock
        title="Ten sam klucz, inne miejsce: 400 Bad Request"
        language="json"
        code={`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"Ten Idempotency-Key był już użyty z inną treścią żądania."}}`}
      />

      <h3 className="border-t border-neutral-200 pt-5 text-base font-semibold text-neutral-900">
        Co robić po błędzie
      </h3>
      <ul className="list-disc space-y-1 pl-5">
        <li>
          <strong>Timeout albo błąd sieci przy rezerwacji</strong> — ponów z tym samym <code>Idempotency-Key</code> i tym
          samym body. Nie powstanie druga rezerwacja.
        </li>
        <li>
          <strong>Timeout przy potwierdzeniu</strong> — po prostu ponów <code>confirm</code>: opłacona rezerwacja zwraca ten
          sam kod.
        </li>
        <li>
          <strong>
            <code>429</code>
          </strong>{" "}
          — odczekaj <code>Retry-After</code> sekund. <code>409 IDEMPOTENCY_IN_PROGRESS</code> — ponów po 1 s.
        </li>
        <li>
          <strong>
            <code>5xx</code>
          </strong>{" "}
          — ponów później (najlepiej z tym samym <code>Idempotency-Key</code>).
        </li>
        <li>
          <strong>
            <code>409 SEAT_TAKEN</code>, <code>410</code>, <code>400</code>
          </strong>{" "}
          — nie ponawiaj tego samego; wybierz inne miejsce, załóż nową rezerwację albo popraw dane.
        </li>
        <li>
          <strong>
            <code>409 PARTNER_HOLD_LIMIT</code>
          </strong>{" "}
          — potwierdź rezerwacje, za które klienci zapłacili, albo poczekaj, aż nieopłacone wygasną, i ponów (może być z
          tym samym <code>Idempotency-Key</code>).
        </li>
      </ul>

      <h3 className="border-t border-neutral-200 pt-5 text-base font-semibold text-neutral-900">
        Nieznany endpoint i zła metoda
      </h3>
      <CodeBlock
        title="404 Not Found"
        language="json"
        code={`{"error":{"code":"NOT_FOUND","message":"Nie ma takiego endpointu."}}`}
      />
      <CodeBlock language="bash" code={`curl -X PUT ${api}/events \\\n  ${AUTH}`} />
      <CodeBlock
        title="405 Method Not Allowed · Allow: GET"
        language="json"
        code={`{"error":{"code":"METHOD_NOT_ALLOWED","message":"Ten endpoint obsługuje tylko: GET."}}`}
      />
    </DocsSection>
  );
}
