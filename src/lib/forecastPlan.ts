// What the forecast does with new and maturing money when a glide path is set:
// the path's own rule, not a separate "where do coupons go" setting. Money goes
// towards the FINAL weights (buying only), a bond marked "reinvest" rolls into
// a new bond, and once the path has ended the weights are kept by a yearly
// rebalancing. Without this the forecast put every maturing bond into shares
// while the Célok page kept them in bonds.

import type { Instrument } from "./model";
import { BOND_TYPES } from "./bonds";
import { isActive, isCashKey, type GlideConfig } from "./glidePath";

export interface ForecastPlan {
  /** Final weight of the growing assets (0..1); the rest is bonds and cash. */
  growthWeight: number;
  /** Share of the non-growing part that is a cash bucket (earns nothing). */
  cashShare: number;
  /** Bonds whose redemption is rolled into a new bond. */
  rollKeys: string[];
  /** YYYY-MM the path ends: from then on the weights are kept once a year. */
  endMonth: string;
}

/** The plan of the glide path in force; undefined when there is none. */
export function planFromGlide(
  cfg: GlideConfig | undefined,
  instruments: Map<string, Pick<Instrument, "type">>,
): ForecastPlan | undefined {
  if (!isActive(cfg)) return undefined;
  const sum = cfg.buckets.reduce((s, b) => s + b.finalWeight, 0);
  if (!(sum > 0)) return undefined;

  let growth = 0;
  let cash = 0;
  for (const b of cfg.buckets) {
    // The rules also list papers no longer held (a matured T-bill), whose type
    // is unknown: `onMaturity` is only ever set on bonds, the rest says nothing.
    const kinds = new Set(
      Object.entries(cfg.instruments)
        .filter(([, r]) => r.bucketId === b.id)
        .map(([key, r]) => {
          if (isCashKey(key)) return "cash";
          const type = instruments.get(key)?.type;
          if (type) return BOND_TYPES.has(type) ? "bond" : "growth";
          return r.onMaturity ? "bond" : "unknown";
        }),
    );
    if (kinds.has("growth")) growth += b.finalWeight;
    else if (kinds.has("bond")) continue;
    else if (kinds.has("cash")) cash += b.finalWeight;
    else growth += b.finalWeight;
  }
  const rest = sum - growth;
  return {
    growthWeight: growth / sum,
    cashShare: rest > 0 ? cash / rest : 0,
    rollKeys: Object.entries(cfg.instruments)
      .filter(([, r]) => r.onMaturity === "reinvest")
      .map(([key]) => key),
    endMonth: cfg.buckets.reduce((m, b) => (b.endDate > m ? b.endDate : m), "").slice(0, 7),
  };
}
