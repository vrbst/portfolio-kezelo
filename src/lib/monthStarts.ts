// Where a payday month starts. The rule is the previous month's last working
// day; PocketPilot lets the owner pick another day for a month (e.g. January
// from an early December salary) and hands those days over with the cash flow
// (cashflowRemote.ts), so the goals and the Havi terv turn on the same day.
// Kept per device: every device and the bot read the same file.

import { lastWorkdayOfMonth } from "./huCalendar";

/** "YYYY-MM" → its chosen first day, "YYYY-MM-DD". */
export type MonthStarts = Record<string, string>;

const KEY = "pf-month-starts";
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const isMonthStarts = (v: unknown): v is MonthStarts =>
  !!v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.entries(v).every(([m, d]) => MONTH.test(m) && typeof d === "string" && DAY.test(d));

let starts: MonthStarts | null = null;

function current(): MonthStarts {
  if (starts) return starts;
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    starts = isMonthStarts(v) ? v : {};
  } catch {
    // No storage (yet): asked again, the bot sets one up later.
    return {};
  }
  return starts;
}

/** Take over the chosen days; true when they changed. */
export function setMonthStarts(next: MonthStarts): boolean {
  const sorted = Object.fromEntries(Object.entries(next).sort());
  if (JSON.stringify(sorted) === JSON.stringify(current())) return false;
  starts = sorted;
  try {
    localStorage.setItem(KEY, JSON.stringify(sorted));
  } catch {
    /* ignore */
  }
  return true;
}

const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The month's chosen first day, if there is one. `month0` may run over the year. */
function chosenStart(year: number, month0: number): string | undefined {
  const d = new Date(year, month0, 1, 12);
  return current()[`${d.getFullYear()}-${pad(d.getMonth() + 1)}`];
}

/**
 * The day (local noon) the month's pay arrives, i.e. the NEXT month starts: its
 * last working day, or the chosen day — which may even be early next month.
 */
export function paydayOf(year: number, month0: number): Date {
  const chosen = chosenStart(year, month0 + 1);
  if (chosen) return new Date(`${chosen}T12:00:00`);
  const first = new Date(year, month0, 1, 12);
  return new Date(first.getFullYear(), first.getMonth(), lastWorkdayOfMonth(first.getFullYear(), first.getMonth()), 12);
}

/** The payday month a local calendar day belongs to. */
export function paydayMonth(date: Date): { year: number; month0: number } {
  const y = date.getFullYear();
  const m = date.getMonth();
  const day = dayOf(date);
  const own = chosenStart(y, m);
  const shift = day >= dayOf(paydayOf(y, m)) ? 1 : own && day < own ? -1 : 0;
  const d = new Date(y, m + shift, 1, 12);
  return { year: d.getFullYear(), month0: d.getMonth() };
}
