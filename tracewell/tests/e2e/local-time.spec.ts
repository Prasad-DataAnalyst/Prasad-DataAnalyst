/**
 * Data › Local time… (SAD decision D-43): a plant's log kept in London's clocks, read as instants
 * through the night the clocks went back, each tag's repeated hour told apart by the order of its
 * rows; and a time the clocks skipped refused with its reason, then read at a fixed offset.
 */
import { expect, test } from './fixtures';

const LOG = [
  'Tag,Time,Rate',
  'FT-101,2026-10-25 00:30:00,10',
  'FT-102,2026-10-25 01:00:00,20',
  'FT-101,2026-10-25 01:30:00,11',
  'FT-101,2026-10-25 01:00:00,12',
  'FT-102,2026-10-25 01:00:00,21',
  'FT-101,2026-10-25 01:30:00,13',
  'FT-101,2026-10-25 02:00:00,14',
].join('\n');

test("a log kept in London's clocks read as instants from Data › Local time…, each tag's repeated hour by its rows' order", async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText('plant-log.csv', LOG);
  const [tag, time] = [await app.columnId('Tag'), await app.columnId('Time')];

  await app.menu('Data', 'Local time…');
  const dialog = page.getByRole('dialog', { name: 'Read local times' });
  await expect(dialog.getByTestId('tw-local-time-column')).toHaveValue(time);
  // No zone is chosen for the user: a wrong one would move every time.
  await expect(dialog.getByTestId('tw-local-time-preview')).toHaveText('Choose the time zone the times were kept in.');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();

  // A country with one zone chooses it; each tag is a series.
  await dialog.getByTestId('tw-local-time-country').selectOption({ label: 'Britain (UK)' });
  await expect(dialog.getByTestId('tw-local-time-zone')).toHaveValue('Europe/London');
  await expect(dialog.getByTestId('tw-local-time-zone').locator('option:checked')).toHaveText(
    'Europe/London (UTC+00:00 GMT, UTC+01:00 BST)',
  );
  await dialog.getByTestId(`tw-local-time-series-${tag}`).check();
  const preview = dialog.getByTestId('tw-local-time-preview');
  await expect(preview).toContainText(
    'Read Time as local times in Europe/London, from the time zone database 2026e, each series of Tag in time order',
  );
  await expect(dialog.getByTestId('tw-local-time-counts')).toHaveText(
    '7 times read; 5 the clocks showed twice, 3 of them read as the later instant; 1 change of the clocks from the first to the last.',
  );
  // The first rows as the clocks showed them and as the instants they were.
  await expect(preview.getByRole('row').nth(4).getByRole('cell')).toHaveText([
    '4',
    '2026-10-25 01:00:00',
    '2026-10-25T01:00:00Z',
  ]);

  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Historian kept the plant clocks');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Read local times in Europe/London');

  // FT-101's 01:00 after its 01:30 starts its second pass; FT-102's second 01:00 is the later one.
  const utc = `${time}~utc`;
  const instants = [
    '2026-10-24T23:30:00.000Z',
    '2026-10-25T00:00:00.000Z',
    '2026-10-25T00:30:00.000Z',
    '2026-10-25T01:00:00.000Z',
    '2026-10-25T01:00:00.000Z',
    '2026-10-25T01:30:00.000Z',
    '2026-10-25T02:00:00.000Z',
  ];
  for (const [row, instant] of instants.entries()) {
    await expect(page.getByTestId(`tw-cell-${row}-${utc}`)).toHaveAttribute('title', `t:${instant}`);
  }
});

test('a time the clocks skipped is refused with its reason, and the same times read at a fixed offset', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText('spring.csv', ['Time,Rate', '2026-03-29 00:30:00,1', '2026-03-29 01:30:00,2'].join('\n'));
  const time = await app.columnId('Time');

  await app.menu('Data', 'Local time…');
  const dialog = page.getByRole('dialog', { name: 'Read local times' });
  await dialog.getByTestId('tw-local-time-country').selectOption({ label: 'Britain (UK)' });
  await expect(dialog.getByTestId('tw-local-time-preview')).toContainText(
    'Time holds times that never happened in Europe/London, whose clocks jumped forward over them: 1 in all, the first 2026-03-29 01:30:00 on row 2.',
  );
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();

  // At a fixed offset the clocks never change, so every time is an instant.
  await dialog.getByTestId('tw-local-time-mode-fixed').check();
  await dialog.getByTestId('tw-local-time-offset').selectOption('UTC-03:30');
  await expect(dialog.getByTestId('tw-local-time-preview')).toContainText('Read Time as times at UTC-03:30');
  await expect(dialog.getByTestId('tw-local-time-counts')).toHaveText(
    '2 times read; none the clocks showed twice; no change of the clocks from the first to the last.',
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Times kept at a fixed offset');
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId(`tw-cell-1-${time}~utc`)).toHaveAttribute('title', 't:2026-03-29T05:00:00.000Z');
});
