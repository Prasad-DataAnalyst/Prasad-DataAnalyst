/**
 * Data › Boil-off… (SAD decision D-56) in both editions: a ship's noon reports give the boil-off of
 * each day and of each passage against what her charter guarantees. The slips in the reports stand
 * out before anything is recorded, and put right they no longer distort the totals. What the rate is
 * a share of is asked, never assumed.
 */
import type { Locator, Page } from '@playwright/test';
import { expectAllChecksPassed, expectOracleAgrees } from './export-shared';
import { expect, test, type AppDriver } from './fixtures';

const LOG = 'csv_lng_noon_reports.csv';

/** The column of the log proposed for each value the step reads. */
const PROPOSED: Readonly<Record<string, string>> = {
  quantity: 'LNG on board',
  time: 'UTC',
  added: '',
  removed: 'LNG discharged',
  limit: 'Guaranteed',
  uncounted: 'Off-hire',
};

/** Opens the dialog and says that the rate is a share of the 174,000 m³ the tanks hold. */
async function openedFor(app: AppDriver, page: Page): Promise<{ dialog: Locator; notes: Locator }> {
  await app.menu('Data', 'Boil-off…');
  const dialog = page.getByTestId('tw-boil-off-dialog');
  await dialog.getByTestId('tw-boil-off-base').selectOption('typed');
  await dialog.getByTestId('tw-boil-off-typed-base').fill('174000');
  return { dialog, notes: dialog.getByTestId('tw-boil-off-notes') };
}

/** A cell's number, or null for an empty one. */
async function numberIn(app: AppDriver, row: number, column: string): Promise<number | null> {
  const title = await (await app.cell(row, column)).getAttribute('title');
  return title?.startsWith('n:') === true ? Number(title.slice(2)) : null;
}

