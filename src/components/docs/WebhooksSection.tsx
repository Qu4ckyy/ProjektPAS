// [E5] /docs — sekcja „Zdarzenia i podpis” (CONTRACT.md D41–D43, D46, karta B). Właściciel: Eryk.
// Przykłady body to prawdziwe zdarzenia z lokalnego serwera (kurs partner-test), a kod sprawdzania podpisu
// był uruchomiony na zdarzeniach odebranych przez webhook.site. Zmiana wysyłki = zmiana tej strony (i ataku M3).
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsSection } from "@/components/docs/DocsLayout";
import { MAX_DELIVERY_ATTEMPTS, RETRY_SCHEDULE_MS } from "@/lib/partnerEvents";
import { MAX_ACTIVE_WEBHOOKS } from "@/lib/partnerWebhooks";

const AUTH = `-H "Authorization: Bearer $PARTNER_KEY"`;

/** Zdarzenia odebrane przez webhook.site z lokalnego serwera — bajt w bajt, tylko sformatowane do czytania. */
const PURCHASED_EXAMPLE = {
  id: "evt_402f8fc8bc73d6f79e47e59fae58c8b1",
  type: "ticket.purchased",
  createdAt: "2026-12-11T02:45:04.580Z",
  data: {
    reservationId: "6b1b63b0e2d4fa11f9af09e6",
    eventId: "partner-test",
    seatId: "1-1",
    code: "AXFP-RYDZ",
    amount: 1900,
    paidAt: "2026-12-11T02:45:04.500Z",
    channel: "api",
    paidWith: "partner",
  },
};

const EXPIRED_EXAMPLE = {
  id: "evt_3fd1f64c07cab9c67bd552beae67e21f",
  type: "reservation.expired",
  createdAt: "2026-12-11T02:46:17.208Z",
  data: {
    reservationId: "6b1b63b2e2d4fa11f9af09e8",
    eventId: "partner-test",
    seatId: "1-2",
    expiresAt: "2026-12-11T02:46:06.922Z",
    channel: "api",
  },
};

const NODE_VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

