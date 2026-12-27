// Cross-device sync via a PRIVATE GitHub repo (Contents API).
// The portfolio snapshot lives as a JSON file in a repo only you can read.
// The token is stored locally (per device) — never committed, never synced.

import type { Account, Instrument, Transaction } from "./model";
import type { AlertState, Reminder } from "./alerts";
import type { Goal } from "./goals";
import type { SyncedPrefs } from "./prefs";

const API = "https://api.github.com";
const CONFIG_KEY = "portfolio.syncConfig";

export interface SyncConfig {
  token: string;
  owner: string;
  repo: string;
  path: string;
  branch?: string;
}

export interface PortfolioSnapshot {
  version: 1;
  exportedAt: string;
  accounts: Account[];
  instruments: Instrument[];
  transactions: Transaction[];
  /** Alert history (seen / dismissed), synced across devices. */
  alertState?: AlertState;
  /** Fixed savings goals (DCA), synced across devices. */
  goals?: Goal[];
  /**
   * Tombstones: ids of goals deleted on any device. Without these a delete is
   * silently undone, because the merge only ever unions goals — the other
   * copy (local or remote) would re-add the just-removed goal.
   */
  deletedGoalIds?: string[];
  /**
   * Account tombstones: id -> deletion time (ISO). An account (and all its
   * transactions) is dropped on every device unless its `restoredAt` is newer.
   */
  deletedAccounts?: Record<string, string>;
  /** User-created reminders (to-dos), synced across devices. */
  reminders?: Reminder[];
  /** Tombstones for reminders dismissed/deleted on any device. */
  deletedReminderIds?: string[];
  /**
   * Tombstones for alert-history records removed on purpose (e.g. alerts
   * raised from stale data): without them the union re-adds the record from
   * any device that still holds it.
   */
  deletedAlertIds?: string[];
  /**
   * Planning preferences (target allocation, forecast settings) — per-field
   * last-write-wins by updatedAt. Secrets (token, AI key) are never here.
   */
  prefs?: SyncedPrefs;
}

export function loadSyncConfig(): SyncConfig | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return raw ? (JSON.parse(raw) as SyncConfig) : null;
  } catch {
    return null;
  }
}

export function saveSyncConfig(config: SyncConfig | null) {
  if (config) localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  else localStorage.removeItem(CONFIG_KEY);
}

const AUTOSYNC_KEY = "portfolio.autoSync";

/** Auto-push after import/edits is on by default once sync is configured. */
export function loadAutoSync(): boolean {
  try {
    return localStorage.getItem(AUTOSYNC_KEY) !== "false";
  } catch {
    return true;
  }
}

export function saveAutoSync(enabled: boolean) {
  try {
    localStorage.setItem(AUTOSYNC_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage failures
  }
}

// ---- UTF-8 safe base64 (GitHub wants base64 content) ----------------------
function toBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function fromBase64(b64: string): string {
  const clean = b64.replace(/\n/g, "");
  const bin = atob(clean);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function ghFetch(
  config: SyncConfig,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(`${API}${path}`, {
    // GitHub lets the browser keep an answer for a minute: a file written meanwhile would come back old.
    cache: "no-store",
    // A hung read must not keep the start-up (and the headline) waiting forever.
    ...(!init?.method && { signal: AbortSignal.timeout(30_000) }),
    ...init,
    headers: {
      Authorization: `Bearer ${config.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init?.headers ?? {}),
    },
  });
}

/** Quick credential / access check. Returns the login on success. */
export async function verifyAccess(config: SyncConfig): Promise<string> {
  const res = await ghFetch(config, `/repos/${config.owner}/${config.repo}`);
  if (res.status === 404)
    throw new Error("A repó nem található vagy a token nem fér hozzá.");
  if (res.status === 401) throw new Error("Érvénytelen token.");
  if (!res.ok) throw new Error(`GitHub hiba: HTTP ${res.status}`);
  const data = (await res.json()) as { full_name: string };
  return data.full_name;
}

/**
 * Minimal shape/version gate so a corrupt or newer-versioned cloud file can't
 * poison local state (the merge writes straight into IndexedDB).
 */
export function validateSnapshot(
  x: unknown,
  what = "felhő-mentés",
): PortfolioSnapshot {
  const s = x as Partial<PortfolioSnapshot> | null;
  if (!s || typeof s !== "object")
    throw new Error(`Sérült ${what}: nem objektum.`);
  if (typeof s.version === "number" && s.version > 1)
    throw new Error(
      `A ${what} újabb app-verzióval készült — frissítsd az appot ezen az eszközön.`,
    );
  if (
    !Array.isArray(s.accounts) ||
    !Array.isArray(s.instruments) ||
    !Array.isArray(s.transactions)
  )
    throw new Error(`Sérült ${what}: hiányzó listák.`);
  for (const t of s.transactions as unknown as Array<Record<string, unknown>>) {
    if (
      !t ||
      typeof t.id !== "string" ||
      typeof t.accountId !== "string" ||
      typeof t.date !== "string"
    )
      throw new Error(`Sérült ${what}: hibás tranzakció-bejegyzés.`);
  }
  return s as PortfolioSnapshot;
}

/**
 * Read any file of the sync repo (the snapshot, the news digests). Returns
 * null if it doesn't exist yet.
 */
export async function getRepoFile(
  config: SyncConfig,
  path: string,
): Promise<{ text: string; sha: string } | null> {
  const ref = config.branch ? `?ref=${config.branch}` : "";
  const contentsPath = `/repos/${config.owner}/${config.repo}/contents/${path}${ref}`;
  const res = await ghFetch(config, contentsPath);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Letöltés sikertelen: HTTP ${res.status}`);
  const data = (await res.json()) as { content: string; sha: string };
  let text: string;
  if (data.content) {
    text = fromBase64(data.content);
  } else {
    // Files over ~1 MB come back with empty content — refetch the raw blob.
    const raw = await ghFetch(config, contentsPath, {
      headers: { Accept: "application/vnd.github.raw+json" },
    });
    if (!raw.ok) throw new Error(`Letöltés sikertelen: HTTP ${raw.status}`);
    text = await raw.text();
  }
  return { text, sha: data.sha };
}

/**
 * Write any file of the sync repo (create, or update when `sha` is the
 * current version's). Returns the new sha.
 */
export async function putRepoFile(
  config: SyncConfig,
  path: string,
  text: string,
  message: string,
  sha?: string,
): Promise<string> {
  const body = {
    message,
    content: toBase64(text),
    sha,
    branch: config.branch,
  };
  const res = await ghFetch(
    config,
    `/repos/${config.owner}/${config.repo}/contents/${path}`,
    { method: "PUT", body: JSON.stringify(body) },
  );
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Feltöltés sikertelen: HTTP ${res.status} ${txt}`);
  }
  const data = (await res.json()) as { content: { sha: string } };
  return data.content.sha;
}

/** Read the snapshot file. Returns null if it doesn't exist yet. */
export async function getRemoteSnapshot(
  config: SyncConfig,
): Promise<{ snapshot: PortfolioSnapshot; sha: string } | null> {
  const file = await getRepoFile(config, config.path);
  if (!file) return null;
  const snapshot = validateSnapshot(JSON.parse(file.text));
  return { snapshot, sha: file.sha };
}

/** Write the snapshot file (create or update). */
export async function putRemoteSnapshot(
  config: SyncConfig,
  snapshot: PortfolioSnapshot,
  sha?: string,
): Promise<string> {
  return putRepoFile(
    config,
    config.path,
    JSON.stringify(snapshot, null, 2),
    `portfólió mentés ${snapshot.exportedAt}`,
    sha,
  );
}
