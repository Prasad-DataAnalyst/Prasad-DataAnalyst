/**
 * A daily or monthly report on the screen (FR-EXP-02, SAD decision D-52): what every value comes to
 * over all the series, by each series and day by day, and what a reader should know of the figures.
 * They are the workbook's, with its decimals; it lists every series and note, and this the first.
 */
import { MAX_REPORT_NOTES, type ProductionReport } from '@tw/model';
import { engineText, formatCount, useT } from '@tw/ui-shell';
import { Scroller } from './common';
import {
  dayFigures,
  dayHeads,
  noteDays,
  reportTitle,
  seriesCell,
  seriesFigures,
  seriesHeads,
  totalsHeads,
  totalsRows,
  withUnit,
} from './report-format';
import { TID } from './testids';

export function ReportResult(p: { report: ProductionReport }): React.JSX.Element {
  const t = useT();
  const r = p.report;
  const named = r.seriesColumns.length > 0;
  return (
    <section className="tw-report-result" aria-label={t('Report')} data-testid={TID.reportResult}>
      <h3 className="tw-report-title">{reportTitle(r, t)}</h3>
      <p className="tw-muted">
        {named
          ? t(
              'The days {from} to {to}: {rows, plural, one {# row} other {# rows}} of {series, plural, one {# series} other {# series}}.',
              { from: r.from, to: r.to, rows: r.rows, series: r.seriesCount },
            )
          : t('The days {from} to {to}: {rows, plural, one {# row} other {# rows}}.', {
              from: r.from,
              to: r.to,
              rows: r.rows,
            })}{' '}
        {r.undated > 0 &&
          t('{count, plural, one {# row has no date and is left out.} other {# rows have no date and are left out.}}', {
            count: r.undated,
          })}
      </p>
      <Totals report={r} />
      {named && <SeriesTable report={r} />}
      <Days report={r} />
      <Notes report={r} />
    </section>
  );
}

