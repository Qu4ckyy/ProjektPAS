// [E5] /docs — sekcja „Asystent AI (MCP)” (CONTRACT.md D44, D46, karta C). Właściciel: Mateusz.
// Przykłady wyników to prawdziwe odpowiedzi lokalnego serwera (kurs IC 1500, 4 czerwca 2027).
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsSection } from "@/components/docs/DocsLayout";

const TOOLS: { name: string; args: string; does: string }[] = [
  {
    name: "search_events",
    args: "query? (do 100 znaków), date? (YYYY-MM-DD, dzień odjazdu w Polsce), onlyAvailable? (true/false)",
    does: "Kursy, które jeszcze nie odjechały (najwyżej 20, od najwcześniejszego): cena, liczba wolnych miejsc, soldOut. query dopasowuje numer pociągu, nazwę i stacje bez wielkości liter i polskich znaków („krakow” = „Kraków”).",
  },
  {
    name: "get_seats",
    args: "eventId",
    does: "Wolne miejsca kursu: wagon, numer, czy przy oknie. Przy wyprzedanym kursie pusta lista i waitlistUrl — tam użytkownik zapisuje się na listę oczekujących.",
  },
  {
    name: "reserve_seat",
    args: "eventId, seatId, customerName, email",
    does: "Trzyma miejsce i zwraca paymentUrl. Imię i e-mail podaje użytkownik — asystent nigdy ich nie wymyśla. To samo wywołanie drugi raz zwraca tę samą rezerwację.",
  },
  {
    name: "get_reservation",
    args: "reservationId",
    does: "Stan rezerwacji założonej tym kluczem: held (z paymentUrl), paid (z kodem biletu) albo expired.",
  },
];

const SEARCH_RESULT = `{
  "events": [
    {
      "eventId": "ic-1500-2027-06-04",
      "title": "IC 1500 Warszawa Centralna → Kraków Główny",
      "trainNumber": "IC 1500",
      "from": "Warszawa Centralna",
      "to": "Kraków Główny",
      "departure": "2027-06-04T06:15:00.000Z",
      "departureLocal": "pt., 4 czerwca 2027, 08:15",
      "price": 8900,
      "priceLabel": "89,00 zł",
      "freeSeats": 40,
      "soldOut": false
    }
  ]
}`;

const SEATS_RESULT = `{
  "eventId": "ic-1500-2027-06-04",
  "title": "IC 1500 Warszawa Centralna → Kraków Główny",
  "departureLocal": "pt., 4 czerwca 2027, 08:15",
  "price": 8900,
  "priceLabel": "89,00 zł",
  "soldOut": false,
  "freeSeats": [
    { "seatId": "1-1", "wagon": 1, "seat": 1, "window": true, "label": "Wagon 1, miejsce 1" },
    { "seatId": "1-2", "wagon": 1, "seat": 2, "window": false, "label": "Wagon 1, miejsce 2" }
  ]
}`;

const ERROR_RESULT = `{
  "isError": true,
  "content": [
    { "type": "text", "text": "{\\"error\\":{\\"code\\":\\"SEAT_TAKEN\\",\\"message\\":\\"To miejsce jest już zajęte.\\"}}" }
  ]
}`;

