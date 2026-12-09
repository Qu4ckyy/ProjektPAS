// [E5] Układ /docs: spis treści i sekcje (CONTRACT.md §5, D46). Właściciel: Mateusz.
import type { ReactNode } from "react";

export type DocsTocItem = { id: string; label: string };

export function DocsLayout({ toc, children }: { toc: DocsTocItem[]; children: ReactNode }) {
  return (
    <div className="lg:grid lg:grid-cols-[12rem_1fr] lg:gap-8">
      <nav aria-label="Spis treści" className="mb-6 lg:sticky lg:top-6 lg:mb-0 lg:self-start">
        <p className="mb-2 text-xs font-semibold tracking-wide text-neutral-500 uppercase">Spis treści</p>
        <ul className="space-y-1 text-sm">
          {toc.map((item) => (
            <li key={item.id}>
              <a href={`#${item.id}`} className="text-emerald-800 hover:underline">
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0 space-y-12">{children}</div>
    </div>
  );
}

/** Sekcja z kotwicą — nagłówek h2 i treść. */
export function DocsSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-6">
      <h2 id={`${id}-title`} className="mb-4 text-xl font-bold">
        {title}
      </h2>
      <div className="space-y-3 text-sm leading-relaxed text-neutral-700">{children}</div>
    </section>
  );
}
