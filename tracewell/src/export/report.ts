/**
 * The PDF report profile's document (FR-EXP-01, SAD decision D-25): what the dataset is, where it
 * came from, how it was checked and changed, its columns with their digests, its issues and every
 * entry of the audit log, from the same input as the package's other files. It describes the data
 * and does not hold it. The native engine builds the same document (crates/tracewell-engine/src/pdf.rs).
 */
import { CONTENT_WIDTH, type PdfColumn, type PdfReportDoc, type PdfSection } from '@tw/formats-pdf';
import { conventionsText, signOffText, type ExportColumn } from '@tw/model';
import type { ExportInput } from './build';

const column = (title: string, width: number, font: PdfColumn['font'] = 'regular'): PdfColumn => ({
  title,
  width,
  font,
});

function table(heading: string, columns: PdfColumn[], rows: string[][], empty: string): PdfSection {
  return { heading, table: { columns, header: true, rows, empty } };
}

/** The checksums the report must name, each on a line of its own (RB-PDF-CONTENT). */
export function reportChecksums(input: ExportInput, columns: ExportColumn[], viewDigest: string): string[] {
  return [
    viewDigest,
    ...input.sources.map((s) => s.fileId),
    ...input.rulePacks.map((r) => r.sha256),
    ...columns.map((c) => c.sha256),
  ];
}

export function reportDoc(input: ExportInput, columns: ExportColumn[], viewDigest: string): PdfReportDoc {
  const schema = input.view.schema;
  const open = { error: 0, warning: 0, note: 0 };
  for (const i of input.issues) if (i.status !== 'resolved') open[i.severity]++;
  const conventions = input.conventions === undefined ? null : conventionsText(input.conventions);
  const summary: string[][] = [
    ['Dataset', `${schema.name} (${schema.datasetId})`],
    ['Rows', `${input.view.rowCount}${schema.partial ? ' (partial: the import stopped at the memory budget)' : ''}`],
    ['Columns', String(columns.length)],
    ['Excluded rows', String(input.excludedRows)],
    ['Open issues', `errors ${open.error}, warnings ${open.warning}, notes ${open.note}`],
    ...(conventions === null ? [] : [['Conventions', conventions]]),
    ...(input.signOff === undefined ? [] : [['Sign-off', signOffText(input.signOff)]]),
    ['Unit registry', `${input.unitRegistry.version}, SHA-256 ${input.unitRegistry.sha256}`],
    ['Data digest', viewDigest],
  ];
  const nameOf = (id: string | null | undefined): string =>
    id === null || id === undefined ? 'dataset' : (schema.columns.find((c) => c.id === id)?.name ?? id);
  const checksum = (title: string) => column(title, 276_000, 'mono');
  return {
    title: `Data report: ${schema.name}`,
    subtitle: [
      `Project ${input.project.name} (${input.project.id})`,
      `Export ${input.exportId}, created ${input.at} by ${input.owner} with Tracewell ${input.appVersion}`,
    ],
    notes: [],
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
        'Sources',
        [column('File', 173_276), column('Size (bytes)', 50_000), checksum('SHA-256')],
        input.sources.map((s) => [s.name, String(s.size), s.fileId]),
        'No source files.',
      ),
      table(
        'Rule packs',
        [column('Rule pack', 153_276), column('Version', 70_000), checksum('SHA-256')],
        input.rulePacks.map((r) => [r.id, r.version, r.sha256]),
        'No rule packs.',
      ),
      table(
        'Steps',
        [column('No.', 30_000), column('Step', 469_276)],
        input.stepDescriptions.map((d, i) => [String(i + 1), d]),
        'No steps: the output is the data as imported and reviewed.',
      ),
      table(
        'Assumptions',
        [
          column('Column', 120_000),
          column('Assumed', 150_000),
          column('Confidence', 60_000),
          column('Evidence', 169_276),
        ],
        input.assumptions.map((a) => [
          nameOf(a.columnId),
          `${a.property} = ${JSON.stringify(a.value)}`,
          a.confidence,
          a.evidence,
        ]),
        'No assumptions.',
      ),
      table(
        'Columns',
        [column('Column', 163_276), column('Type', 60_000), checksum('SHA-256 of the values')],
        columns.map((c) => [c.header, c.type, c.sha256]),
        'No columns.',
      ),
      table(
        'Issues',
        [
          column('Severity', 50_000),
          column('Rule', 80_000),
          column('Issue', 249_276),
          column('Open', 60_000),
          column('Status', 60_000),
        ],
        input.issues.map((i) => [
          i.severity,
          i.ruleId,
          `${i.title}: ${i.message}`,
          `${i.counts.open} of ${i.counts.flagged}`,
          i.status.replace('_', ' '),
        ]),
        'No issues: the checks found nothing to report.',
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
        input.audit.map((e) => [
          String(e.seq),
          e.at.slice(0, 19).replace('T', ' '),
          e.actor.kind === 'user' ? `${e.actor.name} (${e.actor.role})` : `system: ${e.actor.component}`,
          e.action,
          e.reason ?? '',
        ]),
        'No entries.',
      ),
      {
        heading: 'About this report',
        paragraphs: [
          "Tracewell wrote this report from the dataset's output view and the project's audit log as they were when the export was made. " +
            'It describes the data and does not hold it: the columns above are identified by the SHA-256 of their values, which every export of the same output carries too.',
          'The package beside this report holds the complete record. manifest.json lists every file with its SHA-256, ' +
            'audit.jsonl holds the full history with each entry linked to the one before it by its hash, and issues.csv lists every issue. ' +
            'CHECKSUMS.sha256 verifies them all.',
        ],
      },
    ],
    info: {
      title: `Data report: ${schema.name}`,
      author: input.owner,
      subject: `Tracewell export ${input.exportId} of dataset ${schema.datasetId}`,
      creator: `Tracewell Data Workbench ${input.appVersion}`,
      created: input.at,
    },
  };
}
