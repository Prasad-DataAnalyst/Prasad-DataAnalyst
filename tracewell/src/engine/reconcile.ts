/**
 * Reads a methane reconciliation's rows (FR-MET-04 to FR-MET-07, FR-MET-13, SAD decision D-36):
 * each dataset with a methane role, locations aside, in project order, from its working stage
 * (edits applied, excluded rows left out), row by row; @tw/methane works out the rest. The native
 * engine (reconcile.rs) reads the same rows by the same rules, in the same order.
 *
 * - An inventory gives its sites their sources' rates in kg/h; an emission over the period, a
 *   mass, is divided by the period's hours.
 * - Measurements by a site-level technology give their sites visits: one dataset's rows of a site
 *   on one UTC day of the period. An empty or zero rate is a non-detect, below the technology's
 *   detection threshold (its high value).
 * - Measurements by any other technology are screening: their detections in the period are counted
 *   per site and compared with nothing (FR-MET-13).
 * - Operating data give their sites their operating hours in the period.
 */
import {
  Reconciler,
  nameOf,
  spreadOf,
  type InventoryRate,
  type MeasuredRate,
  type SiteRows,
  type Spread,
  type VisitRows,
} from '@tw/methane';
import {
  EngineError,
  MAX_DRAWS,
  MAX_RATE,
  MAX_RECONCILIATION_UNCERTAINTY,
  dayNumber,
  periodHours,
  textOf,
  tx,
  type CellValue,
  type ColumnId,
  type MethaneTechnology,
  type Msg,
  type Reconciliation,
  type ReconciliationDataset,
  type ReconciliationSettings,
  type RowNote,
  type SkipReason,
} from '@tw/model';
import { applyConversion, conversionMethod, getUnit } from '@tw/units';
import { roleColumnsProblem } from './decisions';
import type { DatasetState, ProjectState } from './state';
import { workingView } from './views';

/** The order the reasons and notes are listed in. */
const REASONS: readonly SkipReason[] = [
  'no-site',
  'no-time',
  'outside-period',
  'no-rate',
  'rate-out-of-range',
  'no-threshold',
  'no-hours',
  'hours-out-of-range',
];
const NOTES: readonly RowNote[] = ['default-uncertainty', 'invalid-uncertainty', 'no-uncertainty'];

const NO_SPREAD: Spread = { sigma: 0, half: 0 };

interface Visit {
  dataset: number;
  day: number;
  groups: MeasuredRate[][];
  /** A source's group, by its name. */
  bySource: Map<string, number>;
}

interface SiteAcc {
  inventory: InventoryRate[];
  /** By dataset and day. */
  visits: Map<string, Visit>;
  hours: number | null;
  screening: number;
}

/** What one dataset made of its rows. */
class Tally {
  counted = 0;
  private readonly skips = new Map<SkipReason, number>();
  private readonly marks = new Map<RowNote, number>();

  skip(reason: SkipReason): void {
    this.skips.set(reason, (this.skips.get(reason) ?? 0) + 1);
  }

  note(note: RowNote): void {
    this.marks.set(note, (this.marks.get(note) ?? 0) + 1);
  }

  skipped(): ReconciliationDataset['skipped'] {
    return REASONS.filter((r) => this.skips.has(r)).map((reason) => ({ reason, rows: this.skips.get(reason) ?? 0 }));
  }

  notes(): ReconciliationDataset['notes'] {
    return NOTES.filter((n) => this.marks.has(n)).map((note) => ({ note, rows: this.marks.get(note) ?? 0 }));
  }
}

function numberOf(v: CellValue): number | null {
  return typeof v === 'number' ? v : null;
}

/** The day a date or a date-time names, UTC, in days since 1970-01-01; null for anything else. */
function dayOf(v: CellValue): number | null {
  if (v === null || typeof v !== 'object') return null;
  if ('date' in v) return dayNumber(v.date);
  if ('datetime' in v) return dayNumber(v.datetime.slice(0, 10));
  return null;
}

/** A row's stated uncertainty: a number from 0 to 1000, 'invalid' for any other value, null for none. */
function statedUncertainty(v: CellValue): number | 'invalid' | null {
  if (v === null) return null;
  return typeof v === 'number' && v >= 0 && v <= MAX_RECONCILIATION_UNCERTAINTY ? v : 'invalid';
}

function unitOf(ds: DatasetState, column: ColumnId): string | null {
  return ds.spec.columns.find((c) => c.id === column)?.unit.value ?? null;
}

/** Converts a column's values to `to`; values of a column with no unit are taken as `to`. */
function converter(from: string | null, to: string): (x: number) => number {
  if (from === null) return (x) => x;
  const m = conversionMethod(from, to);
  return (x) => applyConversion(m, x);
}

interface Gathered {
  settings: ReconciliationSettings;
  hours: number;
  sites: Map<string, SiteAcc>;
  datasets: ReconciliationDataset[];
}

