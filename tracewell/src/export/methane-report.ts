/**
 * The methane reconciliation report (FR-MET-12, SAD decision D-40): what the reconciliation found,
 * site by site, with its ranges, the investigations and their adjustments, the coverage rules'
 * findings, the datasets and how their rows were used, the technologies, the decisions that shaped
 * it and how it was worked out. It describes the reconciliation and does not hold the rows. The
 * native engine builds the same document (crates/tracewell-engine/src/methane_export.rs).
 */
import { CONTENT_WIDTH, type PdfColumn, type PdfReportDoc, type PdfSection } from '@tw/formats-pdf';
import {
  canonicalJson,
  canonicalNumber,
  investigationTriggers,
  type Agreement,
  type AuditAction,
  type AuditEntry,
  type AuditSeq,
  type Estimate,
  type FileId,
  type Investigation,
  type InvestigationCause,
  type InvestigationTrigger,
  type IsoUtc,
  type JsonValue,
  type MethaneExportDataset,
  type MethaneExportVisit,
  type MethaneOutputId,
  type MethaneTechnology,
  type ProjectId,
  type Reconciliation,
  type RowNote,
  type RunCondition,
  type RunThreshold,
  type Sha256Hex,
  type SiteStatus,
  type SkipReason,
} from '@tw/model';
import { sha256Hex } from '@tw/io';
import { decimalText } from './decimal';
import type { MethaneRowsInput } from './methane-rows';

/** What a methane output is made from: the reconciliation worked out again, and the project around it. */
export interface MethaneExportInput {
  exportId: string;
  baseName: string;
  output: MethaneOutputId;
  at: IsoUtc;
  appVersion: string;
  owner: string;
  project: { id: ProjectId; name: string };
  reconciliation: Reconciliation;
  /** The project's investigations, one per site. */
  investigations: Investigation[];
  /** Every visit the reconciliation counted, in the order of its sites, then of the datasets and days. */
  visits: MethaneExportVisit[];
  /** The reconciliation's datasets, in its order, with their technologies and source files. */
  datasets: MethaneExportDataset[];
  /** The project's technology library, and the built-in library it started from. */
  technologies: MethaneTechnology[];
  library: { version: string; sha256: Sha256Hex };
  audit: readonly AuditEntry[];
  auditHead: { seq: AuditSeq; hash: Sha256Hex };
  /** What only the verifier package holds; null for the other outputs. */
  evidence: MethaneEvidence | null;
}

/**
 * The verifier package's evidence (protocol 0.38): each dataset's rows with what the
 * reconciliation made of them, and the source files.
 */
export interface MethaneEvidence {
  /** The reconciliation's datasets, in its order: each one's working stage and its rows' outcomes. */
  rows: MethaneRowsInput[];
  /** The source files the datasets were imported from, by file ID: their path in the package and their bytes. */
  originals: ReadonlyMap<FileId, { path: string; bytes: Uint8Array }>;
}

/** What the package's files say alike: the digests, the open warnings and the sites to investigate. */
export interface MethaneFacts {
  reconciliationSha256: Sha256Hex;
  technologiesSha256: Sha256Hex;
  openWarnings: { findings: number; datasets: number; sites: number };
  /** The sites that call for an investigation and have none, with why, in the sites' order. */
  uninvestigated: { site: string; triggers: InvestigationTrigger[] }[];
}

export function methaneFacts(input: MethaneExportInput): MethaneFacts {
  const r = input.reconciliation;
  const investigated = new Set(input.investigations.map((i) => i.site));
  const uninvestigated = r.sites
    .filter((s) => !investigated.has(s.site))
    .map((s) => ({ site: s.site, triggers: investigationTriggers(s) }))
    .filter((s) => s.triggers.length > 0);
  return {
    reconciliationSha256: sha256Hex(canonicalJson(r as unknown as JsonValue)),
    technologiesSha256: sha256Hex(canonicalJson(input.technologies as unknown as JsonValue)),
    openWarnings: {
      findings: r.coverage.checks.reduce((n, c) => n + c.findingCount, 0),
      datasets: r.datasets.filter((d) => d.problem !== null).length,
      sites: uninvestigated.length,
    },
    uninvestigated,
  };
}

/** A rate or a ratio in the report: three digits after the point. */
const num = (x: number): string => decimalText(x, 3);

