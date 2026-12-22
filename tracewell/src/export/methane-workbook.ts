/**
 * The OGMP 2.0 reconciliation workbook (FR-MET-12, SAD decision D-40): the values a Level 5 report
 * draws on, at full precision and with numbers stored as numbers. It gives the totals, each site
 * with its 95% ranges and its investigation, each visit the reconciliation counted, the
 * investigations, the coverage rules' findings, the datasets and the rows they left out, the
 * technologies and the decisions behind it, with every checksum the report names. It is not the
 * template OGMP 2.0 members report in: its sheets hold what that template asks of a
 * reconciliation, ready to copy. The native engine writes the same sheets
 * (crates/tracewell-engine/src/methane_workbook.rs).
 */
import type { XlsxColumnKind, XlsxWriteBook, XlsxWriteValue } from '@tw/formats-xlsx';
import type { Estimate } from '@tw/model';
import {
  AGREEMENT_WORD,
  CAUSE_TEXT,
  NOTE_TEXT,
  SKIP_TEXT,
  STATUS_TEXT,
  TRIGGER_TEXT,
  methaneDecisions,
  runConditionText,
  type MethaneExportInput,
  type MethaneFacts,
} from './methane-report';

/** The workbook's file in the package. */
export const METHANE_WORKBOOK_FILE = 'ogmp-reconciliation.xlsx';

/** A sheet of the workbook with its rows held, so that the read-back can compare every cell. */
export interface WorkbookSheet {
  name: string;
  columns: { header: string; kind: XlsxColumnKind }[];
  rows: XlsxWriteValue[][];
}

type Row = XlsxWriteValue[];

const text = (header: string) => ({ header, kind: 'string' as const });
const number = (header: string) => ({ header, kind: 'number' as const });
const count = (header: string) => ({ header, kind: 'integer' as const });

/** A value, its low and its high, or three empty cells. */
function range(e: Estimate | null): Row {
  return e === null ? [null, null, null] : [e.value, e.low, e.high];
}

/** Every empty text becomes an empty cell, which is how a workbook holds no text. */
function sheet(name: string, columns: WorkbookSheet['columns'], rows: Row[]): WorkbookSheet {
  return { name, columns, rows: rows.map((row) => row.map((v) => (v === '' ? null : v))) };
}

