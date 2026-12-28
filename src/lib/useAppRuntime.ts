import { useEffect } from "react";
import { useLightyearFeed } from "./lightyearFeed";
import { useActiveAlerts, useAlertsReadiness, usePortfolio } from "./store";
import { useRemoteCashflow } from "./useRemoteCashflow";

/** Re-fetch live prices at most this often when refreshing on tab focus. */
const REFRESH_MS = 5 * 60 * 1000;

/** The start-up runs once per page load, not again when the user changes shells. */
const started = { load: false, cloud: false };

/**
 * Everything the app does in the background while it is open: loading, cloud
 * pull, feeds, price polling, alert history, privacy class. Shared by the two
 * shells (App.tsx and horizont/), of which one is mounted at a time. Returns
 * whether the local data is loaded.
 */
export function useAppRuntime(): boolean {
  const load = usePortfolio((s) => s.load);
  const loaded = usePortfolio((s) => s.loaded);
  const privacy = usePortfolio((s) => s.privacy);
  const refreshPrices = usePortfolio((s) => s.refreshPrices);
  const reconcileAlerts = usePortfolio((s) => s.reconcileAlerts);
  const startupSync = usePortfolio((s) => s.startupSync);
  const refreshHistory = usePortfolio((s) => s.refreshHistory);
  const activeAlerts = useActiveAlerts();
  const alertsReadiness = useAlertsReadiness();

  useEffect(() => {
    if (started.load) return;
    started.load = true;
    void load();
  }, [load]);

  useRemoteCashflow();
  useLightyearFeed();

  // Once local data is loaded, pull from the cloud if it has a newer copy, and
  // fetch the daily chart history for every held security.
  useEffect(() => {
    if (loaded && !started.cloud) {
      started.cloud = true;
      void startupSync();
      void refreshHistory();
    }
  }, [loaded, startupSync, refreshHistory]);

  // Fold the current active alerts into the synced history (seen / fulfilled)
  // — only once this device reflects the cloud copy: alerts from stale local
  // data (or an offline start) must never land in the synced history.
  useEffect(() => {
    if (loaded && alertsReadiness === "ready") reconcileAlerts(activeAlerts);
  }, [loaded, alertsReadiness, activeAlerts, reconcileAlerts]);

  // Keep prices fresh: poll every 5 minutes, and whenever the user returns to
  // the tab (but not more often than REFRESH_MS, to avoid a focus storm).
  useEffect(() => {
    let last = Date.now();
    const refresh = () => {
      last = Date.now();
      void refreshPrices();
    };
    const id = setInterval(refresh, REFRESH_MS);
    const onVisible = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - last > REFRESH_MS
      )
        refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [refreshPrices]);

  useEffect(() => {
    document.documentElement.classList.toggle("privacy-on", privacy);
  }, [privacy]);

  return loaded;
}
