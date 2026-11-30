// Rule-based portfolio alerts ("Figyelmeztetések / Teendők").
//
// Pure & deterministic — no AI, no extra data. computeAlerts() derives the
// currently-active alerts from the live summary; reconcileAlertState() keeps a
// synced history (seen / dismissed) so the Alerts page can show which alerts are
// active, which resolved on their own (fulfilled), and which you dismissed.

import type { PortfolioSummary, BondImportReminder } from "./portfolio";
import type { Transaction } from "./model";
import { upcomingEvents } from "./events";
import { formatMoney, formatDate } from "./format";
import { isComplete, monthEnd, prevMonth, type CashflowMonth } from "./cashflow";
import type { BrokerFlow } from "./brokerFlows";

export type AlertSeverity = "high" | "medium" | "info";

export interface Alert {
  /** Stable id used for dismiss / history tracking. */
  id: string;
  severity: AlertSeverity;
  title: string;
  detail?: string;
  /** Optional deep link (router path) to act on the alert. */
  to?: string;
  actionLabel?: string;
  /** Send even during the bot's quiet hours (like a high-severity alert). */
  bypassQuiet?: boolean;
}

/**
 * May this alert go out during the bot's quiet hours (an urgent message)?
 * Only high-severity alerts and the ones marked `bypassQuiet` (e.g. deepening
 * glide-path re-alerts, if the user allows). Whether it is quiet right now is
 * up to the delivery (tg-hub): the rest waits for the morning there.
 */
export const bypassesQuietHours = (a: Alert): boolean =>
  a.severity === "high" || !!a.bypassQuiet;

export interface AlertConfig {
  /** Cash above this (HUF) on any account raises an "idle cash" alert. */
  idleCashHuf: number;
  /** Surface upcoming-event alerts within this many days. */
  eventHorizonDays: number;
  /** Whether the "current-year TBSZ" check is active at all. */
  tbszCheck: boolean;
  /**
   * Cash set aside for a savings goal only stops counting as idle once the
   * goal's date is at most this many days away; before that it is idle money
   * (it could sit in a DKJ maturing by the date).
   */
  reserveGraceDays: number;
}

export const DEFAULT_ALERT_CONFIG: AlertConfig = {
  idleCashHuf: 100_000,
  eventHorizonDays: 14,
  tbszCheck: true,
  reserveGraceDays: 45,
};

const IDLE_KEY = "pf-alert-idle-cash";
const TBSZ_CHECK_KEY = "pf-alert-tbsz-check";
const RESERVE_GRACE_KEY = "pf-alert-reserve-grace-days";

/** Per-device alert config (idle-cash threshold + which checks are enabled). */
export function loadAlertConfig(): AlertConfig {
  let idleCashHuf = DEFAULT_ALERT_CONFIG.idleCashHuf;
  let tbszCheck = DEFAULT_ALERT_CONFIG.tbszCheck;
  let reserveGraceDays = DEFAULT_ALERT_CONFIG.reserveGraceDays;
  try {
    const v = Number(localStorage.getItem(IDLE_KEY));
    if (Number.isFinite(v) && v > 0) idleCashHuf = v;
    // Default ON: only disabled when explicitly stored as '0'.
    tbszCheck = localStorage.getItem(TBSZ_CHECK_KEY) !== "0";
    const g = localStorage.getItem(RESERVE_GRACE_KEY);
    if (g !== null && Number.isFinite(Number(g)) && Number(g) >= 0)
      reserveGraceDays = Math.round(Number(g));
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_ALERT_CONFIG, idleCashHuf, tbszCheck, reserveGraceDays };
}

export function saveReserveGraceDays(days: number) {
  try {
    localStorage.setItem(RESERVE_GRACE_KEY, String(days));
  } catch {
    /* ignore */
  }
}

export function saveIdleCashThreshold(huf: number) {
  try {
    localStorage.setItem(IDLE_KEY, String(huf));
  } catch {
    /* ignore */
  }
}