function summary(input: MethaneExportInput, facts: MethaneFacts): WorkbookSheet {
  const r = input.reconciliation;
  const s = r.settings;
  const tonnes = (x: number) => (x * r.periodHours) / 1000;
  const mass = (e: Estimate): Row => [tonnes(e.value), tonnes(e.low), tonnes(e.high)];
  const sites = (status: string) => r.sites.filter((x) => x.status === status).length;
  const fact = (item: string, value: string): Row => [item, value, null, null, null, null];
  const amount = (item: string, value: number, unit: string | null = null): Row => [
    item,
    null,
    value,
    null,
    null,
    unit,
  ];
  const rows: Row[] = [
    fact('Project', input.project.name),
    fact('Project ID', input.project.id),
    fact('Period, first day', s.from),
    fact('Period, last day', s.to),
    amount('Period', r.periodHours, 'h'),
    amount('Sites', r.sites.length),
    amount('Sites compared', sites('compared')),
    amount('Sites not measured', sites('not-measured')),
    amount('Sites not in the inventory', sites('not-in-inventory')),
    amount('Sites with screening only', sites('screening-only')),
  ];
  const t = r.totals;
  if (t === null) rows.push(fact('Totals', 'No site was compared, so there are no totals.'));
  else {
    const all = t.sensitivity.operatingAllPeriod;
    rows.push(
      amount('Sites in the totals', t.sites),
      ['Inventory', null, ...range(t.inventory), 'kg/h'],
      ['Measured', null, ...range(t.measured), 'kg/h'],
      ['Gap', AGREEMENT_WORD[t.agreement], ...range(t.gap), 'kg/h'],
      t.ratio === null
        ? fact('Ratio', 'none: the inventory is not above zero')
        : ['Ratio', null, ...range(t.ratio), null],
      ['Inventory over the period', null, ...mass(t.inventory), 't'],
      ['Measured over the period', null, ...mass(t.measured), 't'],
      ['Gap over the period', null, ...mass(t.gap), 't'],
      amount('Measured, non-detects at zero', t.sensitivity.nonDetectsAtZero, 'kg/h'),
      amount('Measured, non-detects at the threshold', t.sensitivity.nonDetectsAtThreshold, 'kg/h'),
      all === null
        ? fact('Measured, operating all the period', 'no operating data')
        : amount('Measured, operating all the period', all, 'kg/h'),
    );
  }
  const a = r.adjustedTotals;
  if (a !== null) {
    rows.push(
      amount('Sites after investigations', a.sites),
      ['Inventory after investigations', null, ...range(a.inventory), 'kg/h'],
      ['Gap after investigations', AGREEMENT_WORD[a.agreement], ...range(a.gap), 'kg/h'],
      a.ratio === null
        ? fact('Ratio after investigations', 'none: the inventory is not above zero')
        : ['Ratio after investigations', null, ...range(a.ratio), null],
      ['Inventory after investigations over the period', null, ...mass(a.inventory), 't'],
    );
  }
  rows.push(
    amount('Draws per rate', s.iterations),
    amount('Seed', s.seed),
    amount('Draws', r.draws),
    amount('Default inventory uncertainty', s.inventoryUncertainty, '%'),
    amount('Investigations', input.investigations.length),
    amount('Coverage rules', r.coverage.checks.length),
    amount('Coverage findings', facts.openWarnings.findings),
    amount('Datasets not used', facts.openWarnings.datasets),
    amount('Sites to investigate', facts.openWarnings.sites),
    fact('Reconciliation SHA-256', facts.reconciliationSha256),
    fact('Technologies SHA-256', facts.technologiesSha256),
    fact('Built-in library', input.library.version),
    fact('Built-in library SHA-256', input.library.sha256),
    fact('Rule packs', r.coverage.packs.map((p) => `${p.id} ${p.version}`).join(', ')),
    fact('Export', input.exportId),
    fact('Created', input.at),
    fact('Owner', input.owner),
    fact('Tracewell', input.appVersion),
  );
  return sheet(
    'Summary',
    [text('Item'), text('Text'), number('Value'), number('Low'), number('High'), text('Unit')],
    rows,
  );
}