function gather(state: ProjectState, settings: ReconciliationSettings): Gathered {
  const from = dayNumber(settings.from) ?? 0;
  const to = dayNumber(settings.to) ?? 0;
  const hours = periodHours(settings);
  const sites = new Map<string, SiteAcc>();
  const siteOf = (name: string): SiteAcc => {
    let s = sites.get(name);
    if (s === undefined) {
      s = { inventory: [], visits: new Map(), hours: null, screening: 0 };
      sites.set(name, s);
    }
    return s;
  };
  const datasets: ReconciliationDataset[] = [];
  let index = -1;
  for (const ds of state.datasets.values()) {
    index++;
    const role = ds.methaneRole;
    if (role === null || role.kind === 'locations') continue;
    const view = workingView(ds);
    const entry = (use: ReconciliationDataset['use'], tally: Tally | null, problem: Msg | null) => {
      datasets.push({
        datasetId: ds.id,
        name: ds.dataset.schema.name,
        kind: role.kind,
        use,
        rows: view.rowCount,
        counted: tally?.counted ?? 0,
        skipped: tally?.skipped() ?? [],
        notes: tally?.notes() ?? [],
        problem: problem?.text ?? null,
        ...(problem === null ? {} : { problemText: textOf(problem) }),
      });
    };
    const unusable = (e: EngineError) =>
      entry(
        'unused',
        null,
        e.messageText === undefined
          ? { text: e.message, template: '{0}', values: [e.message] }
          : { text: e.message, template: e.messageText.template, values: e.messageText.values },
      );
    const columns = roleColumnsProblem(ds, role);
    if (columns !== null) {
      unusable(columns);
      continue;
    }
    let technology: MethaneTechnology | null = null;
    if (role.kind === 'measurements') {
      technology = state.technologies.find((t) => t.id === role.technology) ?? null;
      if (technology === null) {
        entry('unused', null, tx`There is no technology ${role.technology ?? ''} in the project's library.`);
        continue;
      }
    }
    if (role.kind === 'inventory' && role.rate === null) {
      entry('unused', null, tx`An inventory needs a rate column to be reconciled.`);
      continue;
    }
    if (role.kind === 'measurements' && (role.site === null || role.rate === null || role.time === null)) {
      entry('unused', null, tx`Measurements need a site, a rate and a time column to be reconciled.`);
      continue;
    }
    const value = (c: ColumnId | null, r: number): CellValue => (c === null ? null : view.value(r, c));
    const tally = new Tally();
    // In the period: true, or the reason the row's time puts it out.
    const inPeriod = (r: number): true | SkipReason => {
      if (role.time === null) return true;
      const day = dayOf(value(role.time, r));
      if (day === null) return value(role.time, r) === null ? 'no-time' : 'outside-period';
      return day < from || day > to ? 'outside-period' : true;
    };
    let convert: (x: number) => number;
    try {
      if (role.kind === 'operations') convert = converter(unitOf(ds, role.hours as ColumnId), 'h');
      else if (role.kind === 'inventory') {
        const unit = unitOf(ds, role.rate as ColumnId);
        const mass = unit !== null && getUnit(unit)?.quantity === 'mass';
        const toKg = converter(unit, mass ? 'kg' : 'kg/h');
        convert = mass ? (x) => toKg(x) / hours : toKg;
      } else convert = converter(unitOf(ds, role.rate as ColumnId), 'kg/h');
    } catch (e) {
      unusable(EngineError.from(e));
      continue;
    }

    if (role.kind === 'inventory') {
      for (const r of view.rows()) {
        const site = nameOf(value(role.site, r));
        if (site === null) {
          tally.skip('no-site');
          continue;
        }
        const v = numberOf(value(role.rate, r));
        if (v === null) {
          tally.skip('no-rate');
          continue;
        }
        const x = convert(v);
        if (!(x >= 0 && x <= MAX_RATE)) {
          tally.skip('rate-out-of-range');
          continue;
        }
        const u = statedUncertainty(value(role.uncertainty, r));
        if (u === null) tally.note('default-uncertainty');
        else if (u === 'invalid') tally.note('invalid-uncertainty');
        const spread = spreadOf(typeof u === 'number' ? u : settings.inventoryUncertainty);
        siteOf(site).inventory.push({ rate: x, spread });
        tally.counted++;
      }
      entry('inventory', tally, null);
      continue;
    }

    if (role.kind === 'operations') {
      for (const r of view.rows()) {
        const site = nameOf(value(role.site, r));
        if (site === null) {
          tally.skip('no-site');
          continue;
        }
        const when = inPeriod(r);
        if (when !== true) {
          tally.skip(when);
          continue;
        }
        const v = numberOf(value(role.hours, r));
        if (v === null) {
          tally.skip('no-hours');
          continue;
        }
        const x = convert(v);
        if (!(x >= 0 && x <= hours)) {
          tally.skip('hours-out-of-range');
          continue;
        }
        const s = siteOf(site);
        s.hours = (s.hours ?? 0) + x;
        tally.counted++;
      }
      entry('operations', tally, null);
      continue;
    }

    const tech = technology as MethaneTechnology;
    const threshold = tech.detectionThreshold?.high ?? null;
    for (const r of view.rows()) {
      const site = nameOf(value(role.site, r));
      if (site === null) {
        tally.skip('no-site');
        continue;
      }
      const when = inPeriod(r);
      if (when !== true) {
        tally.skip(when);
        continue;
      }
      const v = numberOf(value(role.rate, r));
      const x = v === null ? 0 : convert(v);
      if (x !== 0 && !(x > 0 && x <= MAX_RATE)) {
        tally.skip('rate-out-of-range');
        continue;
      }
      if (!tech.siteLevel) {
        if (x > 0) siteOf(site).screening++;
        tally.counted++;
        continue;
      }
      let row: MeasuredRate;
      if (x === 0) {
        if (threshold === null) {
          tally.skip('no-threshold');
          continue;
        }
        row = { detected: false, rate: threshold, spread: NO_SPREAD };
      } else {
        let u = statedUncertainty(value(role.uncertainty, r));
        if (u === 'invalid') tally.note('invalid-uncertainty');
        if (typeof u !== 'number') {
          if (tech.quantificationUncertainty === null && u === null) tally.note('no-uncertainty');
          u = tech.quantificationUncertainty ?? 0;
        }
        row = { detected: true, rate: x, spread: spreadOf(u) };
      }
      const s = siteOf(site);
      const day = dayOf(value(role.time, r)) as number;
      const key = `${index}:${day}`;
      let visit = s.visits.get(key);
      if (visit === undefined) {
        visit = { dataset: index, day, groups: [], bySource: new Map() };
        s.visits.set(key, visit);
      }
      const source = tech.scale === 'source' ? nameOf(value(role.source, r)) : null;
      if (tech.scale === 'site') {
        if (visit.groups.length === 0) visit.groups.push([]);
        (visit.groups[0] as MeasuredRate[]).push(row);
      } else if (source === null) {
        visit.groups.push([row]);
      } else {
        const at = visit.bySource.get(source);
        if (at === undefined) {
          visit.bySource.set(source, visit.groups.length);
          visit.groups.push([row]);
        } else (visit.groups[at] as MeasuredRate[]).push(row);
      }
      tally.counted++;
    }
    entry(tech.siteLevel ? 'measurements' : 'screening', tally, null);
  }
  return { settings, hours, sites, datasets };
}