/** Operating hours in the report: a run signal's are any part of an hour, written to the tenth. */
const hoursText = (x: number | null): string => (x === null ? 'no data' : decimalText(x, 1));

const THRESHOLD_TEXT: Record<RunThreshold, string> = {
  above: 'above',
  'at-least': 'at least',
  below: 'below',
  'at-most': 'at most',
};

/** What a run signal's readings mean, as the outputs say it: those that mean running, and those that mean stopped. */
export function runConditionText(c: RunCondition): { running: string; stopped: string } {
  if (c.test === 'states') {
    const list = (states: string[]) => (states.length === 0 ? 'no state' : states.join('; '));
    return { running: list(c.running), stopped: list(c.stopped) };
  }
  const threshold = `${THRESHOLD_TEXT[c.test]} ${canonicalNumber(c.value)}`;
  return { running: c.unit === null ? threshold : `${threshold} ${c.unit}`, stopped: 'any other value' };
}

/** A count and its noun, in the singular for one. */
export function plural(n: number, one: string, other: string): string {
  return `${n} ${n === 1 ? one : other}`;
}

/** The open warnings, counted. */
export function openWarningsText(w: MethaneFacts['openWarnings']): string {
  return (
    `${plural(w.findings, 'coverage finding', 'coverage findings')}, ` +
    `${plural(w.datasets, 'dataset not used', 'datasets not used')}, ` +
    `${plural(w.sites, 'site to investigate', 'sites to investigate')}`
  );
}

/** A result and its 95% range. */
export function estimateText(e: Estimate): string {
  return `${num(e.value)} (${num(e.low)} to ${num(e.high)})`;
}

export const STATUS_TEXT: Record<SiteStatus, string> = {
  compared: 'compared',
  'not-measured': 'not measured',
  'not-in-inventory': 'not in the inventory',
  'screening-only': 'screening only',
};

export const AGREEMENT_WORD: Record<Agreement, string> = {
  agree: 'agree',
  higher: 'measured higher',
  lower: 'measured lower',
};

const AGREEMENT_TEXT: Record<Agreement, string> = {
  agree: 'agree: its 95% range includes zero',
  higher: 'measured higher: its 95% range lies above zero',
  lower: 'measured lower: its 95% range lies below zero',
};

export const TRIGGER_TEXT: Record<InvestigationTrigger, string> = {
  'measured-higher': 'measured higher than the inventory',
  'measured-lower': 'measured lower than the inventory',
  'not-in-inventory': 'detected but not in the inventory',
  screening: 'screening detections',
};

/** Why rows were left out, as the Reconciliation view says it. */
export const SKIP_TEXT: Record<SkipReason, string> = {
  'no-site': 'no site',
  ambiguous: 'no site, and ambiguous: candidates at two or more sites count',
  unattributed: 'no site, and no candidate near or upwind to attribute it to',
  'not-placed': 'no site, and no position to attribute it by',
  'no-time': 'no time',
  'outside-period': 'outside the period',
  'no-rate': 'no rate',
  'rate-out-of-range': 'a rate below zero or above 1,000,000,000 kg/h',
  'no-threshold': 'a non-detect by a technology with no detection threshold',
  'no-hours': 'no operating hours',
  'hours-out-of-range': "operating hours below zero or above the period's",
  'no-equipment': 'no equipment named',
  'same-time': 'another reading at the same time',
};

/** What was assumed of rows counted. */
export const NOTE_TEXT: Record<RowNote, string> = {
  attributed: 'no site named, so the one its position and the wind attribute it to',
  'default-uncertainty': "no uncertainty stated, so the settings' one",
  'invalid-uncertainty': 'an uncertainty that is not 0 to 1000%, so the default',
  'no-uncertainty': "no uncertainty, stated or the technology's, so no spread",
};

/** What an investigation found had caused a site's gap. */
export const CAUSE_TEXT: Record<InvestigationCause, string> = {
  'missing-source': 'a source the inventory lacks',
  'inventory-rate': 'an inventory rate or factor that is wrong',
  intermittent: 'an intermittent or abnormal event',
  measurement: 'a measurement that is wrong or not representative',
  attribution: 'emissions attributed to the wrong site',
  other: 'another cause',
};