function sites(input: MethaneExportInput, facts: MethaneFacts): WorkbookSheet {
  const r = input.reconciliation;
  const tonnes = (e: Estimate | null) => (e === null ? null : (e.value * r.periodHours) / 1000);
  const investigations = new Map(input.investigations.map((i) => [i.site, i]));
  const why = new Map(facts.uninvestigated.map((u) => [u.site, u.triggers.map((t) => TRIGGER_TEXT[t]).join('; ')]));
  return sheet(
    'Sites',
    [
      text('Site'),
      text('Status'),
      text('Agreement'),
      number('Inventory [kg/h]'),
      number('Inventory low [kg/h]'),
      number('Inventory high [kg/h]'),
      number('Measured [kg/h]'),
      number('Measured low [kg/h]'),
      number('Measured high [kg/h]'),
      number('Gap [kg/h]'),
      number('Gap low [kg/h]'),
      number('Gap high [kg/h]'),
      number('Ratio'),
      number('Ratio low'),
      number('Ratio high'),
      number('Inventory over the period [t]'),
      number('Measured over the period [t]'),
      count('Sources'),
      count('Visits'),
      count('Measurements'),
      count('Non-detects'),
      number('Operating hours [h]'),
      number('Hours not known [h]'),
      number('Operating share'),
      count('Screening detections'),
      number('Measured, non-detects at zero [kg/h]'),
      number('Measured, non-detects at the threshold [kg/h]'),
      number('Measured, operating all the period [kg/h]'),
      text('Investigation'),
      number('Adjustment [kg/h]'),
      number('Adjustment uncertainty [%]'),
      number('Inventory after investigation [kg/h]'),
      number('Inventory after investigation low [kg/h]'),
      number('Inventory after investigation high [kg/h]'),
      number('Gap after investigation [kg/h]'),
      number('Gap after investigation low [kg/h]'),
      number('Gap after investigation high [kg/h]'),
      text('Agreement after investigation'),
      number('Inventory after investigation over the period [t]'),
      text('To investigate'),
    ],
    r.sites.map((x) => {
      const found = investigations.get(x.site);
      const adjusted = x.adjusted;
      return [
        x.site,
        STATUS_TEXT[x.status],
        x.agreement === null ? null : AGREEMENT_WORD[x.agreement],
        ...range(x.inventory),
        ...range(x.measured),
        ...range(x.gap),
        ...range(x.ratio),
        tonnes(x.inventory),
        tonnes(x.measured),
        x.sources,
        x.visits,
        x.measurements,
        x.nonDetects,
        x.operatingHours,
        x.unknownHours,
        x.operatingFraction,
        x.screening,
        x.sensitivity?.nonDetectsAtZero ?? null,
        x.sensitivity?.nonDetectsAtThreshold ?? null,
        x.sensitivity?.operatingAllPeriod ?? null,
        found === undefined ? null : CAUSE_TEXT[found.cause],
        found === undefined ? null : found.adjustment,
        found?.uncertainty ?? null,
        ...range(adjusted?.inventory ?? null),
        ...range(adjusted?.gap ?? null),
        adjusted === null || adjusted.agreement === null ? null : AGREEMENT_WORD[adjusted.agreement],
        tonnes(adjusted?.inventory ?? null),
        why.get(x.site) ?? null,
      ];
    }),
  );
}

function visits(input: MethaneExportInput): WorkbookSheet {
  const names = new Map(input.datasets.map((d) => [d.id, d.name]));
  return sheet(
    'Visits',
    [
      text('Site'),
      text('Dataset'),
      text('Dataset ID'),
      text('Technology'),
      { header: 'Day', kind: 'date' },
      number('Rate [kg/h]'),
      count('Measurements'),
      count('Non-detects'),
    ],
    input.visits.map((v) => [
      v.site,
      names.get(v.datasetId) ?? v.datasetId,
      v.datasetId,
      v.technology,
      { date: v.day },
      v.rate,
      v.rows,
      v.nonDetects,
    ]),
  );
}

function investigations(input: MethaneExportInput): WorkbookSheet {
  return sheet(
    'Investigations',
    [
      text('Site'),
      text('Cause'),
      number('Adjustment [kg/h]'),
      number('Adjustment uncertainty [%]'),
      text('Explanation'),
    ],
    input.investigations.map((i) => [i.site, CAUSE_TEXT[i.cause], i.adjustment, i.uncertainty, i.explanation]),
  );
}

function coverage(input: MethaneExportInput): WorkbookSheet {
  const r = input.reconciliation;
  const sha256 = new Map(r.coverage.packs.map((p) => [p.id, p.sha256]));
  return sheet(
    'Coverage',
    [
      text('Rule pack'),
      text('Pack version'),
      text('Pack SHA-256'),
      text('Rule'),
      text('Rule version'),
      text('Severity'),
      text('Title'),
      count('Findings'),
      text('Site'),
      text('Finding'),
    ],
    r.coverage.checks.flatMap((c) => {
      const rule: Row = [
        c.packId,
        c.packVersion,
        sha256.get(c.packId) ?? null,
        c.ruleId,
        c.ruleVersion,
        c.severity,
        c.title,
        c.findingCount,
      ];
      return c.findings.length === 0
        ? [[...rule, null, null]]
        : c.findings.map((f) => [...rule, f.site ?? 'all sites', f.message]);
    }),
  );
}