/** The sites worth reporting, in UTF-16 code unit order of their names, with their rows. */
function siteRows(g: Gathered): SiteRows[] {
  const names = [...g.sites.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: SiteRows[] = [];
  for (const name of names) {
    const s = g.sites.get(name) as SiteAcc;
    if (s.inventory.length === 0 && s.visits.size === 0 && s.screening === 0) continue;
    const visits: VisitRows[] = [...s.visits.values()]
      .sort((a, b) => a.dataset - b.dataset || a.day - b.day)
      .map((v) => v.groups);
    out.push({ name, inventory: s.inventory, visits, operatingHours: s.hours, screening: s.screening });
  }
  return out;
}

/**
 * The project's reconciliation, as its settings say. `onSite` is called before each site, with how
 * many are done and how many there are; it may throw to stop the work (a cancelled job).
 */
export async function reconcile(
  state: ProjectState,
  onSite: (done: number, total: number) => Promise<void>,
): Promise<Reconciliation> {
  const settings = state.reconciliation;
  if (settings === null) throw noSettingsError();
  const g = gather(state, settings);
  const sites = siteRows(g);
  let rows = 0;
  for (const s of sites) {
    rows += s.inventory.length;
    for (const v of s.visits) for (const group of v) rows += group.length;
  }
  const draws = rows * settings.iterations;
  if (draws > MAX_DRAWS) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The reconciliation would draw ${draws} rates, ${rows} rows ${settings.iterations} times, and it draws at most ${MAX_DRAWS}.`,
      tx`Set fewer draws in the reconciliation settings, or a shorter period.`,
    );
  }
  const reconciler = new Reconciler(settings, g.hours);
  for (let i = 0; i < sites.length; i++) {
    await onSite(i, sites.length);
    reconciler.add(sites[i] as SiteRows);
  }
  await onSite(sites.length, sites.length);
  const { sites: results, totals } = reconciler.finish();
  return { settings, periodHours: g.hours, draws, sites: results, totals, datasets: g.datasets };
}

export function noSettingsError(): EngineError {
  return new EngineError(
    'INVALID_INPUT',
    tx`The project has no reconciliation settings.`,
    tx`Set the period and the draws in Methane › Reconciliation settings, then reconcile.`,
  );
}
