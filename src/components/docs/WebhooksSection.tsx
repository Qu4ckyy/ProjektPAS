// [E5] /docs — sekcja „Zdarzenia i podpis” (CONTRACT.md D46, karta B). Właściciel: Eryk. SZKIELET — pełna treść w E5.
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsSection } from "@/components/docs/DocsLayout";

export function WebhooksSection({ baseUrl }: { baseUrl: string }) {
  return (
    <DocsSection id="zdarzenia" title="Zdarzenia i podpis">
      <p>
        Zarejestruj adres https, a wyślemy na niego zdarzenia <code>ticket.purchased</code> i{" "}
        <code>reservation.expired</code>, podpisane nagłówkami <code>X-Timestamp</code> i <code>X-Signature</code>.
      </p>
      <CodeBlock
        language="bash"
        code={`curl -X POST ${baseUrl}/api/partner/v1/webhooks \\\n  -H "Authorization: Bearer $KONDUKTOR_KEY" \\\n  -d '{"url":"https://example.com/konduktor"}'`}
      />
    </DocsSection>
  );
}