function datasets(input: MethaneExportInput): WorkbookSheet {
  return sheet(
    'Datasets',
    [
      text('Dataset'),
      text('Dataset ID'),
      text('Role'),
      text('Technology'),
      text('Run signal'),
      text('Times'),
      text('Equipment'),
      text('Running when'),
      text('Stopped when'),
      text('Used as'),
      count('Rows'),
      count('Counted'),
      count('Left out'),
      text('Not used because'),
      text('Source file'),
      count('Source size [bytes]'),
      text('Source SHA-256'),
    ],
    input.reconciliation.datasets.map((d, k) => {
      const m = input.datasets[k];
      const says = m?.runSignal === undefined ? null : runConditionText(m.runSignal.condition);
      return [
        d.name,
        d.datasetId,
        d.kind,
        m?.technology ?? null,
        m?.runSignal?.column ?? null,
        m?.runSignal?.time ?? null,
        m?.runSignal?.equipment ?? null,
        says?.running ?? null,
        says?.stopped ?? null,
        d.use,
        d.rows,
        d.counted,
        d.skipped.reduce((n, x) => n + x.rows, 0),
        d.problem,
        m?.source?.name ?? null,
        m?.source?.size ?? null,
        m?.source?.fileId ?? null,
      ];
    }),
  );
}

function leftOut(input: MethaneExportInput): WorkbookSheet {
  return sheet(
    'Left out and noted',
    [text('Dataset'), text('Dataset ID'), text('What'), text('Why'), count('Rows')],
    input.reconciliation.datasets.flatMap((d) => [
      ...d.skipped.map((x): Row => [d.name, d.datasetId, 'left out', SKIP_TEXT[x.reason], x.rows]),
      ...d.notes.map((x): Row => [d.name, d.datasetId, 'noted', NOTE_TEXT[x.note], x.rows]),
    ]),
  );
}

function technologies(input: MethaneExportInput): WorkbookSheet {
  const used = new Set(input.datasets.map((d) => d.technology).filter((t): t is string => t !== null));
  return sheet(
    'Technologies',
    [
      text('Technology'),
      text('Name'),
      text('Platform'),
      text('Coverage'),
      text('Scale'),
      number('Threshold low [kg/h]'),
      number('Threshold high [kg/h]'),
      number('Uncertainty [%]'),
      { header: 'Site-level', kind: 'boolean' },
      text('References'),
      text('Note'),
    ],
    input.technologies
      .filter((t) => used.has(t.id))
      .map((t) => [
        t.id,
        t.name,
        t.platform,
        t.temporalCoverage,
        t.scale,
        t.detectionThreshold?.low ?? null,
        t.detectionThreshold?.high ?? null,
        t.quantificationUncertainty,
        t.siteLevel,
        t.references.join('; '),
        t.note,
      ]),
  );
}

function decisions(input: MethaneExportInput): WorkbookSheet {
  return sheet(
    'Decisions',
    [count('No.'), { header: 'Time', kind: 'datetime' }, text('By'), text('Role'), text('Action'), text('Reason')],
    methaneDecisions(input.audit).map((e) => [
      e.seq,
      { datetime: e.at },
      e.actor.kind === 'user' ? e.actor.name : `system: ${e.actor.component}`,
      e.actor.kind === 'user' ? e.actor.role : null,
      e.action,
      e.reason ?? null,
    ]),
  );
}

/** The workbook's sheets, in order. */
export function methaneWorkbookSheets(input: MethaneExportInput, facts: MethaneFacts): WorkbookSheet[] {
  return [
    summary(input, facts),
    sites(input, facts),
    visits(input),
    investigations(input),
    coverage(input),
    datasets(input),
    leftOut(input),
    technologies(input),
    decisions(input),
  ];
}

/** The book the writer takes: every sheet's header frozen, with a filter over its rows. */
export function methaneWorkbook(input: MethaneExportInput, sheets: readonly WorkbookSheet[]): XlsxWriteBook {
  return {
    sheets: sheets.map((s) => ({ ...s, freezeHeader: true, autoFilter: true })),
    created: input.at,
    creator: input.owner,
    title: `OGMP 2.0 reconciliation: ${input.project.name}`,
  };
}
