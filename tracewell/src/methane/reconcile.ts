/**
 * The methane reconciliation's arithmetic (R1, FR-MET-04 to FR-MET-07, SAD decision D-36), given
 * each site's counted rows; the engines read the rows, convert them to kg/h and say which they
 * leave out. The native engine's reconcile.rs does the same operations in the same order, so both
 * give the same bits.
 *
 * - A site's inventory is the sum of its rows' rates; each draw adds a lognormal draw of every row,
 *   row by row, from the site's own inventory stream.
 * - A site's measured rate is the mean of its visits' rates, times the share of the period it
 *   operated. A visit's rate is the sum of its groups' means: one group per source a source-level
 *   technology names, or one of all its rows for a whole-site technology. A non-detect is below its
 *   technology's detection threshold, never zero (FR-MET-06): half the threshold in the value, a
 *   uniform draw between zero and the threshold in the draws. Each draw takes as many visits as
 *   the site has, chosen at random with replacement (a bootstrap), so the range includes the
 *   variation between visits as well as each rate's own uncertainty.
 * - The gap is measured minus inventory, the ratio measured divided by inventory, draw by draw; a
 *   gap whose 95% range includes zero agrees.
 * - The totals add the compared sites, draw by draw.
 */
import type {
  Agreement,
  Estimate,
  ReconciliationSettings,
  ReconciliationSite,
  ReconciliationTotals,
  Sensitivity,
  SiteStatus,
} from '@tw/model';
import { Draws, range95, type Spread } from './montecarlo';

/** An inventory row: its rate over the period in kg/h and the spread of its uncertainty. */
export interface InventoryRate {
  rate: number;
  spread: Spread;
}

/**
 * A site-level measurement row: a detection's rate in kg/h and its spread, or a non-detect, whose
 * `rate` is its technology's detection threshold in kg/h.
 */
export interface MeasuredRate {
  detected: boolean;
  rate: number;
  spread: Spread;
}

/** A visit's rows in groups (see the module's notes); no group is empty. */
export type VisitRows = MeasuredRate[][];

/** What the engines read for a site. */
export interface SiteRows {
  name: string;
  inventory: InventoryRate[];
  visits: VisitRows[];
  /** The site's operating hours in the period, or null when no operating data name it. */
  operatingHours: number | null;
  /** Detections in the period from technologies that are not site-level measurements. */
  screening: number;
}

/** A non-detect's share of its threshold in a value: half (FR-MET-06). */
export const NON_DETECT_SHARE = 0.5;

function estimate(value: number, draws: Float64Array): Estimate {
  const { low, high } = range95(draws);
  return { value, low, high };
}

function agreementOf(gap: Estimate): Agreement {
  if (gap.low > 0) return 'higher';
  if (gap.high < 0) return 'lower';
  return 'agree';
}

/** The mean of the visits' rates, with each non-detect at `share` of its threshold. */
function visitsValue(visits: readonly VisitRows[], share: number): number {
  let sum = 0;
  for (const v of visits) {
    let rate = 0;
    for (const g of v) {
      let s = 0;
      for (const r of g) s += r.detected ? r.rate : r.rate * share;
      rate += s / g.length;
    }
    sum += rate;
  }
  return sum / visits.length;
}

/** Each draw minus (or divided by) the other's, in order. */
function combine(a: Float64Array, b: Float64Array, op: 'minus' | 'over'): Float64Array {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++)
    out[i] = op === 'minus' ? (a[i] as number) - (b[i] as number) : (a[i] as number) / (b[i] as number);
  return out;
}

/** Works out the sites one by one, in the order given, then the totals. */
export class Reconciler {
  private readonly n: number;
  private readonly sites: ReconciliationSite[] = [];
  private readonly totalInventory: Float64Array;
  private readonly totalMeasured: Float64Array;
  private compared = 0;
  private inventorySum = 0;
  private measuredSum = 0;
  private atZeroSum = 0;
  private atThresholdSum = 0;
  private allPeriodSum = 0;
  private anyOperating = false;

  constructor(
    private readonly settings: ReconciliationSettings,
    private readonly periodHours: number,
  ) {
    this.n = settings.iterations;
    this.totalInventory = new Float64Array(this.n);
    this.totalMeasured = new Float64Array(this.n);
  }

