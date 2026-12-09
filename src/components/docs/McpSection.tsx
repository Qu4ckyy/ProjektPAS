// [E5] /docs — sekcja „Asystent AI (MCP)” (CONTRACT.md D46, karta C). Właściciel: Mateusz. SZKIELET — pełna treść w M2.
import { CodeBlock } from "@/components/docs/CodeBlock";
import { DocsSection } from "@/components/docs/DocsLayout";

export function McpSection({ baseUrl }: { baseUrl: string }) {
  return (
    <DocsSection id="mcp" title="Asystent AI (MCP)">
      <p>
        Serwer MCP: <code>{baseUrl}/api/mcp</code> (Streamable HTTP), ten sam klucz w nagłówku{" "}
        <code>Authorization</code>. Narzędzia: <code>search_events</code>, <code>get_seats</code>,{" "}
        <code>reserve_seat</code>, <code>get_reservation</code>.
      </p>
      <CodeBlock
        language="bash"
        code={`claude mcp add --transport http konduktor ${baseUrl}/api/mcp \\\n  --header "Authorization: Bearer $KONDUKTOR_KEY"`}
      />
    </DocsSection>
  );
}