export function McpSection({ baseUrl }: { baseUrl: string }) {
  const mcpUrl = `${baseUrl}/api/mcp`;
  const reserveResult = `{
  "reservationId": "6851f0c2a1b2c3d4e5f60718",
  "expiresAt": "2027-06-01T12:32:00.000Z",
  "expiresAtLocal": "14:32",
  "amount": 8900,
  "priceLabel": "89,00 zł",
  "paymentUrl": "${baseUrl}/reservations/6851f0c2a1b2c3d4e5f60718",
  "message": "Przekaż użytkownikowi link do płatności — miejsce czeka do 14:32."
}`;
  const clientJson = `{
  "mcpServers": {
    "konduktor": {
      "type": "http",
      "url": "${mcpUrl}",
      "headers": { "Authorization": "Bearer <Twój klucz>" }
    }
  }
}`;

  return (
    <DocsSection id="mcp" title="Asystent AI (MCP)">
      <p>
        Serwer MCP pozwala asystentowi AI (np. Claude) wyszukać kurs, pokazać wolne miejsca i zarezerwować miejsce dla
        użytkownika. <strong>Asystent nie płaci</strong> — dostaje link do płatności, który przekazuje użytkownikowi.
        Użytkownik płaci na naszej stronie (licznik, punkty, Stripe), a miejsce bez płatności wraca do puli.
      </p>

      <h3 className="pt-2 font-semibold text-neutral-900">Połączenie</h3>
      <ul className="list-disc space-y-1 pl-5">
        <li>
          Adres: <code>{mcpUrl}</code>
        </li>
        <li>Transport: Streamable HTTP, bez sesji (każde żądanie to zwykły POST z JSON-RPC).</li>
        <li>
          Nagłówek: <code>Authorization: Bearer &lt;klucz&gt;</code> — ten sam klucz co w API. Bez klucza serwer
          odpowiada <code>401</code>, zanim MCP w ogóle ruszy.
        </li>
        <li>
          Limit 60 żądań na minutę jest <strong>wspólny z API</strong> — każde wywołanie narzędzia to jedno żądanie. Po
          przekroczeniu <code>429</code> z <code>Retry-After</code>.
        </li>
      </ul>

      <h3 className="pt-2 font-semibold text-neutral-900">Narzędzia</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[36rem] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-neutral-300">
              <th className="py-2 pr-3 font-semibold">Narzędzie</th>
              <th className="py-2 pr-3 font-semibold">Argumenty</th>
              <th className="py-2 font-semibold">Co robi</th>
            </tr>
          </thead>
          <tbody>
            {TOOLS.map((tool) => (
              <tr key={tool.name} className="border-b border-neutral-200 align-top">
                <td className="py-2 pr-3">
                  <code>{tool.name}</code>
                </td>
                <td className="py-2 pr-3">{tool.args}</td>
                <td className="py-2">{tool.does}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        Wynik każdego narzędzia to <code>structuredContent</code> i ten sam JSON w <code>content[0].text</code>. Daty są
        w ISO (UTC), a pola <code>…Local</code> i <code>priceLabel</code> są gotowe do pokazania (czas polski, złote).
      </p>
      <CodeBlock language="json" title='search_events({ date: "2027-06-04", query: "krakow" })' code={SEARCH_RESULT} />
      <CodeBlock language="json" title='get_seats({ eventId: "ic-1500-2027-06-04" }) — skrócone' code={SEATS_RESULT} />
      <CodeBlock language="json" title="reserve_seat(…)" code={reserveResult} />
      <p>
        Błąd narzędzia to wynik z <code>isError: true</code> i treścią w formacie API —{" "}
        <code>{"{ error: { code, message } }"}</code>, z tymi samymi kodami (<code>SEAT_TAKEN</code>,{" "}
        <code>EVENT_NOT_FOUND</code>, <code>VALIDATION_ERROR</code>, <code>PARTNER_HOLD_LIMIT</code>, …). Komunikat jest
        po polsku i można go pokazać użytkownikowi.
      </p>
      <CodeBlock language="json" title="Błąd narzędzia" code={ERROR_RESULT} />

      <h3 className="pt-2 font-semibold text-neutral-900">Konfiguracja</h3>
      <p>
        <strong>Claude Code</strong> — klucz z zmiennej środowiskowej, nie wpisuj go na stałe:
      </p>
      <CodeBlock
        language="bash"
        code={`claude mcp add --transport http konduktor ${mcpUrl} \\\n  --header "Authorization: Bearer $PARTNER_KEY"`}
      />
      <p>
        <strong>MCP Inspector</strong> (do sprawdzenia narzędzi ręcznie):
      </p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          <code>npx @modelcontextprotocol/inspector</code> — otworzy się w przeglądarce.
        </li>
        <li>
          Transport Type: <strong>Streamable HTTP</strong>, URL: <code>{mcpUrl}</code>.
        </li>
        <li>
          Authentication → Custom Headers: <code>Authorization</code> = <code>Bearer &lt;klucz&gt;</code>.
        </li>
        <li>Connect → Tools → List Tools → wybierz narzędzie, wpisz argumenty, Run Tool.</li>
      </ol>
      <p>
        <strong>Inne klienty</strong>, które przyjmują serwer HTTP z nagłówkami:
      </p>
      <CodeBlock language="json" code={clientJson} />

      <h3 className="pt-2 font-semibold text-neutral-900">Przykładowa rozmowa</h3>
      <ol className="list-decimal space-y-1 pl-5">
        <li>Użytkownik: „Znajdź mi wolne miejsce na piątek 4 czerwca do Krakowa, najlepiej przy oknie”.</li>
        <li>
          Asystent:{" "}
          <code>
            search_events({"{"} date: &quot;2027-06-04&quot;, query: &quot;krakow&quot; {"}"})
          </code>{" "}
          → IC 1500, odjazd 08:15, 89,00 zł. Potem <code>get_seats</code> i propozycja miejsca przy oknie, np. wagon 1,
          miejsce 1.
        </li>
        <li>Asystent pyta o imię i nazwisko oraz e-mail — nie zgaduje ich.</li>
        <li>
          <code>reserve_seat(…)</code> → „Zarezerwowałem wagon 1, miejsce 1. Zapłać tutaj: …/reservations/… — miejsce
          czeka do 14:32”.
        </li>
        <li>
          Po płatności: <code>get_reservation</code> → <code>paid</code> z kodem biletu. Bilet przychodzi też mailem.
        </li>
      </ol>
    </DocsSection>
  );
}