  add(s: SiteRows): void {
    const { n } = this;
    let inventory: Estimate | null = null;
    let inv: Float64Array | null = null;
    let invValue = 0;
    if (s.inventory.length > 0) {
      const d = new Draws(this.settings.seed, `inventory:${s.name}`);
      inv = new Float64Array(n);
      for (const r of s.inventory) {
        invValue += r.rate;
        for (let i = 0; i < n; i++) inv[i] = (inv[i] as number) + d.lognormal(r.rate, r.spread);
      }
    }
    const f = s.operatingHours === null ? 1 : Math.min(1, s.operatingHours / this.periodHours);
    let meas: Float64Array | null = null;
    let measValue = 0;
    let sensitivity: Sensitivity | null = null;
    let measurements = 0;
    let nonDetects = 0;
    if (s.visits.length > 0) {
      const visits = s.visits;
      const count = visits.length;
      const d = new Draws(this.settings.seed, `measurements:${s.name}`);
      meas = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let k = 0; k < count; k++) {
          const v = visits[d.below(count)] as VisitRows;
          let rate = 0;
          for (const g of v) {
            let gs = 0;
            for (const r of g) gs += r.detected ? d.lognormal(r.rate, r.spread) : r.rate * d.uniform();
            rate += gs / g.length;
          }
          sum += rate;
        }
        meas[i] = (sum / count) * f;
      }
      measValue = visitsValue(visits, NON_DETECT_SHARE) * f;
      sensitivity = {
        nonDetectsAtZero: visitsValue(visits, 0) * f,
        nonDetectsAtThreshold: visitsValue(visits, 1) * f,
        operatingAllPeriod: s.operatingHours === null ? null : visitsValue(visits, NON_DETECT_SHARE),
      };
      for (const v of visits) {
        for (const g of v) {
          for (const r of g) {
            measurements++;
            if (!r.detected) nonDetects++;
          }
        }
      }
    }
    let gap: Estimate | null = null;
    let ratio: Estimate | null = null;
    let agreement: Agreement | null = null;
    if (inv !== null && meas !== null && sensitivity !== null) {
      this.compared++;
      for (let i = 0; i < n; i++) {
        this.totalInventory[i] = (this.totalInventory[i] as number) + (inv[i] as number);
        this.totalMeasured[i] = (this.totalMeasured[i] as number) + (meas[i] as number);
      }
      this.inventorySum += invValue;
      this.measuredSum += measValue;
      this.atZeroSum += sensitivity.nonDetectsAtZero;
      this.atThresholdSum += sensitivity.nonDetectsAtThreshold;
      this.allPeriodSum += sensitivity.operatingAllPeriod ?? measValue;
      if (sensitivity.operatingAllPeriod !== null) this.anyOperating = true;
      gap = estimate(measValue - invValue, combine(meas, inv, 'minus'));
      if (invValue > 0) ratio = estimate(measValue / invValue, combine(meas, inv, 'over'));
      agreement = agreementOf(gap);
    }
    if (inv !== null) inventory = estimate(invValue, inv);
    const measured = meas === null ? null : estimate(measValue, meas);
    const status: SiteStatus =
      inventory !== null && measured !== null
        ? 'compared'
        : inventory !== null
          ? 'not-measured'
          : measured !== null
            ? 'not-in-inventory'
            : 'screening-only';
    this.sites.push({
      site: s.name,
      status,
      inventory,
      measured,
      gap,
      ratio,
      agreement,
      sources: s.inventory.length,
      visits: s.visits.length,
      measurements,
      nonDetects,
      operatingHours: s.operatingHours,
      operatingFraction: f,
      sensitivity,
      screening: s.screening,
    });
  }

  finish(): { sites: ReconciliationSite[]; totals: ReconciliationTotals | null } {
    if (this.compared === 0) return { sites: this.sites, totals: null };
    const gap = estimate(
      this.measuredSum - this.inventorySum,
      combine(this.totalMeasured, this.totalInventory, 'minus'),
    );
    const ratio =
      this.inventorySum > 0
        ? estimate(this.measuredSum / this.inventorySum, combine(this.totalMeasured, this.totalInventory, 'over'))
        : null;
    return {
      sites: this.sites,
      totals: {
        sites: this.compared,
        inventory: estimate(this.inventorySum, this.totalInventory),
        measured: estimate(this.measuredSum, this.totalMeasured),
        gap,
        ratio,
        agreement: agreementOf(gap),
        sensitivity: {
          nonDetectsAtZero: this.atZeroSum,
          nonDetectsAtThreshold: this.atThresholdSum,
          operatingAllPeriod: this.anyOperating ? this.allPeriodSum : null,
        },
      },
    };
  }
}