/** rawBody — dokładnie te bajty, które przyszły (nie JSON.stringify po sparsowaniu). */
export function verifyKonduktorSignature(rawBody, headers, secret) {
  const timestamp = String(headers["x-timestamp"] ?? "");
  const signature = String(headers["x-signature"] ?? "");
  if (!/^\\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // najwyżej 5 min różnicy
  const expected = createHmac("sha256", secret).update(\`\${timestamp}.\${rawBody}\`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b); // porównanie stałoczasowe
}`;

const NODE_HANDLER = `import express from "express";
import { verifyKonduktorSignature } from "./verify.js";

const app = express();
const seen = new Set(); // w produkcji: baza z unikalnym id

// express.raw — surowe bajty, nie express.json(): podpis liczy się z body dokładnie takiego, jakie przyszło.
app.post("/konduktor", express.raw({ type: "application/json" }), (req, res) => {
  const rawBody = req.body.toString("utf8");
  if (!verifyKonduktorSignature(rawBody, req.headers, process.env.KONDUKTOR_WEBHOOK_SECRET)) {
    return res.sendStatus(400);
  }
  const event = JSON.parse(rawBody);
  res.sendStatus(200); // najpierw 2xx (najwyżej 5 s), potem praca
  if (seen.has(event.id)) return; // powtórka — już obsłużone
  seen.add(event.id);
  // … zapisz sprzedaż / zwolnij miejsce u siebie
});

app.listen(8080);`;

const PYTHON_VERIFY = `import hashlib
import hmac
import time


def verify_konduktor_signature(raw_body: bytes, headers, secret: str) -> bool:
    """raw_body — dokładnie te bajty, które przyszły (np. request.get_data() we Flasku)."""
    timestamp = headers.get("X-Timestamp", "")
    signature = headers.get("X-Signature", "")
    if not (timestamp.isascii() and timestamp.isdigit()) or abs(time.time() - int(timestamp)) > 300:
        return False
    expected = hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    # Porównanie stałoczasowe na bajtach — tekst spoza ASCII w nagłówku nie rzuci TypeError.
    return hmac.compare_digest(expected.encode(), signature.encode())`;

const HEADERS: [string, string][] = [
  ["Content-Type", "application/json"],
  ["X-Timestamp", "sekundy Unix chwili tej próby wysyłki — przy każdej próbie nowe"],
  ["X-Signature", "HMAC-SHA256 z tekstu „<X-Timestamp>.<body>”, kluczem jest cały sekret (z whsec_), hex małymi literami"],
  ["X-Event-Id", "id zdarzenia — to samo co id w body i przy każdej próbie"],
  ["X-Event-Type", "ticket.purchased albo reservation.expired"],
  ["User-Agent", "Konduktor-Webhooks/1.0"],
];

const PURCHASED_FIELDS: [string, string][] = [
  ["reservationId", "id rezerwacji (24 znaki hex)"],
  ["eventId, seatId", "kurs i miejsce („1-1” = wagon 1, miejsce 1)"],
  ["code", "kod biletu XXXX-XXXX — pokaż go klientowi"],
  ["amount", "cena w groszach (1900 = 19,00 zł)"],
  ["paidAt", "chwila sprzedaży (ISO 8601, UTC)"],
  ["channel", "api — rezerwacja z API, mcp — z asystenta AI"],
  ["paidWith", "partner — Twoje potwierdzenie (rozliczenie z nami), customer — klient zapłacił kartą przez link z asystenta"],
];

const EXPIRED_FIELDS: [string, string][] = [
  ["reservationId, eventId, seatId", "jak wyżej"],
  ["expiresAt", "do kiedy rezerwacja trzymała miejsce (ISO 8601, UTC)"],
  ["channel", "api albo mcp"],
];

function Table({ head, rows }: { head: [string, string]; rows: [string, string][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[32rem] border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-neutral-300 text-neutral-900">
            <th className="py-1.5 pr-3 font-semibold">{head[0]}</th>
            <th className="py-1.5 font-semibold">{head[1]}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, description]) => (
            <tr key={name} className="border-b border-neutral-100 align-top">
              <td className="py-1.5 pr-3 font-mono text-neutral-900">{name}</td>
              <td className="py-1.5">{description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Subheading({ children }: { children: React.ReactNode }) {
  return <h3 className="border-t border-neutral-200 pt-5 text-base font-semibold text-neutral-900">{children}</h3>;
}

/** „1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h” z harmonogramu w kodzie. */
function scheduleLabel(): string {
  return RETRY_SCHEDULE_MS.map((ms) => (ms < 3_600_000 ? `${ms / 60_000} min` : `${ms / 3_600_000} h`)).join(", ");
}

export function WebhooksSection({ baseUrl }: { baseUrl: string }) {
  const api = `${baseUrl}/api/partner/v1`;
  const totalHours = Math.round(RETRY_SCHEDULE_MS.reduce((sum, ms) => sum + ms, 0) / 3_600_000);

  return (
    <DocsSection id="zdarzenia" title="Zdarzenia i podpis">
      <p>
        Zarejestruj swój adres, a wyślemy na niego <code>POST</code> z każdym zdarzeniem o rezerwacjach założonych Twoim
        kluczem — przez API i przez asystenta AI (MCP). Są dwa typy:
      </p>
      <ul className="list-disc space-y-1 pl-5">
        <li>
          <code>ticket.purchased</code> — bilet sprzedany: zaraz po Twoim <code>POST /reservations/:id/confirm</code> albo po
          tym, jak klient zapłacił kartą przez link od asystenta;
        </li>
        <li>
          <code>reservation.expired</code> — rezerwacja wygasła bez zapłaty, miejsce wróciło do puli. Rezerwacja z API: do
          minuty po <code>expiresAt</code> (albo od razu, gdy po tym czasie odczytasz ją przez{" "}
          <code>GET /reservations/:id</code>). Rezerwacja z asystenta: do 2 minut po <code>expiresAt</code> — czekamy 60 s na
          spóźnione potwierdzenie płatności kartą.
        </li>
      </ul>
      <p>
        <strong>Każda rezerwacja dostaje najwyżej jedno z tych dwóch zdarzeń.</strong> Po <code>reservation.expired</code>{" "}
        rezerwacji nie da się już potwierdzić (<code>410</code>), a spóźniona płatność kartą wraca do klienta.
      </p>

      <Subheading>Rejestracja adresu</Subheading>
      <CodeBlock
        language="bash"
        code={`curl -X POST ${api}/webhooks \\\n  ${AUTH} \\\n  -H "Content-Type: application/json" \\\n  -d '{"url":"https://twoj-serwis.example/konduktor"}'`}
      />
      <CodeBlock
        title="201 Created"
        language="json"
        code={`{\n  "webhookId": "wh_58efc0a8ca94530646551fb9e05801ca",\n  "secret": "whsec_…64 znaki hex…"\n}`}
      />
      <p>
        <strong>Sekret zobaczysz tylko ten jeden raz</strong> — zapisz go od razu po stronie serwera. Każdy webhook ma swój
        sekret. Zgubiony sekret = wyłącz webhook i zarejestruj nowy.
      </p>
      <p>Zasady adresu — inaczej <code>400 VALIDATION_ERROR</code>:</p>
      <ul className="list-disc space-y-1 pl-5">
        <li>
          <code>https://</code>, domyślny port 443, bez loginu i hasła w adresie, najwyżej 2048 znaków;
        </li>
        <li>
          publiczna domena albo publiczny adres IP — nie <code>localhost</code>, <code>.local</code>, <code>.internal</code>{" "}
          ani sieci prywatne. Przy każdej próbie sprawdzamy w DNS wszystkie adresy hosta i łączymy się tylko z nimi; adres prywatny = próba
          nieudana;
        </li>
        <li>
          za przekierowaniem (<code>3xx</code>) nie idziemy — podaj adres końcowy.
        </li>
      </ul>
      <p>
        Masz najwyżej <strong>{MAX_ACTIVE_WEBHOOKS} aktywnych webhooków</strong> (kolejny → <code>409 WEBHOOK_LIMIT</code>).
        Zdarzenie dostaje każdy webhook aktywny w chwili, gdy zdarzenie powstało.
      </p>

      <Subheading>Wyłączanie</Subheading>
      <CodeBlock language="bash" code={`curl -X DELETE ${api}/webhooks/wh_58efc0a8ca94530646551fb9e05801ca \\\n  ${AUTH}`} />
      <CodeBlock
        title="200 OK (także przy powtórce)"
        language="json"
        code={`{ "webhookId": "wh_58efc0a8ca94530646551fb9e05801ca", "active": false }`}
      />
      <p>
        Od tej chwili nie zaczynamy na ten adres żadnej nowej próby — także ponowień, które czekały. Próba, która
        właśnie trwa (najwyżej 5 s), może jeszcze dojść. Nieznany albo cudzy webhook →{" "}
        <code>404 WEBHOOK_NOT_FOUND</code>.
      </p>

      <Subheading>Zdarzenie</Subheading>
      <p>
        Body to JSON <code>{"{ id, type, createdAt, data }"}</code>. Wysyłamy je w jednej linii, bez spacji — poniżej
        sformatowane do czytania. Przy każdej próbie to dokładnie te same bajty. W zdarzeniach nie ma e-maila ani imienia
        klienta.
      </p>
      <CodeBlock title="ticket.purchased" language="json" code={JSON.stringify(PURCHASED_EXAMPLE, null, 2)} />
      <Table head={["data", "Znaczenie"]} rows={PURCHASED_FIELDS} />
      <CodeBlock title="reservation.expired" language="json" code={JSON.stringify(EXPIRED_EXAMPLE, null, 2)} />
      <Table head={["data", "Znaczenie"]} rows={EXPIRED_FIELDS} />

      <Subheading>Nagłówki</Subheading>
      <Table head={["Nagłówek", "Wartość"]} rows={HEADERS} />

      <Subheading>Sprawdzanie podpisu</Subheading>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          Weź <strong>surowe body</strong> — bajty, które przyszły. Nie parsuj i nie serializuj JSON-a przed sprawdzeniem
          (inna kolejność pól albo spacje zmienią podpis).
        </li>
        <li>
          Odrzuć zdarzenie, gdy <code>X-Timestamp</code> różni się od Twojego zegara o więcej niż 5 minut — to chroni przed
          odtworzeniem starego zdarzenia.
        </li>
        <li>
          Policz HMAC-SHA256 z tekstu <code>{"<X-Timestamp>.<surowe body>"}</code>. Kluczem jest cały sekret jako tekst
          UTF-8, razem z prefiksem <code>whsec_</code>. Wynik zapisz jako hex małymi literami.
        </li>
        <li>
          Porównaj wynik z <code>X-Signature</code> <strong>w stałym czasie</strong> (<code>timingSafeEqual</code>,{" "}
          <code>hmac.compare_digest</code>), nie przez <code>==</code>.
        </li>
        <li>Zgadza się → odpowiedz 2xx i dopiero potem parsuj JSON. Nie zgadza się → 400 i zignoruj.</li>
      </ol>
      <CodeBlock title="Node.js — verify.js" language="js" code={NODE_VERIFY} />
      <CodeBlock title="Node.js — przykładowy odbiór (Express)" language="js" code={NODE_HANDLER} />
      <CodeBlock title="Python" language="python" code={PYTHON_VERIFY} />

      <Subheading>Odpowiedź, ponowienia i powtórki</Subheading>
      <ul className="list-disc space-y-1 pl-5">
        <li>
          <strong>Odpowiedz 2xx w ciągu 5 sekund</strong> (licząc razem z połączeniem). Ciężką pracę (zapis, maile,
          wydruk) rób już po odpowiedzi.
        </li>
        <li>
          Wszystko inne — <code>3xx</code>, <code>4xx</code>, <code>5xx</code>, brak odpowiedzi w 5 s, błąd sieci albo
          adres prywatny w DNS — to próba nieudana. Ponawiamy po: {scheduleLabel()}. Po {MAX_DELIVERY_ATTEMPTS} próbach
          (ok. {totalHours} h) przestajemy.
        </li>
        <li>
          Dostawa jest <strong>„co najmniej raz”</strong>: to samo zdarzenie może przyjść więcej niż raz (np. gdy Twoja 2xx
          do nas nie dotarła). Zapisuj obsłużone <code>id</code> i odrzucaj powtórki.
        </li>
        <li>
          <strong>Kolejność nie jest gwarantowana</strong> — zdarzenia różnych rezerwacji mogą przyjść w innej kolejności,
          niż powstały. Kieruj się <code>type</code> i <code>data.reservationId</code>, nie kolejnością.
        </li>
      </ul>
    </DocsSection>
  );
}
