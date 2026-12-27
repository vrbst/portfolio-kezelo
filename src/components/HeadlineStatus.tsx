import { Check, TriangleAlert } from "lucide-react";
import { toLocalDay } from "../lib/day";
import type { HeadlineState } from "../lib/headline";

/** "14:32" today, "12. 25. 21:10" on any other day. */
function when(ms: number): string {
  const d = new Date(ms);
  const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  return new Intl.DateTimeFormat(
    "hu-HU",
    toLocalDay(d) === toLocalDay(new Date()) ? time : { month: "2-digit", day: "2-digit", ...time },
  ).format(d);
}

/** Says whether the headline number is the current one or an earlier one. */
export default function HeadlineStatus({ state, className = "" }: { state: HeadlineState; className?: string }) {
  const { pending, issues, at } = state;
  const cls = `flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] ${className}`;
  if (pending)
    return (
      <span
        className={`${cls} text-[var(--color-muted)]`}
        role="status"
        data-testid="headline-status"
        title="A szám még a korábbi érték, a friss egyszerre jelenik meg, amint minden adat megjött."
      >
        <span className="live-dot relative mr-0.5 h-1.5 w-1.5 rounded-full bg-[var(--color-brand)]" />
        {at ? `${when(at)}-i érték, frissül…` : "korábbi érték, frissül…"}
      </span>
    );
  if (issues.length > 0)
    return (
      <span
        className={`${cls} text-[var(--color-warning)]`}
        role="status"
        data-testid="headline-status"
        title={issues.join(" ")}
      >
        <TriangleAlert className="h-3 w-3" />
        nem teljesen friss
      </span>
    );
  return (
    <span
      className={`${cls} text-[var(--color-positive)]`}
      role="status"
      data-testid="headline-status"
      title="Minden adat megjött, ez a jelenlegi érték."
    >
      <Check className="h-3 w-3" />
      friss{at ? ` · ${when(at)}` : ""}
    </span>
  );
}
