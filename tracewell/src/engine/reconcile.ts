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
 * - Operating data give their sites their operating hours in the period: hours from rows that state
 *   them, and the time any of a site's equipment ran from the readings of run signals (decision
 *   D-50), all of them read before the rest, as one piece of equipment may be in several datasets.
 * - With attribution settings, a measurement that names no site is attributed by its point and the
 *   wind, as an attribution does it (attribution.ts, FR-MET-03, decision D-38): one attributed to a
 *   site is read as if it named that site and, when the attribution goes as deep, that source; one
 *   ambiguous, unattributed or with no position is left out, and says which.
 *
 * Asked for one site's rows (getReconciliationSite, FR-MET-08), the same reading also keeps what
 * each dataset gave that site and the rows of it left out, so the two always agree.
 */
import {
  NON_DETECT_SHARE,
  Reconciler,
  RunReadings,
  attributeAt,
  nameOf,
  runStateOf,
  spreadOf,
  windDirection,
  type InventoryRate,
  type MeasuredRate,
  type RunState,
  type SiteRows,
  type Spread,
  type VisitRows,
} from '@tw/methane';
import {
  EngineError,
  MAX_DRAWS,
  MAX_RATE,
  MAX_RECONCILIATION_UNCERTAINTY,
  MAX_SITE_ITEMS,
  MAX_SITE_ROW_IDS,
  dayNumber,
  dayText,
  periodHours,
  textOf,
  tx,
  type CellValue,
  type ColumnId,
  type DatasetId,
  type Investigation,
  type MethaneCountedAs,
  type MethaneExportVisit,
  type MethaneRole,
  type MethaneRowOutcome,
  type MethaneRunSignal,
  type MethaneTechnology,
  type Msg,
  type Reconciliation,
  type ReconciliationDataset,
  type ReconciliationSettings,
  type ReconciliationSiteRows,
  type RowId,
  type RowNote,
  type RunSignal,
  type SiteDetection,
  type SiteEquipment,
  type SiteOperations,
  type SiteRunSignals,
  type SiteSkipped,
  type SiteSource,
  type SiteVisit,
  type SkipReason,
  type UnattributedReason,
} from '@tw/model';
import { timeMs } from '@tw/steps';
import type { View } from '@tw/table';
import { applyConversion, conversionMethod, getUnit } from '@tw/units';
import { RowPoints, attributorOf, type Attributor } from './attribution';
import { coverageOf } from './coverage';
import { roleColumnsProblem } from './decisions';
import type { DatasetState, ProjectState } from './state';
import { workingView } from './views';

/** The order the reasons and notes are listed in. */
const REASONS: readonly SkipReason[] = [
  'no-site',
  'ambiguous',
  'unattributed',
  'not-placed',
  'no-time',
  'outside-period',
  'no-rate',
  'rate-out-of-range',
  'no-threshold',
  'no-hours',
  'hours-out-of-range',
  'no-equipment',
  'same-time',
];
const NOTES: readonly RowNote[] = ['attributed', 'default-uncertainty', 'invalid-uncertainty', 'no-uncertainty'];

const NO_SPREAD: Spread = { sigma: 0, half: 0 };
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

interface Visit {
  dataset: number;
  day: number;
  groups: MeasuredRate[][];
  /** A source's group, by its name. */
  bySource: Map<string, number>;
  /** The site's whose rows are asked for: each group's source, first rows and rows attributed. */
  detail: {
    datasetId: DatasetId;
    technology: string;
    sources: (string | null)[];
    rowIds: RowId[][];
    attributed: number[];
  } | null;
}

interface SiteAcc {
  inventory: InventoryRate[];
  /** By dataset and day. */
  visits: Map<string, Visit>;
  hours: number | null;
  /** What its run signals say together, in hours; null when it has none that counts. */
  signals: { running: number; unknown: number } | null;
  screening: number;
}

/** What one dataset made of its rows. */
class Tally {
  counted = 0;
  private readonly skips = new Map<SkipReason, number>();
  private readonly marks = new Map<RowNote, number>();
  /** The notes of the row being read, kept when the rows are logged. */
  private row: RowNote[] = [];