/** Every value over all the series. */
function Totals(p: { report: ProductionReport }): React.JSX.Element {
  const t = useT();
  const r = p.report;
  const named = r.seriesColumns.length > 0;
  const title = named ? t('All series') : t('Values');
  return (
    <>
      <h4 className="tw-prop-subtitle">{title}</h4>
      <Scroller label={t('Table of the values')}>
        <table className="tw-table" data-testid={TID.reportTotals} aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{t('Value')}</th>
              {totalsHeads(r.settings.period, t).map((head) => (
                <th key={head} scope="col" className="tw-num">
                  {head}
                </th>
              ))}
              {named && (
                <th scope="col" className="tw-num">
                  {t('Reporting')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {totalsRows(r, t).map((row, i) => (
              <tr key={i}>
                <th scope="row">
                  {withUnit(row.name, row.unit)}
                  <span className="tw-compare-note">{row.basis}</span>
                </th>
                {row.figures.map((figure, n) => (
                  <td key={n} className="tw-num">
                    {figure}
                  </td>
                ))}
                {named && (
                  <td className="tw-num">
                    {t('{count} of {total}', { count: formatCount(row.reporting), total: formatCount(r.seriesCount) })}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** Each series, its values side by side; its first column stays in view beside them. */
function SeriesTable(p: { report: ProductionReport }): React.JSX.Element {
  const t = useT();
  const r = p.report;
  const { period } = r.settings;
  const columns = r.seriesColumns.map((c) => withUnit(c.name, c.unit));
  const title = t('By {column}', { column: columns.join(', ') });
  /** A line before a value's first column, but for the one beside the column that stays, which has its own. */
  const parted = (value: number) => (value > 0 || columns.length > 1 ? ' tw-report-first' : '');
  return (
    <>
      <h4 className="tw-prop-subtitle">{title}</h4>
      {r.seriesCount > r.lines.length && (
        <p className="tw-hint">
          {t('The first {shown} of {count} are listed; the workbook has them all.', {
            shown: formatCount(r.lines.length),
            count: formatCount(r.seriesCount),
          })}
        </p>
      )}
      <Scroller label={t('Table of the series')}>
        <table className="tw-table tw-report-series" data-testid={TID.reportSeriesTable} aria-label={title}>
          <thead>
            <tr>
              {columns.map((c, i) => (
                <th key={i} scope="col" rowSpan={2}>
                  {c}
                </th>
              ))}
              {r.values.map((v, i) => (
                <th
                  key={i}
                  scope="colgroup"
                  colSpan={seriesHeads(v, period, t).length}
                  className={`tw-report-value${parted(i)}`}
                >
                  {withUnit(v.name, v.unit)}
                </th>
              ))}
              <th scope="col" rowSpan={2} className="tw-num tw-report-first">
                {t('Days missing')}
              </th>
              <th scope="col" rowSpan={2} className="tw-num">
                {t('Values missing')}
              </th>
            </tr>
            <tr>
              {r.values.map((v, i) =>
                seriesHeads(v, period, t).map((head, n) => (
                  <th key={`${i}-${n}`} scope="col" className={`tw-num${n === 0 ? parted(i) : ''}`}>
                    {head}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            {r.lines.map((line, i) => (
              <tr key={i}>
                {line.series.map((cell, n) =>
                  n === 0 ? (
                    <th key={n} scope="row">
                      {seriesCell(cell, t)}
                    </th>
                  ) : (
                    <td key={n}>{seriesCell(cell, t)}</td>
                  ),
                )}
                {r.values.map((v, n) => {
                  const f = line.values[n];
                  return f === undefined
                    ? null
                    : seriesFigures(v, f, period).map((figure, m) => (
                        <td key={`${n}-${m}`} className={`tw-num${m === 0 ? parted(n) : ''}`}>
                          {figure}
                        </td>
                      ));
                })}
                <td className="tw-num tw-report-first">{formatCount(line.daysMissing)}</td>
                <td className="tw-num">{formatCount(line.valuesMissing)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** Each of the report's days, over all the series. */
function Days(p: { report: ProductionReport }): React.JSX.Element {
  const t = useT();
  const r = p.report;
  const named = r.seriesColumns.length > 0;
  return (
    <>
      <h4 className="tw-prop-subtitle">{t('Day by day')}</h4>
      <Scroller label={t('Table of the days')}>
        <table className="tw-table" data-testid={TID.reportDays} aria-label={t('Day by day')}>
          <thead>
            <tr>
              <th scope="col">{t('Date')}</th>
              {r.values.flatMap((v, i) =>
                dayHeads(v, t).map((head, n) => (
                  <th key={`${i}-${n}`} scope="col" className="tw-num">
                    {head}
                  </th>
                )),
              )}
              {named && (
                <th scope="col" className="tw-num">
                  {t('Reporting')}
                </th>
              )}
              <th scope="col" className="tw-num">
                {t('Values missing')}
              </th>
            </tr>
          </thead>
          <tbody>
            {r.days.map((day) => (
              <tr key={day.date} data-date={day.date}>
                <th scope="row">{day.date}</th>
                {r.values.flatMap((v, i) =>
                  dayFigures(v, day.values[i] ?? { value: null, amount: null }).map((figure, n) => (
                    <td key={`${i}-${n}`} className="tw-num">
                      {figure}
                    </td>
                  )),
                )}
                {named && (
                  <td className="tw-num">
                    {t('{count} of {total}', {
                      count: formatCount(day.reporting),
                      total: formatCount(day.reporting + day.notReporting),
                    })}
                  </td>
                )}
                <td className="tw-num">{formatCount(day.valuesMissing)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** Missing rows and values, values of part of a day, and values changed by hand. */
function Notes(p: { report: ProductionReport }): React.JSX.Element {
  const t = useT();
  const r = p.report;
  const named = r.seriesColumns.length > 0;
  const counts = { shown: formatCount(r.notes.length), count: formatCount(r.noteCount) };
  return (
    <>
      <h4 className="tw-prop-subtitle">{t('Notes ({count})', { count: counts.count })}</h4>
      {r.noteCount === 0 && (
        <p className="tw-muted">
          {t('No row or value is missing, none is of part of a day, and none was changed by hand.')}
        </p>
      )}
      {r.noteCount > r.notes.length && (
        <p className="tw-hint">
          {r.noteCount > MAX_REPORT_NOTES
            ? t('The first {shown} of {count} are listed.', counts)
            : t('The first {shown} of {count} are listed; the workbook has them all.', counts)}
        </p>
      )}
      {r.noteCount > 0 && (
        <Scroller label={t('Table of the notes')}>
          <table className="tw-table" data-testid={TID.reportNotes} aria-label={t('Notes')}>
            <thead>
              <tr>
                {named && <th scope="col">{r.seriesColumns.map((c) => c.name).join(', ')}</th>}
                <th scope="col">{t('Value')}</th>
                <th scope="col">{t('Days')}</th>
                <th scope="col">{t('Note')}</th>
              </tr>
            </thead>
            <tbody>
              {r.notes.map((n, i) => (
                <tr key={i} data-kind={n.kind}>
                  {named && (
                    <td className="tw-report-name">
                      {n.series === null ? t('All series') : n.series.map((v) => seriesCell(v, t)).join(', ')}
                    </td>
                  )}
                  <td>{n.column ?? ''}</td>
                  <td className="tw-report-name">{noteDays(n, t)}</td>
                  <td>{engineText(n.note, n.noteText, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroller>
      )}
    </>
  );
}