test('the boil-off of a ship’s voyages from her noon reports, once the slips in them are put right', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture(LOG);
  await app.menu('Data', 'Boil-off…');
  let dialog = page.getByTestId('tw-boil-off-dialog');
  let notes = dialog.getByTestId('tw-boil-off-notes');
  for (const [use, column] of Object.entries(PROPOSED)) {
    await expect(dialog.getByTestId(`tw-boil-off-column-${use}`), use).toHaveValue(
      column === '' ? '' : await app.columnId(column),
    );
  }
  for (const [column, ticked] of [
    ['Voyage', true],
    ['Leg', true],
    ['Report', false],
  ] as const) {
    const box = dialog.getByTestId(`tw-boil-off-series-${await app.columnId(column)}`);
    await expect(box, column).toBeChecked({ checked: ticked });
  }

  // What the contract says the rate is a share of is asked, one thing at a time.
  await expect(notes).toHaveText('Choose what the boil-off rate is a share of, as the contract says.');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-boil-off-base').selectOption('typed');
  await expect(notes).toHaveText('Type the amount that the rate is a share of.');
  await dialog.getByTestId('tw-boil-off-typed-base').fill('174000');

  // As the ship sent them, a report counts twice, and two digits exchanged make LNG appear and go.
  await expect(notes.getByRole('listitem')).toHaveText([
    'Values for 34 of 39 rows. The first reading of each of the 3 series has none, as there is no reading before it.',
    '1 row lacks a value because a cell is empty or cannot be read: the first is in row 8, LNG on board.',
    'No time passed before 1 reading, so it has no boil-off per day: the first is in row 17. Exclude a report that was sent twice, as what it states would count twice.',
    'In 2 rows there is more LNG than what was put in explains: the first is row 11, by 100 m³. Look for a slip in a reading, or for LNG put in that no column states.',
    'In all, the tanks gained 91,365 m³ in 34.875 days that nothing put in explains.',
    'The highest boil-off per day is 516.5217 m³, a rate of 0.297 % per day, in row 12.',
    'Of 35 rows compared with the guaranteed boil-off, 5 are above it.',
    'The largest excess is 328.25 m³, in row 12.',
  ]);

  // By the hours the reports state, the one sent twice claims a day and a half in which no time passed.
  await dialog.getByTestId('tw-boil-off-clock').selectOption('stated');
  await expect(notes).toContainText(
    'In row 17 the stated time is 1.5833 days, and the time between the readings only 0 days: the report may have been sent twice, or one of the two is wrong.',
  );
  await dialog.getByTestId('tw-dialog-cancel').click();
  await expect(dialog).toBeHidden();

  // The slips are put right as decisions, each with its reason.
  await app.editCell(10, 'LNG on board', '168699', 'Two digits exchanged; the deck log has 168,699');
  await (await app.cell(16, 'LNG on board')).click();
  await app.menu('Data', 'Exclude rows…');
  await app.giveReason('Report sent twice');

  ({ dialog, notes } = await openedFor(app, page));
  await expect(notes.getByRole('listitem')).toHaveText([
    'Values for 34 of 38 rows. The first reading of each of the 3 series has none, as there is no reading before it.',
    '1 row lacks a value because a cell is empty or cannot be read: the first is in row 8, LNG on board.',
    'In all, 4,875 m³ boiled off in 34.875 days.',
    'The highest boil-off per day is 234.7826 m³, a rate of 0.135 % per day, in row 12.',
    'Of 34 rows compared with the guaranteed boil-off, 5 are above it.',
    'In all, 4,995.25 m³ were guaranteed, and the net saving is 189.0833 m³.',
    'The largest excess is 58.25 m³, in row 12.',
  ]);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Check the voyages against the charter');
  await expect(dialog).toBeHidden();

  // The ship takes each day from noon to noon as whole, so her own rates are of days that never lasted 24 hours.
  expect(await numberIn(app, 3, 'BOR')).toBe(0.091);
  expect(await numberIn(app, 3, 'Boil-off rate')).toBeCloseTo((158 / 23) * 24 * (100 / 174_000), 9);
  expect(await numberIn(app, 0, 'Boil-off')).toBeNull();
  // Fourteen hours off hire on 2 March, a place higher now that a row is left out: 104.4 m³ is guaranteed
  // a day, and as much of it, and of the excess, as the ten hours that count.
  expect(await numberIn(app, 26, 'LNG on board')).toBe(3292);
  expect(await numberIn(app, 26, 'Boil-off')).toBe(118);
  expect(await numberIn(app, 26, 'Guaranteed boil-off')).toBeCloseTo(43.5, 9);
  expect(await numberIn(app, 26, 'Excess boil-off')).toBeCloseTo((118 - 104.4) * (10 / 24), 9);

  // One row for each passage: its last reading, with the totals since the first.
  await app.addFilter(
    {
      combinator: 'all',
      conditions: [{ columnId: await app.columnId('Last reading'), op: 'eq', value: 'true' }],
    },
    'One row for each passage',
  );
  await page.getByTestId('tw-grid-stage').getByRole('radio', { name: 'Output' }).click();
  await expect(page.locator('.tw-grid-view .tw-view-meta')).toContainText('3 rows');
  const passages: number[][] = [];
  for (let row = 0; row < 3; row++) {
    const of = ['Total boil-off', 'Mean boil-off rate', 'Total excess boil-off'];
    passages.push(await Promise.all(of.map(async (name) => (await numberIn(app, row, name)) ?? Number.NaN)));
  }
  expect(passages.map(([lost, rate, excess]) => [lost, rate?.toFixed(4), excess?.toFixed(2)])).toEqual([
    [2829, '0.0995', '-13.00'],
    [1379, '0.0545', '-147.08'],
    [667, '0.0958', '-29.00'],
  ]);

  const { path } = await app.exportProfile('csv');
  await expectAllChecksPassed(page, 'csv');
  const exported = expectOracleAgrees(path, 'check_csv.py') as {
    manifestRows: number;
    manifestColumns: { header: string }[];
  };
  expect(exported.manifestRows).toBe(3);
  expect(exported.manifestColumns.map((c) => c.header)).toEqual(
    expect.arrayContaining(['Total boil-off [m3]', 'Mean boil-off rate [%/d]', 'Last reading']),
  );
});

