// [E5] /docs — dokumentacja dla partnerów (CONTRACT.md §5, D46). Szkielet i wstęp: Mateusz;
// sekcje: API (Kamil), Zdarzenia i podpis (Eryk), Asystent AI (Mateusz).
import type { Metadata } from "next";
import { ApiSection } from "@/components/docs/ApiSection";
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsLayout, DocsSection } from "@/components/docs/DocsLayout";
import { McpSection } from "@/components/docs/McpSection";
import { WebhooksSection } from "@/components/docs/WebhooksSection";

export const metadata: Metadata = { title: "Dla partnerów — dokumentacja API" };

const TOC = [
  { id: "wstep", label: "Wstęp" },
  { id: "bledy", label: "Format błędów" },
  { id: "api", label: "API" },
  { id: "zdarzenia", label: "Zdarzenia i podpis" },
  { id: "mcp", label: "Asystent AI (MCP)" },
];

/** Adres w przykładach — z APP_URL (D10), nigdy z nagłówka Host. */
function baseUrl(): string {
  return (process.env.APP_URL?.trim() || "https://projekt-pas.vercel.app").replace(/\/+$/, "");
}

export default function DocsPage() {
  const base = baseUrl();
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-bold">Dla partnerów</h1>
        <p className="mt-1 text-neutral-600">
          Sprzedawaj bilety Konduktora u siebie: API do rezerwacji, powiadomienia o sprzedaży i serwer MCP dla
          asystentów AI.
        </p>
      </header>
      <DocsLayout toc={TOC}>
        <DocsSection id="wstep" title="Wstęp">
          <p>
            Klucz API dostajesz od nas osobno (format <code>knd_test_…</code>). Trzymaj go po stronie serwera — nigdy w
            przeglądarce ani w repozytorium. Każde żądanie bez poprawnego klucza dostaje <code>401</code>.
          </p>
          <p>
            Limit: <strong>60 żądań na minutę na klucz</strong>, wspólnie dla API i MCP. Każda odpowiedź ma nagłówki{" "}
            <code>X-RateLimit-Limit</code> i <code>X-RateLimit-Remaining</code>; po przekroczeniu dostajesz{" "}
            <code>429</code> z <code>Retry-After</code> (sekundy).
          </p>
        </DocsSection>
        <DocsSection id="bledy" title="Format błędów">
          <p>Każdy błąd API partnera i narzędzia MCP ma ten sam kształt — stały kod i komunikat po polsku:</p>
          <CodeBlock
            language="json"
            code={`{ "error": { "code": "SEAT_TAKEN", "message": "To miejsce jest już zajęte." } }`}
          />
        </DocsSection>
        <ApiSection baseUrl={base} />
        <WebhooksSection baseUrl={base} />
        <McpSection baseUrl={base} />
      </DocsLayout>
    </div>
  );
}
