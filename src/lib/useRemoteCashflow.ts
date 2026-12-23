import { useEffect } from "react";
import { usePortfolio, useAlertsReadiness } from "./store";
import { REMOTE_CASHFLOW_PATH, parseRemoteCashflow } from "./cashflowRemote";
import { importRemoteCashflow } from "./cashflowItems";
import { setMonthStarts } from "./monthStarts";

/** The file changes after each bank refresh: looked at again this often at most. */
const REFRESH_MS = 10 * 60_000;

/**
 * Takes in PocketPilot's cash flow from the sync repo — only once this device
 * reflects the cloud copy, so its skips are moved on top of the synced ones.
 * Best-effort: a failure is logged and the next visit tries again.
 */
export function useRemoteCashflow() {
  const target = usePortfolio((s) => s.syncTarget);
  const ready = useAlertsReadiness() === "ready";
  useEffect(() => {
    if (!target || !ready) return;
    let at = 0;
    const take = async () => {
      if (Date.now() - at < REFRESH_MS) return;
      at = Date.now();
      try {
        const file = await target.store.read(REMOTE_CASHFLOW_PATH);
        if (!file) return;
        const remote = parseRemoteCashflow(file.text);
        // The goals and the plan are counted from the transactions: a new array makes them count again.
        if (setMonthStarts(remote.monthStarts)) usePortfolio.setState((s) => ({ transactions: [...s.transactions] }));
        await importRemoteCashflow(remote);
      } catch (e) {
        at = 0;
        console.warn("PocketPilot cash flow:", e);
      }
    };
    void take();
    const onShow = () => {
      if (document.visibilityState === "visible") void take();
    };
    document.addEventListener("visibilitychange", onShow);
    const timer = setInterval(onShow, REFRESH_MS);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [target, ready]);
}
