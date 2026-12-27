import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Card } from "./ui";

/**
 * A closed-by-default section: what is needed rarely stays off the page until
 * asked for. The content is only mounted once opened.
 */
export default function Fold({
  title,
  hint,
  card = false,
  children,
}: {
  title: string;
  /** Short text on the right of the closed header. */
  hint?: ReactNode;
  /** Draw it as a card of its own (else a plain section inside one). */
  card?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const body = (
    <>
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 text-left"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={card ? "text-lg font-semibold" : "text-sm font-medium"}>{title}</span>
        <span className="flex min-w-0 items-center gap-2 text-xs text-[var(--color-muted)]">
          {!open && hint}
          <ChevronDown className={`h-4 w-4 shrink-0 transition ${open ? "rotate-180" : ""}`} />
        </span>
      </button>
      {open && <div className="mt-4">{children}</div>}
    </>
  );
  return card ? <Card className="p-5">{body}</Card> : <div className="border-t border-[var(--color-border)] pt-3">{body}</div>;
}
