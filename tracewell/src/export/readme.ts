/** README.txt and issues.csv inside an export package (SAD section 10.4). */
import { writeCsv } from '@tw/formats-csv';
import { conventionsText, signOffText, type ExportManifest, type ExportedReport, type Issue } from '@tw/model';
import { statementReadme } from './statement';

/** How to open the Power BI and Tableau profile's files in each tool (decision D-41). */
const BI_README: readonly string[] = [
  'POWER BI AND TABLEAU',
  '  data.csv is UTF-8 with a byte-order mark. Headers are "Name (unit)"; decimal numbers always',
  '  have a decimal point and never an exponent; date-times are in UTC, without an offset, and their',
  '  headers end in (UTC) unless the name says UTC already.',
  '  Power BI Desktop: Get data > Blank query > Advanced editor. Excel: Data > Get Data > From Other',
  '  Sources > Blank Query > Advanced Editor. Paste data.pq there, set Folder to the folder holding',
  '  data.csv, and choose Done: every column then has its type.',
  '  Tableau Desktop: Connect > To a File > Text file > data.csv. fields.csv gives each column its',
  '  type in Tableau and in Power BI, and the latitude and longitude columns their geographic role.',
  '',
];

/** What a daily or monthly report covers, and what its sheets hold (decision D-52). */
function reportReadme(r: ExportedReport): string[] {
  const { period, of } = r.settings;
  const sheets =
    period === 'day'
      ? [
          '  Day: each series on the day, its change from the day before and its month to date.',
          '  Month to date: each day of the month so far, over all the series.',
        ]
      : [
          '  Month: each series over the month.',
          '  Days: each day of the month, over all the series.',
          '  Daily values: each series on each day of the month.',
        ];
  return [
    `${period === 'day' ? 'DAILY' : 'MONTHLY'} REPORT, ${of}`,
    `  The days ${r.from} to ${r.to}. Series: ${r.series}. Rows read: ${r.rows}.`,
    `  Rows without a date, left out: ${r.undated}. Notes: ${r.notes}.`,
    '  Summary: each value over all the series, and how it adds up. The only sheet with totals.',
    ...sheets,
    '  Notes: days without a row or a value, values for part of their day, and values changed by hand.',
    '  Cells hold the full values and show them rounded; totals are of the full values. Nothing missing',
    '  is filled in.',
    '',
  ];
}

export function renderReadme(m: ExportManifest, stepDescriptions: string[]): string {
  const data = m.files.filter((f) => f.role === 'data');
  const passed = m.validation.checks.filter((c) => c.ok).length;
  const lines = [
    `Tracewell export: ${m.dataset.name}`,
    `Project: ${m.project.name} (${m.project.id})`,
    `Export ID: ${m.exportId}`,
    `Created: ${m.createdAt} by Tracewell ${m.appVersion} (owner: ${m.owner})`,
    `Profile: ${m.profile}`,
    `Rows: ${m.dataset.rowCount}${m.dataset.partial ? ' (PARTIAL: the import stopped at the memory budget)' : ''}`,
    `Excluded rows: ${m.excludedRows}`,
    ...(m.options?.neutralizeFormulas === true
      ? [
          "Formulas: neutralised. Text starting with = + - @, a tab or a carriage return has a ' added in front,",
          '  so spreadsheet programs show it as text; remove the first apostrophe to get the original value.',
        ]
      : []),
    '',
    'DATA FILES',
    ...data.map((f) => `  ${f.path}  ${f.size} bytes  SHA-256 ${f.sha256}`),
    '',
    'COLUMNS',
    ...m.dataset.columns.map((c) => `  ${c.header}  (${c.type})  SHA-256 of values ${c.sha256}`),
    '',
    `SOURCES (${m.sources.length})`,
    ...(m.sources.length === 0
      ? ['  none']
      : m.sources.map((s) => `  ${s.name}  ${s.size} bytes  SHA-256 ${s.fileId}`)),
    '',
    `RULE PACKS (${m.rulePacks.length})`,
    ...(m.rulePacks.length === 0 ? ['  none'] : m.rulePacks.map((r) => `  ${r.id} ${r.version}  SHA-256 ${r.sha256}`)),
    `UNIT REGISTRY: ${m.unitRegistry.version}  SHA-256 ${m.unitRegistry.sha256}`,
    ...(m.conventions === undefined ? [] : [`CONVENTIONS: ${conventionsText(m.conventions) ?? 'none set'}`]),
    ...(m.signOff === undefined ? [] : [`SIGN-OFF: ${signOffText(m.signOff)}`]),
    '',
    `STEPS (${stepDescriptions.length})`,
    ...(stepDescriptions.length === 0 ? ['  none'] : stepDescriptions.map((d, i) => `  ${i + 1}. ${d}`)),
    '',
    `ASSUMPTIONS (${m.assumptions.length})`,
    ...(m.assumptions.length === 0
      ? ['  none']
      : m.assumptions.map(
          (a) =>
            `  ${a.columnId ?? 'dataset'} ${a.property} = ${JSON.stringify(a.value)} (${a.confidence}): ${a.evidence}`,
        )),
    '',
    'OPEN WARNINGS',
    `  errors ${m.openIssues.error}, warnings ${m.openIssues.warning}, notes ${m.openIssues.note} (details in issues.csv)`,
    '',
    `SUBSTITUTIONS (${m.substitutions.length})`,
    ...(m.substitutions.length === 0
      ? ['  none']
      : m.substitutions.map((s) => `  ${s.ruleId}: ${s.what}. ${s.why} ${s.instead}`)),
    '',
    ...(m.profile === 'bi' ? BI_README : []),
    ...(m.report === undefined ? [] : reportReadme(m.report)),
    ...(m.statement === undefined ? [] : statementReadme(m.statement)),
    'VALIDATION',
    `  ${m.validation.ok ? 'Passed' : 'FAILED'}: ${passed} of ${m.validation.checks.length} read-back checks passed before the package was assembled.`,
    ...m.validation.checks.map(
      (c) => `  [${c.ok ? 'ok' : 'FAILED'}] ${c.id}${c.file === undefined ? '' : ` ${c.file}`}: ${c.detail}`,
    ),
    '',
    'HOW TO VERIFY',
    '  1. Extract the package into an empty folder.',
    '  2. Run:  sha256sum -c CHECKSUMS.sha256   (every line must end in OK)',
    '  3. manifest.json holds the SHA-256 of every column; audit.jsonl holds the full history,',
    '     each entry linked to the one before it by its SHA-256 hash.',
    '',
  ];
  return lines.join('\n');
}

export function issuesCsv(issues: Issue[]): Uint8Array {
  const header = [
    'issue_id',
    'rule_id',
    'severity',
    'status',
    'dataset',
    'columns',
    'title',
    'message',
    'flagged',
    'open',
    'accepted',
    'excluded',
    'fixed',
  ];
  const rows = issues.map((i) => [
    i.id,
    i.ruleId,
    i.severity,
    i.status,
    i.datasetId,
    i.columns.join(' '),
    i.title,
    i.message,
    String(i.counts.flagged),
    String(i.counts.open),
    String(i.counts.accepted),
    String(i.counts.excluded),
    String(i.counts.fixed),
  ]);
  return writeCsv(header, rows);
}
