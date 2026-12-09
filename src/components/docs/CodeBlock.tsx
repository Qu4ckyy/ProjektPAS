"use client";
// [E5] Blok kodu z przyciskiem „Kopiuj” dla /docs (CONTRACT.md §5, D46). Właściciel: Mateusz.
import { useState } from "react";

export function CodeBlock({ code, language, title }: { code: string; language?: string; title?: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <figure className="my-4 overflow-hidden rounded-lg border border-neutral-800 bg-neutral-950 text-neutral-100">
      <figcaption className="flex items-center justify-between gap-2 border-b border-neutral-800 px-3 py-1.5 text-xs text-neutral-400">
        <span>{title ?? language ?? "kod"}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded px-2 py-0.5 font-medium text-neutral-200 hover:bg-neutral-800 focus-visible:outline-2 focus-visible:outline-neutral-200"
        >
          <span aria-live="polite">{copied ? "Skopiowano" : "Kopiuj"}</span>
        </button>
      </figcaption>
      <pre className="overflow-x-auto p-3 text-[13px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </figure>
  );
}
