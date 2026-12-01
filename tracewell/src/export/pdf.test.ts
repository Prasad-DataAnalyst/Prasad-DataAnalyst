import { describe, expect, it } from 'vitest';
import { readPdf, type PdfLayout } from '@tw/formats-pdf';
import { readZip } from '@tw/io';
import type { ValidationCheck } from '@tw/model';
import { CTX, SOURCE_SHA, datasetOf, inputOf, viewOf } from './__fixtures__/input';
import { DEFAULT_WRITERS, buildExport, type ExportWriters } from './index';

const view = viewOf(datasetOf());

function failing(checks: ValidationCheck[]): string[] {
  return [...new Set(checks.filter((c) => !c.ok).map((c) => c.id))];
}

const texts = (bytes: Uint8Array) => readPdf(bytes).pages.flatMap((p) => p.texts.map((t) => t.text));

describe('the PDF report profile', () => {
  it('delivers report.pdf beside the manifest, audit log and issues, read back before it is offered', async () => {
    const result = await buildExport(inputOf(view, { profile: 'pdf', baseName: 'well daily' }), CTX);
    expect(failing(result.validation.checks)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.packageName).toBe('well daily-e_0000abcd.zip');
    const zip = readZip(result.bytes as Uint8Array);
    expect(zip.paths().sort()).toEqual(
      ['CHECKSUMS.sha256', 'README.txt', 'audit.jsonl', 'issues.csv', 'manifest.json', 'report.pdf'].sort(),
    );
    expect(result.manifest.profile).toBe('pdf');
    expect(result.manifest.files.find((f) => f.path === 'report.pdf')).toMatchObject({ role: 'data' });
    expect(result.validation.checks.filter((c) => c.file === 'report.pdf').map((c) => c.id)).toEqual([
      'RB-OPEN',
      'RB-PDF-STRUCTURE',
      'RB-PDF-TEXT',
      'RB-PDF-CONTENT',
    ]);
    expect(result.validation.checks.find((c) => c.id === 'RB-PDF-CONTENT')?.detail).toBe(
      "The report names all 12 checksums: the data's, the sources', the rule packs' and the columns'.",
    );
  });

  it('describes the dataset, its sources, columns, issues and every audit entry', async () => {
    const result = await buildExport(inputOf(view, { profile: 'pdf' }), CTX);
    const pdf = readZip(result.bytes as Uint8Array).read('report.pdf');
    const read = readPdf(pdf);
    expect(read.info).toMatchObject({
      Title: 'Data report: well daily',
      Author: 'Prasad',
      Subject: 'Tracewell export e_0000abcd of dataset d1',
      Creator: 'Tracewell Data Workbench 0.1.0',
      CreationDate: 'D:20260103100000Z',
    });
    const lines = texts(pdf);
    expect(lines.slice(0, 3)).toEqual([
      'Data report: well daily',
      'Project North Sea wells (p_0123456789abcdef)',
      'Export e_0000abcd, created 2026-01-03T10:00:00.000Z by Prasad with Tracewell 0.1.0',
    ]);
    for (const heading of [
      'Summary',
      'Sources',
      'Rule packs',
      'Steps',
      'Assumptions',
      'Columns',
      'Issues',
      'Decisions',
    ])
      expect(lines, heading).toContain(heading);
    // Summary rows, in pairs.
    const at = (label: string) => lines[lines.indexOf(label) + 1];
    expect(at('Rows')).toBe('4');
    expect(at('Columns')).toBe('9');
    expect(at('Open issues')).toBe('errors 0, warnings 1, notes 0');
    expect(at('Data digest')).toBe(result.manifest.dataset.viewDigest);
    expect(lines).toContain(SOURCE_SHA);
    for (const c of result.manifest.dataset.columns) {
      expect(lines).toContain(c.header);
      expect(lines).toContain(c.sha256);
    }
    expect(lines).toContain('Missing values: 1 rows have no value in Pressure.');
    expect(lines).toContain('1 of 1');
    expect(lines).toContain('No steps: the output is the data as imported and reviewed.');
    expect(lines.filter((l) => l === 'system: engine')).toHaveLength(3);
    expect(lines).toContain('2026-01-03 09:00:03');
    expect(lines.at(-1)).toBe('Page 1 of 1');
  });

  it('writes the same report for the same export', async () => {
    const a = await buildExport(inputOf(view, { profile: 'pdf' }), CTX);
    const b = await buildExport(inputOf(view, { profile: 'pdf' }), CTX);
    expect(a.packageSha256).toBe(b.packageSha256);
  });

  describe('fault injection', () => {
    const altered = (change: (layout: PdfLayout) => PdfLayout): ExportWriters => ({
      ...DEFAULT_WRITERS,
      pdf: (layout) => DEFAULT_WRITERS.pdf(change(structuredClone(layout))),
    });

    it('a changed digest fails RB-PDF-TEXT and RB-PDF-CONTENT and offers no package', async () => {
      const writers = altered((layout) => {
        for (const item of layout.pages[0]?.items ?? []) {
          if (item.kind === 'text' && /^[0-9a-f]{64}$/.test(item.text)) item.text = `0${item.text.slice(1)}`;
        }
        return layout;
      });
      const result = await buildExport(inputOf(view, { profile: 'pdf' }), CTX, writers);
      expect(result.ok).toBe(false);
      expect(result.bytes).toBeUndefined();
      expect(failing(result.validation.checks)).toEqual(['RB-PDF-TEXT', 'RB-PDF-CONTENT']);
    });

    it('a line moved by a point fails RB-PDF-TEXT', async () => {
      const writers = altered((layout) => {
        const first = layout.pages[0]?.items.find((i) => i.kind === 'text');
        if (first?.kind === 'text') first.y += 1000;
        return layout;
      });
      const result = await buildExport(inputOf(view, { profile: 'pdf' }), CTX, writers);
      expect(failing(result.validation.checks)).toEqual(['RB-PDF-TEXT']);
    });

    it('another title fails RB-PDF-STRUCTURE', async () => {
      const writers = altered((layout) => ({ ...layout, info: { ...layout.info, title: 'Untitled' } }));
      const result = await buildExport(inputOf(view, { profile: 'pdf' }), CTX, writers);
      expect(failing(result.validation.checks)).toEqual(['RB-PDF-STRUCTURE']);
      expect(result.validation.checks.find((c) => c.id === 'RB-PDF-STRUCTURE')?.detail).toBe(
        'The report\'s structure differs: its Title is not "Data report: well daily".',
      );
    });

    it('a file that is not a PDF fails RB-OPEN', async () => {
      const writers: ExportWriters = {
        ...DEFAULT_WRITERS,
        pdf: () => new TextEncoder().encode('%PDF-1.7\nnot really'),
      };
      const result = await buildExport(inputOf(view, { profile: 'pdf' }), CTX, writers);
      expect(failing(result.validation.checks)).toEqual(['RB-OPEN']);
    });
  });
});
