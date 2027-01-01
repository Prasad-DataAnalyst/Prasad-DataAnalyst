/**
 * LNG cargoes whose emissions are stated (SAD decision D-57), that the conformance and the parity
 * suites both run: the cargoes of a plant with what their papers say of each, settings that say it
 * all, and every settings an engine refuses with its message.
 */
import { MAX_STATEMENTS, type StatementSettings, type TableSchema } from '@tw/model';
import { EMISSION_CARGOES } from './emission-cases';
import { idOf } from './gas-cases';

/** The ships, ports and dates are made up, and no ship has such IMO numbers: their check digits are wrong. */
const PAPERS = [
  'Vessel,IMO number,Load port,Loaded on,Discharge port,Delivered at',
  'Example Ship One,9000001,North Terminal,2026-11-02,West Harbour,2026-11-16T05:40:00Z',
  ',9000002,North Terminal,2026-11-06,West Harbour,2026-11-21T22:15:30Z',
  'Example Ship One,9000001,North Terminal,2026-11-24,South Harbour,2026-12-07T10:00:00Z',
  'Example Ship Two,9000002,North Terminal,2026-11-29,West Harbour,',
  'Example Ship One,9000001,North Terminal,2026-12-15,West Harbour,2026-12-29T18:05:00Z',
  'Example Ship Two,9000002,North Terminal,2026-12-19,South Harbour,2027-01-01T00:00:00Z',
];

/** EMISSION_CARGOES with the papers of each cargo. */
export const STATED_CARGOES = EMISSION_CARGOES.map((line, i) => `${line},${PAPERS[i] ?? ''}`);

/** Every cargo with every detail, by the step `s1`. */
export function statementOf(schema: TableSchema, more: Partial<StatementSettings> = {}): StatementSettings {
  const id = (name: string) => idOf(schema, name);
  return {
    step: 's1',
    reporter: 'Example Terminal Ltd',
    cargo: id('Cargo'),
    details: {
      vessel: id('Vessel'),
      imo_number: id('IMO number'),
      load_port: id('Load port'),
      loaded_on: id('Loaded on'),
      discharge_port: id('Discharge port'),
      delivered_on: id('Delivered at'),
    },
    rows: null,
    ...more,
  };
}

export interface RefusedStatement {
  what: string;
  /** What is asked, in place of `statementOf`'s settings. */
  settings: Record<string, unknown>;
  code?: string;
  message: string;
  fix: string;
}

/** What an engine refuses of a dataset of STATED_CARGOES whose step `s1` adds up their emissions and `s2` filters them. */
export function refusedStatements(schema: TableSchema): RefusedStatement[] {
  const id = (name: string) => idOf(schema, name);
  const aStep = 'Choose a step that adds up the emissions of the cargoes.';
  const reporter = 'The statements do not say who states the emissions, in 1 to 200 characters.';
  const aName = 'Type the name of the company or the person who states them.';
  const details = 'The details of the cargoes are not each given by a column.';
  const aColumn = 'Give a column for any of vessel, imo_number, load_port, loaded_on, discharge_port, delivered_on.';
  const rows = 'The cargoes of the statements are not a list of rows.';
  const someRows = 'Give the row of each cargo, or none for every row of the output.';
  return [
    {
      what: 'no step',
      settings: { step: null },
      message: 'The statements do not say which step they follow.',
      fix: aStep,
    },
    { what: 'a step that is not there', settings: { step: 's9' }, message: 'Dataset d1 has no step s9.', fix: aStep },
    {
      what: 'a step of another kind',
      settings: { step: 's2' },
      message: 'Step s2 does not add up the emissions of cargoes.',
      fix: aStep,
    },
    { what: 'nobody who states them', settings: { reporter: ' \n ' }, message: reporter, fix: aName },
    { what: 'a name that is a number', settings: { reporter: 7 }, message: reporter, fix: aName },
    { what: 'too long a name', settings: { reporter: 'é'.repeat(201) }, message: reporter, fix: aName },
    {
      what: 'no column of the cargoes',
      settings: { cargo: null },
      message: 'The statements do not say which column names each cargo.',
      fix: "Choose the column of the cargoes' numbers or names.",
    },
    { what: 'no details', settings: { details: null }, message: details, fix: aColumn },
    { what: 'details in a list', settings: { details: [id('Vessel')] }, message: details, fix: aColumn },
    {
      what: 'a detail that is not known',
      settings: { details: { flag: id('Vessel') } },
      message: details,
      fix: aColumn,
    },
    { what: 'a detail without a column', settings: { details: { vessel: null } }, message: details, fix: aColumn },
    { what: 'rows that are no list', settings: { rows: 'all' }, message: rows, fix: someRows },
    { what: 'a row below zero', settings: { rows: [0, -1] }, message: rows, fix: someRows },
    { what: 'half a row', settings: { rows: [0.5] }, message: rows, fix: someRows },
    { what: 'no cargo', settings: { rows: [] }, message: 'No cargo is chosen.', fix: 'Choose at least one cargo.' },
    {
      what: 'more cargoes than are stated at once',
      settings: { rows: Array.from({ length: MAX_STATEMENTS + 1 }, (_, r) => r) },
      message: 'The statements are of 501 cargoes, and at most 500 are made at once.',
      fix: 'Choose fewer cargoes, or filter the rows first.',
    },
    {
      what: 'a cargo that the filter left out',
      settings: { rows: [0, 3] },
      message: 'The output has no row 4.',
      fix: 'Choose rows that the output holds.',
    },
    {
      what: 'a cargo twice',
      settings: { rows: [1, 0, 1] },
      message: 'Row 2 is chosen twice.',
      fix: 'Choose each cargo once.',
    },
    {
      what: 'a column that is not there',
      settings: { cargo: 'c99' },
      code: 'NOT_FOUND',
      message: 'Dataset d1 has no column c99 at this stage.',
      fix: 'Choose a listed column.',
    },
    {
      what: 'a column of a detail that is not there',
      settings: { details: { vessel: id('Vessel'), load_port: 'c77' } },
      code: 'NOT_FOUND',
      message: 'Dataset d1 has no column c77 at this stage.',
      fix: 'Choose a listed column.',
    },
  ];
}