export function saveTbszCheck(enabled: boolean) {
  try {
    localStorage.setItem(TBSZ_CHECK_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore */
  }
}

/**
 * Binary status checks: each is either OK (green "Rendben" on the Alerts page)
 * or failing (a red alert). Single source of truth so the two views can't drift.
 * Currently: "is there a TBSZ for the current gyűjtőév?".
 */
export interface StatusCheck {
  id: string;
  ok: boolean;
  label: string;
  detail?: string;
  to?: string;
}

export function computeStatusChecks(
  summary: PortfolioSummary,
  config: AlertConfig = DEFAULT_ALERT_CONFIG,
  now: Date = new Date(),
): StatusCheck[] {
  const out: StatusCheck[] = [];

  // Current-year TBSZ check — only if enabled and you actually use TBSZ.
  const usesTbsz = summary.accounts.some((a) => a.account.kind === "tbsz");
  if (config.tbszCheck && usesTbsz) {
    const year = now.getFullYear();
    const tbsz = summary.accounts.find(
      (a) => a.account.kind === "tbsz" && a.account.tbszYear === year,
    );
    out.push({
      id: `tbsz-current:${year}`,
      ok: !!tbsz,
      label: tbsz ? `Idei (${year}) TBSZ megnyitva` : `Nincs ${year}-os TBSZ`,
      detail: tbsz
        ? tbsz.account.name
        : `Az idei befizetésekhez nyiss egy ${year}-ös gyűjtőévűt.`,
      to: tbsz ? `/accounts/${tbsz.account.id}` : undefined,
    });
  }

  return out;
}

/** Currently-active alerts, derived from the live portfolio summary. */
export function computeAlerts(
  summary: PortfolioSummary,
  config: AlertConfig = DEFAULT_ALERT_CONFIG,
  now: Date = new Date(),
  /** Used to hide coupon events whose payment has already been imported. */
  transactions: Transaction[] = [],
  /**
   * Cash set aside for savings goals due soon (see
   * AlertConfig.reserveGraceDays), per account — not idle.
   */
  reserved?: Map<string, number>,
  /**
   * ALL cash set aside for goals still ahead, per account: the part beyond
   * `reserved` (goals further away) is idle, and the alert says so.
   */
  reservedAll?: Map<string, number>,
  /** The emergency reserve held on each account: not idle either. */
  emergency?: Map<string, number>,
): Alert[] {
  const out: Alert[] = [];

  // 0) Unknown FX rate — the affected amounts are shown at 1 HUF/unit, so the
  // totals are wrong until a rate arrives. Loud, because it is silent otherwise.
  if (summary.missingFxCcys.length > 0) {
    out.push({
      id: `missing-fx:${[...summary.missingFxCcys].sort().join(",")}`,
      severity: "high",
      title: `Hiányzó árfolyam: ${summary.missingFxCcys.join(", ")}`,
      detail:
        "Ezekhez a devizákhoz még nincs ismert árfolyam, így az érintett tételek forintértéke pontatlan. Általában az első sikeres árfrissítés megoldja.",
    });
  }

  // 1) Idle cash above the threshold, per account.
  for (const acc of summary.accounts) {
    const near = reserved?.get(acc.account.id) ?? 0;
    const held = emergency?.get(acc.account.id) ?? 0;
    const idle = acc.cashValueHuf - near - held;
    if (idle > config.idleCashHuf) {
      // Set aside for goals further away than the grace days: idle too.
      const far = Math.min(idle, Math.max(0, (reservedAll?.get(acc.account.id) ?? near) - near));
      const notes = [
        near > 0 && "a hamarosan esedékes célokra félretett részen felül",
        held > 0 && "a vésztartalékon felül",
        far >= 1 &&
          `ebből ${formatMoney(far)} célra félretett, de a céldátum ${config.reserveGraceDays} napnál messzebb van — addig lejáró papírban (pl. DKJ) is várhatna`,
      ].filter(Boolean);
      out.push({
        id: `idle-cash:${acc.account.id}`,
        severity: "medium",
        title: `Parlagon álló készpénz – ${acc.account.name}`,
        detail: `${formatMoney(idle)} fekszik a számlán${notes.length ? ` (${notes.join("; ")})` : ""}. Érdemes lehet befektetni.`,
        to: `/accounts/${acc.account.id}`,
        actionLabel: "Számla megnyitása",
      });
    }
  }

  // 1b) Bonds valued at par because their series terms are missing — one alert
  // per instrument (a series can sit on several accounts), so the value the app
  // shows for it is just face value until you fill the data in.
  const seenBondData = new Set<string>();
  for (const acc of summary.accounts) {
    for (const h of acc.holdings) {
      if (!h.bondNeedsData || !h.instrument) continue;
      if (seenBondData.has(h.instrumentKey)) continue;
      seenBondData.add(h.instrumentKey);
      out.push({
        id: `bond-data:${h.instrumentKey}`,
        severity: "medium",
        title: `Hiányzó sorozat-adat – ${h.instrument.name}`,
        detail:
          "Névértéken szerepel, mert hiányoznak a sorozat adatai (kamat, első kamatfizetés). Add meg a pontos értékhez és a kamat-emlékeztetőhöz.",
        to: "/settings",
        actionLabel: "Sorozat-adatok",
      });
    }
  }

  // 2) Failing status checks (e.g. missing current-year TBSZ) → alerts.
  for (const c of computeStatusChecks(summary, config, now)) {
    if (!c.ok) {
      out.push({
        id: c.id,
        severity: "info",
        title: c.label,
        detail: c.detail,
        to: c.to,
      });
    }
  }

  // 3) Upcoming events (coupon / maturity / TBSZ milestone) within the horizon.
  for (const e of upcomingEvents(summary, now, transactions)) {
    if (e.daysUntil > config.eventHorizonDays) continue;
    const when =
      e.daysUntil <= 0
        ? "ma"
        : e.daysUntil === 1
          ? "holnap"
          : `${e.daysUntil} nap múlva`;
    out.push({
      // Title is part of the id: two series maturing on the same day in the
      // same account must not collapse into (and get dismissed as) one alert.
      id: `event:${e.date}:${e.kind}:${e.accountId ?? ""}:${e.title}`,
      severity: e.daysUntil <= 3 ? "high" : "medium",
      title: e.title,
      detail: e.detail ? `${when} · ${e.detail}` : when,
      to: "/calendar",
    });
  }

  return out;
}

/**
 * Nudge to re-import when a bond event has (almost certainly) paid — coupons,
 * and maturity redemptions — but isn't in the data yet. The credit usually
 * lands ~1 day before the nominal date.
 */
export function bondImportAlerts(reminders: BondImportReminder[]): Alert[] {
  return reminders.map((r) => {
    const amount = r.amountHuf ? ` (~${formatMoney(r.amountHuf)})` : "";
    return r.kind === "maturity"
      ? {
          id: `maturity-import:${r.instrumentKey}:${r.date}`,
          severity: "high" as AlertSeverity,
          title: `Lejárat – ${r.name}`,
          detail: `A ${formatDate(r.date)} lejárt${amount}, de még szerepel a portfólióban. Importáld az adatokat a beváltás rögzítéséhez.`,
          to: "/import",
          actionLabel: "Importálás",
        }
      : {
          id: `coupon-import:${r.instrumentKey}:${r.date}`,
          severity: "high" as AlertSeverity,
          title: `Kamatfizetés – ${r.name}`,
          detail: `A ${formatDate(r.date)} kamatot általában 1 nappal korábban fizetik${amount}. Ha már megjött, importáld az adatokat a frissítéshez.`,
          to: "/import",
          actionLabel: "Importálás",
        };
  });
}

/**
 * "Upload the statement": the bank saw money going to or coming from a broker,
 * and no imported transaction covers it (brokerFlows.ts). One per bank row; it
 * fulfils itself with the import.
 */
export function statementAlerts(unmatched: BrokerFlow[]): Alert[] {
  return unmatched.map((f) => {
    const name = f.broker === "lightyear" ? "Lightyear" : "Államkincstár";
    return {
      id: `statement:${f.id}`,
      severity: "medium" as AlertSeverity,
      title: `${name}-kivonat feltöltése – ${formatDate(f.day)}`,
      detail: `A bankban ${formatMoney(f.amount, f.currency)} ${f.out ? "ment ide" : "érkezett innen"}: ${name}. Ez még nincs benne egyik feltöltött kivonatban sem; töltsd fel a frisset.`,
      to: "/import",
      actionLabel: "Importálás",
    };
  });
}

const MONTH_NAMES = [
  "január", "február", "március", "április", "május", "június",
  "július", "augusztus", "szeptember", "október", "november", "december",
];

/**
 * Monthly nudge: the previous month's data is missing (or the export was taken
 * before that month ended). Only for those who have cash flow data already, and
 * it fulfils itself with the import. `day` is today's local "YYYY-MM-DD".
 */
export function cashflowImportAlerts(months: CashflowMonth[], day: string): Alert[] {
  if (months.length === 0) return [];
  const prev = prevMonth(day.slice(0, 7));
  const have = months.find((m) => m.month === prev);
  // No spending in a month leaves no row at all, so a later month that is
  // there says the export reached past it.
  const covered = have ? isComplete(have) : months.some((m) => m.month > prev && m.through >= monthEnd(prev));
  if (covered) return [];
  const name = `${prev.slice(0, 4)}. ${MONTH_NAMES[+prev.slice(5, 7) - 1]}`;
  // Fed by PocketPilot there is nothing to export by hand: its payday run is overdue.
  if (months.some((m) => m.source === "pocketpilot"))
    return [
      {
        id: `cashflow-import:${prev}`,
        severity: "info",
        title: `A PocketPilot pénzáramlása nem jött meg – ${name}`,
        detail: `A fizetésnapi átvétel még nem hozta meg a(z) ${name} adatait. Ellenőrizd, hogy a PC és az ütemező futott-e (portfólió, pocketpilot-cashflow job).`,
        to: "/cashflow",
        actionLabel: "Pénzáramlás",
      },
    ];
  return [
    {
      id: `cashflow-import:${prev}`,
      severity: "info",
      title: `1Money-export feltöltése – ${name}`,
      detail: `Az 1Money-ban készíts új CSV-exportot, és töltsd fel, hogy a(z) ${name} is bekerüljön a pénzáramlásba.`,
      to: "/import",
      actionLabel: "Importálás",
    },
  ];
}

// ---- Manual reminders (user-created to-dos, synced) ------------------------

/**
 * A user-created to-do — e.g. the allocation card's monthly buy suggestion
 * saved with one click. Synced across devices like goals; dismissing the alert
 * removes the reminder (tombstoned), and it then shows up as fulfilled.
 */
export interface Reminder {
  id: string;
  createdAt: string;
  severity: AlertSeverity;
  title: string;
  detail?: string;
  /** Optional deep link (router path). */
  to?: string;
  /**
   * A planned rebalancing transaction saved from a glide-path suggestion. It
   * is only a plan: nothing is executed — the real trade arrives through the
   * usual statement import. `detail` carries the same steps as text, so the
   * alert list and the Telegram bot show them without knowing this field.
   */
  plan?: PlannedTrade[];
}

export interface PlannedTrade {
  /** "hold" = keep it in cash until a goal's date (monthly plan). */
  side: "buy" | "sell" | "redirect" | "hold" | "transfer";
  /** A redirect asking for incoming money (else: steering it away). */
  redirectIn?: boolean;
  bucketName: string;
  instrumentKey?: string;
  instrumentName?: string;
  amountHuf: number;
  quantity?: number;
  costHuf?: number;
  /** The account the trade happens on. */
  accountLabel?: string;
}

export const REMINDER_ALERT_PREFIX = "reminder:";

/** Reminders as alerts. Dismissing one removes the reminder (see store). */
export function reminderAlerts(reminders: Reminder[]): Alert[] {
  return reminders.map((r) => ({
    id: `${REMINDER_ALERT_PREFIX}${r.id}`,
    severity: r.severity,
    title: r.title,
    detail: r.detail,
    to: r.to,
  }));
}

// ---- Synced history (seen / dismissed) ------------------------------------

export interface AlertRecord {
  /** 'seen' = surfaced & still trackable; 'dismissed' = user hid it. */
  status: "seen" | "dismissed";
  firstSeenAt: string;
  dismissedAt?: string;
  /** Snapshot of the display fields at first sight, for the history view. */
  title: string;
  detail?: string;
  severity: AlertSeverity;
}

export type AlertState = Record<string, AlertRecord>;

export interface AlertHistoryItem extends AlertRecord {
  id: string;
}

/**
 * Fold the currently-active alerts into the stored state.
 *  - New active alert → recorded as 'seen'.
 *  - A dismissed alert whose condition no longer holds → released back to
 *    'seen' (so a later re-trigger shows again, and it now counts as fulfilled).
 * Returns the next state plus whether anything actually changed (to avoid
 * needless persistence / sync churn). Existing titles are never rewritten, so a
 * volatile amount in a detail line doesn't cause a write on every refresh.
 */
export function reconcileAlertState(
  prev: AlertState,
  active: Alert[],
  now: string,
): { state: AlertState; changed: boolean } {
  const activeIds = new Set(active.map((a) => a.id));
  const next: AlertState = { ...prev };
  let changed = false;

  for (const a of active) {
    if (!next[a.id]) {
      next[a.id] = {
        status: "seen",
        firstSeenAt: now,
        title: a.title,
        detail: a.detail,
        severity: a.severity,
      };
      changed = true;
    }
  }

  for (const [id, rec] of Object.entries(next)) {
    if (rec.status === "dismissed" && !activeIds.has(id)) {
      next[id] = { ...rec, status: "seen", dismissedAt: undefined };
      changed = true;
    }
  }

  return { state: next, changed };
}

/** Split active alerts + stored state into the three display buckets. */
export function categorizeAlerts(
  active: Alert[],
  state: AlertState,
): {
  active: Alert[];
  fulfilled: AlertHistoryItem[];
  dismissed: AlertHistoryItem[];
} {
  const activeIds = new Set(active.map((a) => a.id));
  const dismissedIds = new Set(
    Object.entries(state)
      .filter(([, r]) => r.status === "dismissed")
      .map(([id]) => id),
  );
  const visibleActive = active.filter((a) => !dismissedIds.has(a.id));
  const fulfilled: AlertHistoryItem[] = [];
  const dismissed: AlertHistoryItem[] = [];
  for (const [id, rec] of Object.entries(state)) {
    if (rec.status === "dismissed") dismissed.push({ id, ...rec });
    else if (!activeIds.has(id)) fulfilled.push({ id, ...rec });
  }
  const byRecent = (a: AlertHistoryItem, b: AlertHistoryItem) =>
    (b.dismissedAt ?? b.firstSeenAt).localeCompare(
      a.dismissedAt ?? a.firstSeenAt,
    );
  fulfilled.sort(byRecent);
  dismissed.sort(byRecent);
  return { active: visibleActive, fulfilled, dismissed };
}