/** The actions that shape a reconciliation, which the report's decisions list. */
const METHANE_ACTIONS: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'project.technology',
  'dataset.methane',
  'project.reconciliation',
  'project.investigation',
  'project.attribution',
  'rulepack.install',
]);

/** The entries that shaped the reconciliation, and those that reverted one of them, in the log's order. */
export function methaneDecisions(audit: readonly AuditEntry[]): AuditEntry[] {
  const listed = new Set<number>();
  const out: AuditEntry[] = [];
  for (const e of audit) {
    const reverts = e.action === 'entry.revert' && e.target.seq !== undefined && listed.has(e.target.seq);
    if (METHANE_ACTIONS.has(e.action) || reverts) {
      listed.add(e.seq);
      out.push(e);
    }
  }
  return out;
}

/** The source files of the datasets, each once, in the datasets' order. */
export function methaneSources(
  datasets: readonly MethaneExportDataset[],
): NonNullable<MethaneExportDataset['source']>[] {
  const seen = new Set<string>();
  const out: NonNullable<MethaneExportDataset['source']>[] = [];
  for (const d of datasets) {
    if (d.source !== null && !seen.has(d.source.fileId)) {
      seen.add(d.source.fileId);
      out.push(d.source);
    }
  }
  return out;
}

/** The checksums the report must name, each on a line of its own (RB-PDF-CONTENT). */
export function methaneReportChecksums(input: MethaneExportInput, facts: MethaneFacts): string[] {
  return [
    facts.reconciliationSha256,
    facts.technologiesSha256,
    input.library.sha256,
    ...input.reconciliation.coverage.packs.map((p) => p.sha256),
    ...methaneSources(input.datasets).map((s) => s.fileId),
  ];
}

const column = (title: string, width: number, font: PdfColumn['font'] = 'regular'): PdfColumn => ({
  title,
  width,
  font,
});

function table(
  heading: string,
  columns: PdfColumn[],
  rows: string[][],
  empty: string,
  paragraphs?: string[],
): PdfSection {
  const t = { columns, header: true, rows, empty };
  return paragraphs === undefined ? { heading, table: t } : { heading, paragraphs, table: t };
}

