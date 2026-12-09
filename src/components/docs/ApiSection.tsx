// [E5] /docs — sekcja „API” (CONTRACT.md D46, karta A). Właściciel: Kamil. SZKIELET — pełna treść w K5.
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsSection } from "@/components/docs/DocsLayout";

export function ApiSection({ baseUrl }: { baseUrl: string }) {
  return (
    <DocsSection id="api" title="API">
      <p>
        Adres bazowy: <code>{baseUrl}/api/partner/v1</code>. Każde żądanie ma nagłówek{" "}
        <code>Authorization: Bearer &lt;klucz&gt;</code>. Limit: 60 żądań na minutę na klucz.
      </p>
      <CodeBlock
        language="bash"
        code={`curl ${baseUrl}/api/partner/v1/events \\\n  -H "Authorization: Bearer $KONDUKTOR_KEY"`}
      />
    </DocsSection>
  );
}