test('passages against a guaranteed amount per day, a part of one off hire, and shares that differ', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText(
    'passages.csv',
    [
      'Passage,Cargo loaded (m3),Before (m3),After (m3),Left,Arrived,Off-hire (h),Guaranteed (m3/d)',
      '12 laden,140000,140000,137500,2026-03-01T06:00:00Z,2026-03-11T06:00:00Z,,200',
      '13 laden,140000,140000,137500,2026-04-01T06:00:00Z,2026-04-11T06:00:00Z,48,200',
      '14 laden,150000,140000,138200,2026-05-01T06:00:00Z,2026-05-11T06:00:00Z,,200',
    ].join('\n'),
  );
  await app.menu('Data', 'Boil-off…');
  const dialog = page.getByTestId('tw-boil-off-dialog');
  const notes = dialog.getByTestId('tw-boil-off-notes');
  const field = (of: string) => dialog.getByTestId(`tw-boil-off-${of}`);

  // A table of passages is known by what its headers name; its series and totals make way.
  await expect(field('layout')).toHaveValue('passages');
  for (const [use, column] of Object.entries({
    before: 'Before',
    after: 'After',
    start: 'Left',
    end: 'Arrived',
    uncounted: 'Off-hire',
    limit: 'Guaranteed',
  })) {
    await expect(field(`column-${use}`), use).toHaveValue(await app.columnId(column));
  }
  await expect(field('output-total_boil_off')).toHaveCount(0);

  // The share of the cargo loaded and that of the quantity before the passage are not the same.
  await field('base').selectOption('column');
  await expect(field('column-base')).toHaveValue(await app.columnId('Cargo loaded'));
  await expect(notes).toContainText('The highest boil-off per day is 250 m³, a rate of 0.179 % per day, in row 1.');
  await field('name-rate').fill('Share of the cargo');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Check the passages against the charter');
  await expect(dialog).toBeHidden();

  await app.menu('Data', 'Boil-off…');
  await field('base').selectOption('first');
  await expect(notes.getByRole('listitem')).toHaveText([
    'Values for 3 of 3 passages.',
    'In all, 6,800 m³ boiled off in 30 days.',
    'The highest boil-off per day is 250 m³, a rate of 0.179 % per day, in row 1.',
    'Of 3 rows compared with the guaranteed boil-off, 2 are above it.',
    'In all, 5,600 m³ were guaranteed, and the net excess is 700 m³.',
    'The largest excess is 500 m³, in row 1.',
  ]);
  // Beside the columns of the first calculation, the new ones say what they are.
  for (const output of ['boil_off', 'days', 'per_day', 'guaranteed', 'excess']) {
    await field(`output-${output}`).uncheck();
  }
  await field('name-rate').fill('Share of what was on board');
  await expect(dialog.getByTestId('tw-boil-off-preview')).toContainText('Share of what was on board [%/d]');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The other share, to compare');
  await expect(dialog).toBeHidden();

  // 2,500 m³ against 2,000 guaranteed is 500 too much, and 400 where two of the ten days were off hire.
  for (const [row, excess] of [500, 400, -200].entries()) {
    expect(await numberIn(app, row, 'Excess boil-off'), `row ${row + 1}`).toBeCloseTo(excess, 9);
  }
  expect(await numberIn(app, 2, 'Share of the cargo')).toBeCloseTo((180 / 150_000) * 100, 9);
  expect(await numberIn(app, 2, 'Share of what was on board')).toBeCloseTo((180 / 140_000) * 100, 9);

  // A guaranteed share is refused until it is said of what.
  await app.menu('Data', 'Boil-off…');
  await field('base').selectOption('none');
  await field('limit').selectOption('share');
  await field('typed-share').fill('0.15');
  await expect(notes.getByRole('alert')).toContainText(
    'The guaranteed boil-off is a share per day, and the step does not say of what.',
  );
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
});