  constructor(private readonly logged: boolean) {}

  skip(reason: SkipReason): void {
    this.skips.set(reason, (this.skips.get(reason) ?? 0) + 1);
  }

  note(note: RowNote): void {
    this.marks.set(note, (this.marks.get(note) ?? 0) + 1);
    if (this.logged) this.row.push(note);
  }

  /** The notes of the row just counted, in the order of NOTES; the next row starts with none. */
  rowNotes(): RowNote[] {
    const notes = NOTES.filter((n) => this.row.includes(n));
    this.row = [];
    return notes;
  }

  skipped(): ReconciliationDataset['skipped'] {
    return REASONS.filter((r) => this.skips.has(r)).map((reason) => ({ reason, rows: this.skips.get(reason) ?? 0 }));
  }

  notes(): ReconciliationDataset['notes'] {
    return NOTES.filter((n) => this.marks.has(n)).map((note) => ({ note, rows: this.marks.get(note) ?? 0 }));
  }
}

/**
 * What the reconciliation made of each row it read, by dataset, in the order it read them, for
 * the verifier package (decision D-40). A dataset it could not use has none.
 */
export class RowLog {
  readonly datasets = new Map<DatasetId, MethaneRowOutcome[]>();
  private rows: MethaneRowOutcome[] = [];

  /** Starts a dataset's rows. */
  start(id: DatasetId): void {
    this.rows = [];
    this.datasets.set(id, this.rows);
  }

  left(row: RowId, reason: SkipReason, site: string | null): void {
    this.rows.push({ row, outcome: 'left-out', reason, site });
  }

  counted(row: RowId, c: Omit<Extract<MethaneRowOutcome, { outcome: 'counted' }>, 'row' | 'outcome'>): void {
    this.rows.push({ row, outcome: 'counted', ...c });
  }
}

/** Adds a row to a list of the first rows, at most MAX_SITE_ROW_IDS. */
function firstRows(rowIds: RowId[], r: RowId): void {
  if (rowIds.length < MAX_SITE_ROW_IDS) rowIds.push(r);
}

/**
 * The rows of the site whose rows are asked for, as they are read: the inventory rows and the
 * detections counted, each dataset's operating hours, and its rows left out by reason.
 */
class SiteDetail {
  readonly sources: SiteSource[] = [];
  sourceCount = 0;
  readonly detections: SiteDetection[] = [];
  detectionCount = 0;
  readonly operations: SiteOperations[] = [];
  /** What each dataset's run signal says of each piece of equipment, its times in milliseconds. */
  readonly equipment: SiteEquipment[] = [];
  equipmentCount = 0;
  readonly skipped: SiteSkipped[] = [];
  /** The dataset being read: its rows left out by reason, its operating hours, and its run signal's equipment. */
  private skips = new Map<SkipReason, SiteSkipped>();
  private hours: SiteOperations | null = null;
  private named = new Map<string | null, SiteEquipment>();

  constructor(readonly site: string) {}

  source(s: SiteSource): void {
    if (this.sourceCount++ < MAX_SITE_ITEMS) this.sources.push(s);
  }

  detection(d: SiteDetection): void {
    if (this.detectionCount++ < MAX_SITE_ITEMS) this.detections.push(d);
  }

  operating(datasetId: DatasetId, r: RowId, hours: number): void {
    this.hours ??= { datasetId, hours: 0, rows: 0, rowIds: [] };
    this.hours.hours += hours;
    this.hours.rows++;
    firstRows(this.hours.rowIds, r);
  }