export function methaneReportDoc(input: MethaneExportInput, facts: MethaneFacts): PdfReportDoc {
  const r = input.reconciliation;
  const s = r.settings;
  const count = (status: SiteStatus) => r.sites.filter((x) => x.status === status).length;
  const totals = r.totals;
  const adjusted = r.adjustedTotals;
  const w = facts.openWarnings;
  const findings = r.coverage.checks.reduce((n, c) => n + c.findingCount, 0);
  const summary: string[][] = [
    ['Project', `${input.project.name} (${input.project.id})`],
    ['Period', `${s.from} to ${s.to}: ${canonicalNumber(r.periodHours)} hours`],
    [
      'Sites',
      `${r.sites.length}: ${count('compared')} compared, ${count('not-measured')} not measured, ` +
        `${count('not-in-inventory')} not in the inventory, ${count('screening-only')} screening only`,
    ],
    ...(totals === null
      ? [['Totals', 'No site was compared, so there are no totals.']]
      : [
          [
            'Inventory',
            `${estimateText(totals.inventory)} kg/h over the ${plural(totals.sites, 'site', 'sites')} compared`,
          ],
          ['Measured', `${estimateText(totals.measured)} kg/h`],
          ['Gap', `${estimateText(totals.gap)} kg/h, ${AGREEMENT_TEXT[totals.agreement]}`],
          ['Ratio', totals.ratio === null ? 'none: the inventory is not above zero' : estimateText(totals.ratio)],
          [
            'Over the period',
            `inventory ${num((totals.inventory.value * r.periodHours) / 1000)} t, ` +
              `measured ${num((totals.measured.value * r.periodHours) / 1000)} t of methane`,
          ],
          [
            'Other assumptions',
            `measured ${num(totals.sensitivity.nonDetectsAtZero)} kg/h with non-detects at zero, ` +
              `${num(totals.sensitivity.nonDetectsAtThreshold)} kg/h at their threshold` +
              (totals.sensitivity.operatingAllPeriod === null
                ? ''
                : `, ${num(totals.sensitivity.operatingAllPeriod)} kg/h operating all the period`),
          ],
        ]),
    ...(adjusted === null
      ? []
      : [
          [
            'After investigations',
            `gap ${estimateText(adjusted.gap)} kg/h over ${plural(adjusted.sites, 'site', 'sites')}, ${AGREEMENT_TEXT[adjusted.agreement]}`,
          ],
        ]),
    [
      'Draws',
      `${canonicalNumber(s.iterations)} per rate from the seed ${canonicalNumber(s.seed)}: ${canonicalNumber(r.draws)} in all`,
    ],
    [
      'Default uncertainty',
      `±${canonicalNumber(s.inventoryUncertainty)}% at 95% confidence, for an inventory row that states none`,
    ],
    ['Investigations', `${input.investigations.length} recorded`],
    [
      'Coverage',
      `${plural(findings, 'finding', 'findings')} by ${plural(r.coverage.checks.length, 'coverage rule', 'coverage rules')}`,
    ],
    ['Open warnings', openWarningsText(w)],
    ['Reconciliation SHA-256', facts.reconciliationSha256],
    ['Technologies SHA-256', facts.technologiesSha256],
    ['Built-in library', input.library.version],
    ['Built-in library SHA-256', input.library.sha256],
  ];
  const checksum = (title: string) => column(title, 276_000, 'mono');
  const used = new Set(input.datasets.map((d) => d.technology).filter((t): t is string => t !== null));
  const coverageRows: string[][] = r.coverage.checks.flatMap((c) => {
    if (c.findings.length === 0) return [[c.ruleId, c.severity, '', `${c.title}: nothing found.`]];
    const rows = c.findings.map((f) => [c.ruleId, c.severity, f.site ?? 'all sites', f.message]);
    const more = c.findingCount - c.findings.length;
    return more > 0
      ? [...rows, [c.ruleId, c.severity, '', `${plural(more, 'more finding is', 'more findings are')} not listed.`]]
      : rows;
  });
  const packs = r.coverage.packs.map((p) => `${p.id} ${p.version}`).join(', ');
  const kg = (x: number, u: number | null) => `${num(x)} kg/h${u === null ? '' : ` ±${canonicalNumber(u)}%`}`;
  return {
    title: `Methane reconciliation: ${input.project.name}`,
    subtitle: [
      `Period ${s.from} to ${s.to}, ${canonicalNumber(r.periodHours)} hours`,
      `Export ${input.exportId}, created ${input.at} by ${input.owner} with Tracewell ${input.appVersion}`,
    ],
    notes: [],
    exactText: "manifest.json and audit.jsonl in the package, and the datasets' rows,",
    footer: `Tracewell export ${input.exportId}`,
    sections: [
      {
        heading: 'Summary',
        table: {
          columns: [column('Item', 130_000, 'bold'), column('Value', CONTENT_WIDTH - 130_000)],
          header: false,
          rows: summary,
          empty: '',
        },
      },
      table(
        'Sites',
        [
          column('Site', 100_000),
          column('Status', 75_276),
          column('Inventory, kg/h', 108_000),
          column('Measured, kg/h', 108_000),
          column('Gap, kg/h', 108_000),
        ],
        r.sites.map((x) => [
          x.site,
          x.agreement === null ? STATUS_TEXT[x.status] : `${STATUS_TEXT[x.status]}, ${AGREEMENT_WORD[x.agreement]}`,
          x.inventory === null ? 'none' : estimateText(x.inventory),
          x.measured === null ? 'none' : estimateText(x.measured),
          x.gap === null ? 'none' : estimateText(x.gap),
        ]),
        'No row names a site in the period.',
      ),
      table(
        'Rows by site',
        [
          column('Site', 110_000),
          column('Sources', 45_000),
          column('Visits', 40_000),
          column('Measurements', 68_000),
          column('Non-detects', 60_000),
          column('Operating hours', 62_000),
          column('Hours not known', 62_276),
          column('Screening', 52_000),
        ],
        r.sites.map((x) => [
          x.site,
          String(x.sources),
          String(x.visits),
          String(x.measurements),
          String(x.nonDetects),
          hoursText(x.operatingHours),
          x.unknownHours === null ? '' : hoursText(x.unknownHours),
          String(x.screening),
        ]),
        'No row names a site in the period.',
      ),
      table(
        'Measured under other assumptions',
        [
          column('Site', 130_000),
          column('Measured, kg/h', 90_000),
          column('Non-detects at zero', 90_000),
          column('At the threshold', 90_000),
          column('Operating all the period', 99_276),
        ],
        r.sites.flatMap((x) =>
          x.measured === null || x.sensitivity === null
            ? []
            : [
                [
                  x.site,
                  num(x.measured.value),
                  num(x.sensitivity.nonDetectsAtZero),
                  num(x.sensitivity.nonDetectsAtThreshold),
                  x.sensitivity.operatingAllPeriod === null
                    ? 'no operating data'
                    : num(x.sensitivity.operatingAllPeriod),
                ],
              ],
        ),
        'No site was compared.',
      ),
      table(
        'After investigations',
        [
          column('Site', 100_000),
          column('Adjustment', 95_000),
          column('Inventory, kg/h', 108_000),
          column('Gap, kg/h', 108_000),
          column('Agreement', 88_276),
        ],
        r.sites.flatMap((x) =>
          x.adjusted === null
            ? []
            : [
                [
                  x.site,
                  kg(x.adjusted.adjustment, x.adjusted.uncertainty),
                  estimateText(x.adjusted.inventory),
                  x.adjusted.gap === null ? 'not measured' : estimateText(x.adjusted.gap),
                  x.adjusted.agreement === null ? '' : AGREEMENT_WORD[x.adjusted.agreement],
                ],
              ],
        ),
        "No investigation adjusts a site's inventory.",
      ),
      table(
        'Investigations',
        [
          column('Site', 100_000),
          column('Cause', 80_000),
          column('Adjustment', 95_000),
          column('Explanation', 224_276),
        ],
        input.investigations.map((i) => [i.site, CAUSE_TEXT[i.cause], kg(i.adjustment, i.uncertainty), i.explanation]),
        'No investigation is recorded.',
      ),
      table(
        'Sites to investigate',
        [column('Site', 150_000), column('Why', 349_276)],
        facts.uninvestigated.map((u) => [u.site, u.triggers.map((t) => TRIGGER_TEXT[t]).join('; ')]),
        'Every site that calls for an investigation has one.',
      ),
      table(
        'Coverage',
        [column('Rule', 75_000), column('Severity', 50_000), column('Site', 95_000), column('Finding', 279_276)],
        coverageRows,
        'No coverage rule was checked.',
        [
          `The coverage rules come from the rule-packs ${packs}. ` +
            "They look at the sites as reconciled, before any investigation's adjustment.",
        ],
      ),
      table(
        'Datasets',
        [
          column('Dataset', 110_000),
          column('Role', 100_000),
          column('Used as', 60_000),
          column('Rows', 40_000),
          column('Counted', 40_000),
          column('Left out and notes', 149_276),
        ],
        r.datasets.map((d, k) => {
          const technology = input.datasets[k]?.technology ?? null;
          const notes = [
            ...(d.problem === null ? [] : [d.problem]),
            ...d.skipped.map((x) => `${SKIP_TEXT[x.reason]}: ${plural(x.rows, 'row', 'rows')}`),
            ...d.notes.map((x) => `${NOTE_TEXT[x.note]}: ${plural(x.rows, 'row', 'rows')}`),
          ];
          return [
            d.name,
            technology === null ? d.kind : `${d.kind} (${technology})`,
            d.use,
            String(d.rows),
            String(d.counted),
            notes.length === 0 ? 'none' : notes.join('; '),
          ];
        }),
        'No dataset has a methane role.',
      ),
      table(
        'Run signals',
        [
          column('Dataset', 100_000),
          column('Readings', 80_000),
          column('Times', 70_000),
          column('Equipment', 70_000),
          column('Running when', 99_276),
          column('Stopped when', 80_000),
        ],
        input.datasets.flatMap((d) => {
          if (d.runSignal === undefined) return [];
          const { column, time, equipment, condition } = d.runSignal;
          const { running, stopped } = runConditionText(condition);
          return [[d.name, column, time, equipment ?? 'the site', running, stopped]];
        }),
        "No dataset's readings say when equipment ran.",
      ),
      table(
        'Source files',
        [column('File', 173_276), column('Size (bytes)', 50_000), checksum('SHA-256')],
        methaneSources(input.datasets).map((f) => [f.name, String(f.size), f.fileId]),
        'No source files.',
      ),
      table(
        'Technologies',
        [
          column('Technology', 95_000),
          column('Kind', 85_000),
          column('Threshold, kg/h', 65_000),
          column('Uncertainty', 55_000),
          column('Site-level', 55_000),
          column('References', 144_276),
        ],
        input.technologies
          .filter((t) => used.has(t.id))
          .map((t) => [
            t.id,
            `${t.platform}, ${t.temporalCoverage}, ${t.scale}`,
            t.detectionThreshold === null
              ? 'not stated'
              : `${canonicalNumber(t.detectionThreshold.low)} to ${canonicalNumber(t.detectionThreshold.high)}`,
            t.quantificationUncertainty === null ? 'not stated' : `±${canonicalNumber(t.quantificationUncertainty)}%`,
            t.siteLevel ? 'yes' : 'no',
            t.references.length === 0 ? 'none' : t.references.join('; '),
          ]),
        'No dataset names a technology.',
      ),
      table(
        'Rule packs',
        [column('Rule pack', 153_276), column('Version', 70_000), checksum('SHA-256')],
        r.coverage.packs.map((p) => [p.id, p.version, p.sha256]),
        'No rule packs.',
      ),
      table(
        'Decisions',
        [
          column('No.', 30_000),
          column('Time (UTC)', 84_000),
          column('By', 105_000),
          column('Action', 91_000),
          column('Reason', 189_276),
        ],
        methaneDecisions(input.audit).map((e) => [
          String(e.seq),
          e.at.slice(0, 19).replace('T', ' '),
          e.actor.kind === 'user' ? `${e.actor.name} (${e.actor.role})` : `system: ${e.actor.component}`,
          e.action,
          e.reason ?? '',
        ]),
        'No entries.',
      ),
      {
        heading: 'Method',
        paragraphs: [
          "Tracewell worked this reconciliation out again from the project's rows when the export was made, as the settings the project records say. " +
            "The datasets are read from their working stage, in the project's order; each row is counted or left out for a reason, and the Datasets table counts them.",
          "A site's inventory is the sum of its sources' rates. A visit is one dataset's site-level measurements of a site on one UTC day; " +
            "its rate is the sum of its groups' mean rates, a source-level technology's rows grouped by the source they name. " +
            "A site's measured rate is the mean of its visits' rates times the share of the period it operated, where operating data name it. " +
            "A non-detect counts at half its technology's detection threshold.",
          'Where operating data give a run signal, a site operated while any of its equipment ran. Each reading holds until the next one of its equipment, ' +
            "the last for no time and a date's for its day at most. Hours that no reading covers, or whose reading is in neither column of the Run signals table, " +
            'are not known: the Rows by site table gives them, and they do not count as operating.',
          `Every rate is drawn ${canonicalNumber(s.iterations)} times, from its stated uncertainty or, for an inventory row that states none, ` +
            `±${canonicalNumber(s.inventoryUncertainty)}% at 95% confidence, by the generator seeded with ${canonicalNumber(s.seed)}. ` +
            'Each range is the 2.5 and 97.5 percentiles of the draws, a 95% range, and the same settings and rows give the same ranges in either engine. ' +
            'A gap is measured minus inventory: measured higher when its range lies above zero, measured lower when below, and agreeing when it includes zero.',
          `Rates are in kilograms of methane per hour over the period; a mass over the period is the rate times its ${canonicalNumber(r.periodHours)} hours.`,
        ],
      },
      {
        heading: 'About this report',
        paragraphs: [
          'This report describes the reconciliation and does not hold the rows. ' +
            "manifest.json beside it records the SHA-256 of the reconciliation's canonical JSON, of each dataset's source file and of the technologies, " +
            "and audit.jsonl holds the project's full history, each entry linked to the one before it by its hash. " +
            'CHECKSUMS.sha256 verifies every file of the package.',
        ],
      },
    ],
    info: {
      title: `Methane reconciliation: ${input.project.name}`,
      author: input.owner,
      subject: `Tracewell export ${input.exportId} of the methane reconciliation of project ${input.project.id}`,
      creator: `Tracewell Data Workbench ${input.appVersion}`,
      created: input.at,
    },
  };
}
