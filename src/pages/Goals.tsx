import { PageHeader } from "../components/ui";
import GlidePathSettings from "../components/GlidePathSettings";
import MonthlyPlanPanel from "../components/MonthlyPlanPanel";
import SavingsTargets from "../components/SavingsTargets";
import RefillTargets from "../components/RefillTargets";

/**
 * Three questions, one card each: what to do with this month's money, whether
 * the weights are on course, and how the medium-term goals stand. Everything
 * needed rarely (DCA goals, bands, simulation, versions) is folded inside its
 * card; the refill goals only take space while there is one.
 */
export default function Goals() {
  return (
    <div>
      <PageHeader title="Célok" />
      <div className="space-y-4">
        <MonthlyPlanPanel />
        <GlidePathSettings />
        <SavingsTargets />
        <RefillTargets />
      </div>
    </div>
  );
}