  /** A run signal's reading of the site's equipment `name`, and the milliseconds of the period it holds for. */
  reading(datasetId: DatasetId, name: string | null, r: RowId, state: RunState, held: number): void {
    let e = this.named.get(name);
    if (e === undefined) {
      e = { datasetId, name, running: 0, stopped: 0, rows: 0, rowIds: [], longest: held, longestRow: r };
      this.named.set(name, e);
      if (this.equipmentCount++ < MAX_SITE_ITEMS) this.equipment.push(e);
    }
    if (state === 'running') e.running += held;
    else if (state === 'stopped') e.stopped += held;
    if (held > e.longest) {
      e.longest = held;
      e.longestRow = r;
    }
    e.rows++;
    firstRows(e.rowIds, r);
  }

  skip(datasetId: DatasetId, reason: Exclude<SkipReason, UnattributedReason>, r: RowId): void {
    let s = this.skips.get(reason);
    if (s === undefined) {
      s = { datasetId, reason, rows: 0, rowIds: [] };
      this.skips.set(reason, s);
    }
    s.rows++;
    firstRows(s.rowIds, r);
  }

  /** Ends a dataset: its rows left out, in the order of the reasons, and its operating hours. */
  done(): void {
    for (const r of REASONS) {
      const s = this.skips.get(r);
      if (s !== undefined) this.skipped.push(s);
    }
    this.skips = new Map();
    if (this.hours !== null) this.operations.push(this.hours);
    this.hours = null;
    this.named = new Map();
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

/** The unit of a column of a dataset's working stage, read from the file or made by a step. */
function unitOf(view: View, column: ColumnId): string | null {
  return view.findColumn(column)?.unit.value ?? null;
}

/** Converts a column's values to `to`; values of a column with no unit are taken as `to`. */
function converter(from: string | null, to: string): (x: number) => number {
  if (from === null) return (x) => x;
  const m = conversionMethod(from, to);
  return (x) => applyConversion(m, x);
}

/** Operating data that give a run signal, whose role has its site, its time and its signal's columns. */
type SignalRole = MethaneRole & { site: ColumnId; time: ColumnId; signal: RunSignal };

const hasSignal = (role: MethaneRole): role is SignalRole => role.signal !== undefined;

/** What a run signal's row gives: a reading of a site's equipment, or why it gives none. */
type SignalRow =
  | { site: null }
  | { site: string; reason: 'no-time' | 'no-equipment' }
  | { site: string; reason: null; equipment: string | null; at: number; value: CellValue };

function signalRow(view: View, role: SignalRole, r: RowId): SignalRow {
  const site = nameOf(view.value(r, role.site));
  if (site === null) return { site };
  const at = timeMs(view.value(r, role.time));
  if (at === null) return { site, reason: 'no-time' };
  const { column, equipment } = role.signal;
  const name = equipment === null ? null : nameOf(view.value(r, equipment));
  if (equipment !== null && name === null) return { site, reason: 'no-equipment' };
  return { site, reason: null, equipment: name, at, value: view.value(r, column) };
}

/**
 * Every reading of the project's run signals in the period, weighed (SAD decision D-50): in the
 * order of the datasets and their rows, those whose role no longer fits them left out.
 */
function readSignals(state: ProjectState, from: number, to: number): RunReadings {
  const readings = new RunReadings(from * MS_PER_DAY, (to + 1) * MS_PER_DAY);
  let index = -1;
  for (const ds of state.datasets.values()) {
    index++;
    const role = ds.methaneRole;
    if (role === null || !hasSignal(role) || roleColumnsProblem(ds, role) !== null) continue;
    const view = workingView(ds);
    const dates = view.findColumn(role.time)?.type.value === 'date';
    const stateOf = runStateOf(role.signal.condition);
    for (const r of view.rows()) {
      const row = signalRow(view, role, r);
      if (row.site === null || row.reason !== null) continue;
      readings.add(index, row.site, row.equipment, row.at, dates, stateOf(row.value));
    }
  }
  readings.weigh();
  return readings;
}

/** A dataset's run signal with its columns by name, for the methane outputs; null when it gives none. */
export function runSignalOf(ds: DatasetState): MethaneRunSignal | null {
  const role = ds.methaneRole;
  if (role === null || !hasSignal(role)) return null;
  const { signal, time } = role;
  const view = workingView(ds);
  const name = (c: ColumnId) => view.findColumn(c)?.name ?? c;
  return {
    column: name(signal.column),
    time: name(time),
    equipment: signal.equipment === null ? null : name(signal.equipment),
    condition: structuredClone(signal.condition),
  };
}

const COUNTED_STATE: Readonly<Record<RunState, MethaneCountedAs>> = {
  running: 'running',
  stopped: 'stopped',
  unknown: 'state-unknown',
};

interface Gathered {
  settings: ReconciliationSettings;
  hours: number;
  sites: Map<string, SiteAcc>;
  datasets: ReconciliationDataset[];
  attribution: Reconciliation['attribution'];
}

/**
 * Reads the rows; with `detail`, also keeps that site's rows in it, and with `log`, what it made
 * of every row.
 */
function gather(
  state: ProjectState,
  settings: ReconciliationSettings,
  detail: SiteDetail | null = null,
  log: RowLog | null = null,
): Gathered {
  const from = dayNumber(settings.from) ?? 0;
  const to = dayNumber(settings.to) ?? 0;
  const hours = periodHours(settings);
  // The places measurements that name no site are attributed to, read before any dataset.
  const attributor: Attributor | null = state.attribution === null ? null : attributorOf(state, state.attribution);
  const sites = new Map<string, SiteAcc>();
  const siteOf = (name: string): SiteAcc => {
    let s = sites.get(name);
    if (s === undefined) {
      s = { inventory: [], visits: new Map(), hours: null, signals: null, screening: 0 };
      sites.set(name, s);
    }
    return s;
  };
  // The run signals' readings, and how many of them the datasets read so far have given.
  const signals = readSignals(state, from, to);
  let readings = 0;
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
    if (role.kind === 'measurements' && (role.rate === null || role.time === null)) {
      entry('unused', null, tx`Measurements need a rate and a time column to be reconciled.`);
      continue;
    }
    if (role.kind === 'measurements' && role.site === null && attributor === null) {
      entry('unused', null, tx`Measurements with no site column need attribution settings to be reconciled.`);
      continue;
    }
    const value = (c: ColumnId | null, r: number): CellValue => (c === null ? null : view.value(r, c));
    const tally = new Tally(log !== null);
    // In the period: true, or the reason the row's time puts it out.
    const inPeriod = (r: number): true | 'no-time' | 'outside-period' => {
      if (role.time === null) return true;
      const day = dayOf(value(role.time, r));
      if (day === null) return value(role.time, r) === null ? 'no-time' : 'outside-period';
      return day < from || day > to ? 'outside-period' : true;
    };
    let convert: (x: number) => number;
    try {
      if (hasSignal(role)) convert = (x) => x;
      else if (role.kind === 'operations') convert = converter(unitOf(view, role.hours as ColumnId), 'h');
      else if (role.kind === 'inventory') {
        const unit = unitOf(view, role.rate as ColumnId);
        const mass = unit !== null && getUnit(unit)?.quantity === 'mass';
        const toKg = converter(unit, mass ? 'kg' : 'kg/h');
        convert = mass ? (x) => toKg(x) / hours : toKg;
      } else convert = converter(unitOf(view, role.rate as ColumnId), 'kg/h');
    } catch (e) {
      unusable(EngineError.from(e));
      continue;
    }
    log?.start(ds.id);

    // A row of a site left out: the site's rows asked for keep it too.
    const skip = (site: string, reason: Exclude<SkipReason, UnattributedReason>, r: RowId) => {
      tally.skip(reason);
      log?.left(r, reason, site);
      if (site === detail?.site) detail.skip(ds.id, reason, r);
    };
    // A row with no site, or none to attribute it to.
    const unplaced = (reason: SkipReason, r: RowId) => {
      tally.skip(reason);
      log?.left(r, reason, null);
    };

    if (role.kind === 'inventory') {
      for (const r of view.rows()) {
        const site = nameOf(value(role.site, r));
        if (site === null) {
          unplaced('no-site', r);
          continue;
        }
        const v = numberOf(value(role.rate, r));
        if (v === null) {
          skip(site, 'no-rate', r);
          continue;
        }
        const x = convert(v);
        if (!(x >= 0 && x <= MAX_RATE)) {
          skip(site, 'rate-out-of-range', r);
          continue;
        }
        const u = statedUncertainty(value(role.uncertainty, r));
        if (u === null) tally.note('default-uncertainty');
        else if (u === 'invalid') tally.note('invalid-uncertainty');
        const uncertainty = typeof u === 'number' ? u : settings.inventoryUncertainty;
        const source = nameOf(value(role.source, r));
        siteOf(site).inventory.push({ rate: x, spread: spreadOf(uncertainty) });
        if (site === detail?.site) {
          const note = u === null ? 'default-uncertainty' : u === 'invalid' ? 'invalid-uncertainty' : null;
          detail.source({ datasetId: ds.id, rowId: r, source, rate: x, uncertainty, note });
        }
        tally.counted++;
        log?.counted(r, {
          as: 'inventory',
          site,
          day: null,
          source,
          value: x,
          uncertainty,
          notes: tally.rowNotes(),
        });
      }
      detail?.done();
      entry('inventory', tally, null);
      continue;
    }

    if (hasSignal(role)) {
      const stateOf = runStateOf(role.signal.condition);
      for (const r of view.rows()) {
        const row = signalRow(view, role, r);
        if (row.site === null) {
          unplaced('no-site', r);
          continue;
        }
        const site = row.site;
        if (row.reason !== null) {
          skip(site, row.reason, r);
          continue;
        }
        const use = signals.use(readings++);
        if ('reason' in use) {
          skip(site, use.reason, r);
          continue;
        }
        const says = stateOf(row.value);
        if (site === detail?.site) detail.reading(ds.id, row.equipment, r, says, use.held);
        tally.counted++;
        log?.counted(r, {
          as: COUNTED_STATE[says],
          site,
          day: dayText(Math.floor(row.at / MS_PER_DAY)),
          source: null,
          value: use.held / MS_PER_HOUR,
          uncertainty: null,
          notes: tally.rowNotes(),
        });
      }
      detail?.done();
      entry('operations', tally, null);
      continue;
    }

    if (role.kind === 'operations') {
      for (const r of view.rows()) {
        const site = nameOf(value(role.site, r));
        if (site === null) {
          unplaced('no-site', r);
          continue;
        }
        const when = inPeriod(r);
        if (when !== true) {
          skip(site, when, r);
          continue;
        }
        const v = numberOf(value(role.hours, r));
        if (v === null) {
          skip(site, 'no-hours', r);
          continue;
        }
        const x = convert(v);
        if (!(x >= 0 && x <= hours)) {
          skip(site, 'hours-out-of-range', r);
          continue;
        }
        const s = siteOf(site);
        s.hours = (s.hours ?? 0) + x;
        if (site === detail?.site) detail.operating(ds.id, r, x);
        tally.counted++;
        log?.counted(r, {
          as: 'operations',
          site,
          day: role.time === null ? null : dayText(dayOf(value(role.time, r)) as number),
          source: null,
          value: x,
          uncertainty: null,
          notes: tally.rowNotes(),
        });
      }
      detail?.done();
      entry('operations', tally, null);
      continue;
    }

    const tech = technology as MethaneTechnology;
    const threshold = tech.detectionThreshold?.high ?? null;
    const points = attributor === null ? null : new RowPoints(view);
    for (const r of view.rows()) {
      let site = nameOf(value(role.site, r));
      // Whether the row named no site and is attributed to one, and the source it is attributed to.
      let attributed = false;
      let attributedSource: string | null = null;
      if (site === null) {
        if (attributor === null || points === null) {
          unplaced('no-site', r);
          continue;
        }
        const point = points.at(r);
        if (point === null) {
          unplaced('not-placed', r);
          continue;
        }
        const a = attributeAt(point, windDirection(value(role.wind, r)), attributor.settings, attributor.index);
        if (a.status !== 'attributed') {
          unplaced(a.status, r);
          continue;
        }
        site = a.site as string;
        attributed = true;
        attributedSource = a.source;
      }
      const when = inPeriod(r);
      if (when !== true) {
        skip(site, when, r);
        continue;
      }
      const v = numberOf(value(role.rate, r));
      const x = v === null ? 0 : convert(v);
      if (x !== 0 && !(x > 0 && x <= MAX_RATE)) {
        skip(site, 'rate-out-of-range', r);
        continue;
      }
      if (!tech.siteLevel) {
        if (x > 0) {
          siteOf(site).screening++;
          if (site === detail?.site) {
            const day = dayText(dayOf(value(role.time, r)) as number);
            detail.detection({ datasetId: ds.id, technology: tech.id, rowId: r, day, rate: x, attributed });
          }
        }
        if (attributed) tally.note('attributed');
        tally.counted++;
        log?.counted(r, {
          as: x > 0 ? 'screening-detection' : 'screening-non-detect',
          site,
          day: dayText(dayOf(value(role.time, r)) as number),
          source: null,
          value: x,
          uncertainty: null,
          notes: tally.rowNotes(),
        });
        continue;
      }
      let row: MeasuredRate;
      // The uncertainty drawn for a detection; a non-detect has none.
      let uncertainty: number | null = null;
      if (x === 0) {
        if (threshold === null) {
          skip(site, 'no-threshold', r);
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
        uncertainty = u;
        row = { detected: true, rate: x, spread: spreadOf(u) };
      }
      const s = siteOf(site);
      const day = dayOf(value(role.time, r)) as number;
      const key = `${index}:${day}`;
      let visit = s.visits.get(key);
      if (visit === undefined) {
        const keep = site === detail?.site;
        visit = {
          dataset: index,
          day,
          groups: [],
          bySource: new Map(),
          detail: keep ? { datasetId: ds.id, technology: tech.id, sources: [], rowIds: [], attributed: [] } : null,
        };
        s.visits.set(key, visit);
      }
      const source = tech.scale !== 'source' ? null : attributed ? attributedSource : nameOf(value(role.source, r));
      // The group the row joins: a new one at the end, or one the visit has.
      let at: number;
      if (tech.scale === 'site') {
        if (visit.groups.length === 0) visit.groups.push([]);
        at = 0;
      } else if (source === null) {
        at = visit.groups.length;
        visit.groups.push([]);
      } else {
        const known = visit.bySource.get(source);
        if (known === undefined) {
          at = visit.groups.length;
          visit.bySource.set(source, at);
          visit.groups.push([]);
        } else at = known;
      }
      (visit.groups[at] as MeasuredRate[]).push(row);
      if (visit.detail !== null) {
        if (at === visit.detail.sources.length) {
          visit.detail.sources.push(source);
          visit.detail.rowIds.push([]);
          visit.detail.attributed.push(0);
        }
        firstRows(visit.detail.rowIds[at] as RowId[], r);
        if (attributed) visit.detail.attributed[at] = (visit.detail.attributed[at] ?? 0) + 1;
      }
      if (attributed) tally.note('attributed');
      tally.counted++;
      log?.counted(r, {
        as: row.detected ? 'detection' : 'non-detect',
        site,
        day: dayText(day),
        source,
        value: row.rate,
        uncertainty,
        notes: tally.rowNotes(),
      });
    }
    detail?.done();
    entry(tech.siteLevel ? 'measurements' : 'screening', tally, null);
  }
  // The time any of a site's equipment ran adds to the hours its rows give. A site whose run signals
  // never say has none from them, as one whose every row of hours is empty has none.
  for (const [name, time] of signals.sites) {
    const s = siteOf(name);
    const running = time.running / MS_PER_HOUR;
    s.signals = { running, unknown: (hours * MS_PER_HOUR - time.running - time.stopped) / MS_PER_HOUR };
    if (time.running + time.stopped > 0) s.hours = (s.hours ?? 0) + running;
  }
  const attribution = attributor === null ? null : { settings: { ...attributor.settings }, places: attributor.places };
  return { settings, hours, sites, datasets, attribution };
}

/**
 * The sites rows name, in the order of their UTF-16 code units, each with the adjustment its
 * investigation makes, if any; a site that rows name only as operating data, or only by screening
 * non-detects, is left out, as is an investigation of a site no row names.
 */
function siteRows(g: Gathered, investigations: readonly Investigation[]): SiteRows[] {
  const names = [...g.sites.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const bySite = new Map(investigations.map((i) => [i.site, i]));
  const out: SiteRows[] = [];
  for (const name of names) {
    const s = g.sites.get(name) as SiteAcc;
    if (s.inventory.length === 0 && s.visits.size === 0 && s.screening === 0) continue;
    const visits: VisitRows[] = [...s.visits.values()]
      .sort((a, b) => a.dataset - b.dataset || a.day - b.day)
      .map((v) => v.groups);
    const found = bySite.get(name);
    const adjustment =
      found === undefined || found.adjustment === 0 ? null : { rate: found.adjustment, uncertainty: found.uncertainty };
    out.push({
      name,
      inventory: s.inventory,
      visits,
      operatingHours: s.hours,
      unknownHours: s.signals?.unknown ?? null,
      screening: s.screening,
      adjustment,
    });
  }
  return out;
}

/** A visit's rate and its groups', as the reconciliation works them out (visitsValue). */
function siteVisit(v: Visit): SiteVisit {
  const d = v.detail as NonNullable<Visit['detail']>;
  let rate = 0;
  let rows = 0;
  let nonDetects = 0;
  const groups = v.groups.map((g, i) => {
    let sum = 0;
    let missed = 0;
    for (const m of g) {
      sum += m.detected ? m.rate : m.rate * NON_DETECT_SHARE;
      if (!m.detected) missed++;
    }
    const groupRate = sum / g.length;
    rate += groupRate;
    rows += g.length;
    nonDetects += missed;
    return {
      source: d.sources[i] ?? null,
      rate: groupRate,
      rows: g.length,
      nonDetects: missed,
      attributed: d.attributed[i] ?? 0,
      rowIds: d.rowIds[i] ?? [],
    };
  });
  return { datasetId: d.datasetId, technology: d.technology, day: dayText(v.day), rate, rows, nonDetects, groups };
}

/** What the site's run signals say, together and of each piece of equipment; null when it has none that counts. */
function siteSignals(g: Gathered, detail: SiteDetail): SiteRunSignals | null {
  const together = g.sites.get(detail.site)?.signals ?? null;
  if (together === null) return null;
  const equipment = detail.equipment.map((e) => ({
    ...e,
    running: e.running / MS_PER_HOUR,
    stopped: e.stopped / MS_PER_HOUR,
    longest: e.longest / MS_PER_HOUR,
  }));
  return { ...together, equipment, equipmentCount: detail.equipmentCount };
}

/** The rows `detail` kept, with the site's visits, in the reconciliation's order. */
function siteRowsOf(g: Gathered, detail: SiteDetail): ReconciliationSiteRows {
  const visits = [...(g.sites.get(detail.site)?.visits.values() ?? [])].sort(
    (a, b) => a.dataset - b.dataset || a.day - b.day,
  );
  return {
    site: detail.site,
    sources: detail.sources,
    sourceCount: detail.sourceCount,
    visits: visits.slice(0, MAX_SITE_ITEMS).map(siteVisit),
    visitCount: visits.length,
    detections: detail.detections,
    detectionCount: detail.detectionCount,
    operations: detail.operations,
    signals: siteSignals(g, detail),
    skipped: detail.skipped,
  };
}

/**
 * The rows behind one site of the project's reconciliation (getReconciliationSite, FR-MET-08),
 * read by the reconciliation's rules from the rows as they are now. A site no row names has none.
 */
export function reconciliationSite(state: ProjectState, site: string): ReconciliationSiteRows {
  const settings = state.reconciliation;
  if (settings === null) throw noSettingsError();
  const detail = new SiteDetail(site);
  return siteRowsOf(gather(state, settings, detail), detail);
}

/** The lowest detection threshold among a site's site-level non-detects, in kg/h, or null when it has none. */
function lowestThreshold(s: SiteRows): number | null {
  let lowest: number | null = null;
  for (const v of s.visits) {
    for (const group of v) {
      for (const m of group) if (!m.detected && (lowest === null || m.rate < lowest)) lowest = m.rate;
    }
  }
  return lowest;
}

/**
 * The project's reconciliation, as its settings say. `onSite` is called before each site, with how
 * many are done and how many there are; it may throw to stop the work (a cancelled job).
 */
export async function reconcile(
  state: ProjectState,
  onSite: (done: number, total: number) => Promise<void>,
): Promise<Reconciliation> {
  return (await reconciled(state, onSite)).result;
}

/**
 * The project's reconciliation and every visit it counted, for the methane outputs (decision
 * D-40): the visits in the order of its sites, then of the datasets and the days. With `log`, what
 * it made of every row it read is kept there too.
 */
export async function reconcileForExport(
  state: ProjectState,
  onSite: (done: number, total: number) => Promise<void>,
  log: RowLog | null = null,
): Promise<{ reconciliation: Reconciliation; visits: MethaneExportVisit[] }> {
  const { result, g } = await reconciled(state, onSite, log);
  return { reconciliation: result, visits: countedVisits(state, g, result.sites) };
}

/** Each visit's rate as the site's measured rate takes it (visitsValue), with its rows. */
function countedVisits(
  state: ProjectState,
  g: Gathered,
  sites: readonly Reconciliation['sites'][number][],
): MethaneExportVisit[] {
  const datasets = [...state.datasets.values()];
  const out: MethaneExportVisit[] = [];
  for (const site of sites) {
    const visits = [...(g.sites.get(site.site)?.visits.values() ?? [])].sort(
      (a, b) => a.dataset - b.dataset || a.day - b.day,
    );
    for (const v of visits) {
      const ds = datasets[v.dataset] as DatasetState;
      let rate = 0;
      let rows = 0;
      let nonDetects = 0;
      for (const group of v.groups) {
        let sum = 0;
        for (const m of group) {
          sum += m.detected ? m.rate : m.rate * NON_DETECT_SHARE;
          if (!m.detected) nonDetects++;
        }
        rate += sum / group.length;
        rows += group.length;
      }
      out.push({
        site: site.site,
        datasetId: ds.id,
        technology: ds.methaneRole?.technology ?? '',
        day: dayText(v.day),
        rate,
        rows,
        nonDetects,
      });
    }
  }
  return out;
}

async function reconciled(
  state: ProjectState,
  onSite: (done: number, total: number) => Promise<void>,
  log: RowLog | null = null,
): Promise<{ result: Reconciliation; g: Gathered }> {
  const settings = state.reconciliation;
  if (settings === null) throw noSettingsError();
  const g = gather(state, settings, null, log);
  const sites = siteRows(g, state.investigations);
  // An adjustment is drawn as a row is, so it counts as one.
  let rows = 0;
  for (const s of sites) {
    rows += s.inventory.length;
    for (const v of s.visits) for (const group of v) rows += group.length;
    if (s.adjustment !== null) rows++;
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
  const { sites: results, totals, adjustedTotals } = reconciler.finish();
  const result: Reconciliation = {
    settings,
    periodHours: g.hours,
    draws,
    sites: results,
    totals,
    adjustedTotals,
    datasets: g.datasets,
    attribution: g.attribution,
    coverage: coverageOf(
      state,
      results.map((result, i) => ({ result, lowestThreshold: lowestThreshold(sites[i] as SiteRows) })),
    ),
  };
  return { result, g };
}

export function noSettingsError(): EngineError {
  return new EngineError(
    'INVALID_INPUT',
    tx`The project has no reconciliation settings.`,
    tx`Set the period and the draws in Methane › Reconciliation settings, then reconcile.`,
  );
}
