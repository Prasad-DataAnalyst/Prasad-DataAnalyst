/**
 * What a comparison found (FR-AUD-05, SAD decisions D-19, D-51 and D-55): the summary, the columns or
 * the values compared, where the difference of one comes from, both by each key column, such as by day
 * and by meter, and the differences.
 */
import { useState } from 'react';
import type { ComparedGroups, ComparedValue, Comparison, ComparisonDifference, UnitInfo, ValueTally } from '@tw/model';
import { engineText, formatCount, useT, type Translate } from '@tw/ui-shell';
import { Scroller, TYPE_TEXT } from './common';
import {
  agreeText,
  basisText,
  cellText,
  decimalsOf,
  decimalsOfTallies,
  differenceBars,
  differenceFigure,
  keyName,
  oneSided,
  pairName,
  percentFigure,
  valueFigure,
  type Bar,
} from './compare-format';
import { PercentBar, SplitGroupTable, SplitTable, splitText } from './SplitResult';
import { TID } from './testids';

export function ComparisonResult(p: { result: Comparison; units: readonly UnitInfo[] }): React.JSX.Element {
  const t = useT();
  const r = p.result;
  const side = (s: Comparison['left']) => {
    const stage = s.stage === 'working' ? t('working data') : t('output');
    const what =
      s.period === null
        ? stage
        : t('{stage}, {from} to before {to}', {
            stage,
            from: s.period.from.slice(0, 10),
            to: s.period.to.slice(0, 10),
          });
    const count = r.totals
      ? t('{count, plural, one {# group} other {# groups}}', { count: s.rows })
      : t('{count, plural, one {# row} other {# rows}}', { count: s.rows });
    return t('{dataset} ({what}): {count}', { dataset: s.name, what, count });
  };
  return (
    <section className="tw-compare-result" aria-label={t('Comparison')}>
      <p className="tw-muted">{t('Left: {left}. Right: {right}.', { left: side(r.left), right: side(r.right) })}</p>
      <ul className="tw-compare-summary" data-testid={TID.compareSummary}>
        {r.summary.map((line, i) => (
          <li key={i}>{engineText(line, r.summaryText[i], t)}</li>
        ))}
      </ul>
      {r.values.length > 0 ? <ValuesCompared result={r} units={p.units} /> : <ColumnsCompared result={r} />}
      <Differences result={r} />
    </section>
  );
}

function ColumnsCompared(p: { result: Comparison }): React.JSX.Element {
  const t = useT();
  const describe = (c: Comparison['columns'][number]['left']) => {
    if (c === null) return '—';
    const type = t(TYPE_TEXT[c.type]);
    return c.unit === null ? type : `${type} · ${c.unit}`;
  };
  return (
    <>
      <h3 className="tw-prop-subtitle">{t('Columns')}</h3>
      <Scroller label={t('Table of the columns')}>
        <table className="tw-table" aria-label={t('Compared columns')}>
          <thead>
            <tr>
              <th scope="col">{t('Column')}</th>
              <th scope="col">{t('Left')}</th>
              <th scope="col">{t('Right')}</th>
              <th scope="col" className="tw-num">
                {t('Differing')}
              </th>
            </tr>
          </thead>
          <tbody>
            {p.result.columns.map((c, i) => (
              <tr key={i}>
                <td>
                  {c.left === null || c.right === null ? c.name : keyName({ left: c.left.name, right: c.right.name })}
                </td>
                <td>{describe(c.left)}</td>
                <td>{describe(c.right)}</td>
                <td className="tw-num">{formatCount(c.differing)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** The heads of the columns that tell a tally, after the one that says what it is of. */
function TallyHeads(): React.JSX.Element {
  const t = useT();
  return (
    <>
      {[
        t('Agree'),
        t('Left'),
        t('Right'),
        t('Difference'),
        t('% of the right'),
        t('Only on the left'),
        t('Only on the right'),
      ].map((head) => (
        <th key={head} scope="col" className="tw-num">
          {head}
        </th>
      ))}
    </>
  );
}

/** The cells of a tally; `bar` draws its difference beside the percentage, which says the same. */
function TallyCells(p: { tally: ValueTally; decimals: number; bar?: Bar | null }): React.JSX.Element {
  const t = useT();
  const { tally, decimals, bar } = p;
  return (
    <>
      <td className="tw-num">
        {agreeText(tally, t)}
        {tally.partial > 0 && (
          <span className="tw-compare-note">{t('{count} covered in part', { count: formatCount(tally.partial) })}</span>
        )}
      </td>
      <td className="tw-num">{valueFigure(tally.left, decimals)}</td>
      <td className="tw-num">{valueFigure(tally.right, decimals)}</td>
      <td className="tw-num">{differenceFigure(tally.difference, tally.right, decimals)}</td>
      <td className="tw-num">
        {bar === undefined ? percentFigure(tally.percent) : <PercentBar percent={tally.percent} bar={bar} />}
      </td>
      <td className="tw-num">{oneSided(tally.onlyLeft, decimals, t)}</td>
      <td className="tw-num">{oneSided(tally.onlyRight, decimals, t)}</td>
    </>
  );
}

function ValuesCompared(p: { result: Comparison; units: readonly UnitInfo[] }): React.JSX.Element {
  const t = useT();
  const { values, groups, split } = p.result;
  const splitOf = split === null ? undefined : values[split.of];
  // Null until one is picked: then where the difference comes from, or else the first value.
  const [picked, setPicked] = useState<number | 'split' | null>(null);
  const shown = picked ?? 'split';
  // A later comparison may have fewer values than the one picked in, or no split.
  const pair = shown === 'split' ? (splitOf === undefined ? 0 : shown) : values[shown] === undefined ? 0 : shown;
  return (
    <>
      <h3 className="tw-prop-subtitle">{t('Values')}</h3>
      <Scroller label={t('Table of the values')}>
        <table className="tw-table" data-testid={TID.compareValues} aria-label={t('Compared values')}>
          <thead>
            <tr>
              <th scope="col">{t('Value')}</th>
              <TallyHeads />
            </tr>
          </thead>
          <tbody>
            {values.map((v, i) => (
              <tr key={i}>
                <th scope="row" className="tw-compare-pair">
                  {pairName(v, t)}
                  <span className="tw-compare-note">{basisText(v, t)}</span>
                </th>
                <TallyCells tally={v.all} decimals={decimalsOfTallies([v.all])} />
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
      <SplitTable result={p.result} units={p.units} />
      {groups.length > 0 && values.length > 1 && (
        <label className="tw-field tw-compare-pick">
          <span>{t('Show by key')}</span>
          <select
            data-testid={TID.compareGroupValue}
            value={pair}
            onChange={(e) => {
              setPicked(e.target.value === 'split' ? 'split' : Number(e.target.value));
            }}
          >
            {splitOf !== undefined && (
              <option value="split">
                {t('Where the difference of {value} comes from', { value: pairName(splitOf, t) })}
              </option>
            )}
            {values.map((v, i) => (
              <option key={i} value={i}>
                {pairName(v, t)}
              </option>
            ))}
          </select>
        </label>
      )}
      {groups.map((g, i) =>
        pair === 'split' ? (
          <SplitGroupTable key={i} result={p.result} groups={g} index={i} />
        ) : (
          <GroupTable key={i} groups={g} index={i} value={values[pair]} pair={pair} only={values.length === 1} />
        ),
      )}
    </>
  );
}

/** One value by the values of a key column, each with its difference drawn on one scale. */
function GroupTable(p: {
  groups: ComparedGroups;
  index: number;
  value: ComparedValue | undefined;
  pair: number;
  /** Whether it is the only value compared, which then needs no naming. */
  only: boolean;
}): React.JSX.Element | null {
  const t = useT();
  const { groups: g, value } = p;
  if (value === undefined) return null;
  const rows = g.groups.flatMap((x) => {
    const tally = x.values[p.pair];
    return tally === undefined ? [] : [{ of: x.value, tally }];
  });
  const tallies = rows.map((x) => x.tally);
  const [bars, decimals] = [differenceBars(tallies.map((x) => x.percent)), decimalsOfTallies(tallies)];
  const title = p.only
    ? t('By {column}', { column: keyName(g.key) })
    : t('{value} by {column}', { value: pairName(value, t), column: keyName(g.key) });
  return (
    <>
      <h3 className="tw-prop-subtitle">{title}</h3>
      {g.count > g.groups.length && (
        <p className="tw-hint">
          {t('The first {shown} of {count} are listed.', {
            shown: formatCount(g.groups.length),
            count: formatCount(g.count),
          })}
        </p>
      )}
      <Scroller label={t('Table of the values by {column}', { column: keyName(g.key) })}>
        <table className="tw-table" data-testid={TID.compareGroups(p.index)} aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{keyName(g.key)}</th>
              <TallyHeads />
            </tr>
          </thead>
          <tbody>
            {rows.map((x, i) => (
              <tr key={i} data-beyond={x.tally.agree < x.tally.compared ? '' : undefined}>
                <th scope="row" className="tw-compare-name">
                  {x.of === null ? t('none') : cellText(x.of)}
                </th>
                <TallyCells tally={x.tally} decimals={decimals} bar={bars[i] ?? null} />
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** What a difference is: beyond the tolerance or changed, or a value or a row that one side lacks. */
function kindText(d: ComparisonDifference, t: Translate): string {
  if (d.kind === 'only_left') return t('Only on the left');
  if (d.kind === 'only_right') return t('Only on the right');
  if (d.pair === null) return t('Changed');
  if (d.right === null) return t('No value on the right');
  return d.left === null ? t('No value on the left') : t('Beyond the tolerance');
}

function Differences(p: { result: Comparison }): React.JSX.Element {
  const t = useT();
  const r = p.result;
  const byValue = r.values.length > 0;
  const number = (v: ComparisonDifference['left']) => (typeof v === 'number' ? v : null);
  const decimals = r.values.map((_, i) =>
    decimalsOf(r.differences.flatMap((d) => (d.pair === i ? [number(d.left), number(d.right)] : []))),
  );
  // The rows of a key are named by its columns, others by their place on each side.
  const rowText = (d: ComparisonDifference) =>
    [
      d.leftRow === null ? null : t('left {row}', { row: d.leftRow + 1 }),
      d.rightRow === null ? null : t('right {row}', { row: d.rightRow + 1 }),
    ]
      .filter((x) => x !== null)
      .join(' · ');
  const column = (d: ComparisonDifference) => {
    const value = d.pair === null ? undefined : r.values[d.pair];
    return value === undefined ? (d.column ?? '') : pairName(value, t);
  };
  const figures = (d: ComparisonDifference) => {
    const places = decimals[d.pair ?? 0] ?? 0;
    const value = (v: number | null) => (v === null ? '' : valueFigure(v, places));
    const [left, right] = [number(d.left), number(d.right)];
    return [
      value(left),
      value(right),
      d.difference === null ? '' : differenceFigure(d.difference, right, places),
      d.percent === null ? '' : percentFigure(d.percent),
    ];
  };
  return (
    <>
      <h3 className="tw-prop-subtitle">
        {r.truncated
          ? t('Differences ({count}, the first {listed} listed)', {
              count: r.differenceCount,
              listed: r.differences.length,
            })
          : t('Differences ({count})', { count: r.differenceCount })}
      </h3>
      <Scroller label={t('Table of the differences')}>
        <table className="tw-table" data-testid={TID.compareDifferences} aria-label={t('Differences')}>
          <thead>
            <tr>
              {r.key.length === 0 && <th scope="col">{t('Row')}</th>}
              {r.key.map((k, i) => (
                <th key={i} scope="col">
                  {keyName(k)}
                </th>
              ))}
              <th scope="col">{t('What differs')}</th>
              {!byValue && <th scope="col">{t('Column')}</th>}
              {r.values.length > 1 && <th scope="col">{t('Value')}</th>}
              {byValue ? (
                [t('Left'), t('Right'), t('Difference'), t('% of the right')].map((head) => (
                  <th key={head} scope="col" className="tw-num">
                    {head}
                  </th>
                ))
              ) : (
                <>
                  <th scope="col">{t('Left')}</th>
                  <th scope="col">{t('Right')}</th>
                </>
              )}
              <th scope="col">{t('Why')}</th>
            </tr>
          </thead>
          <tbody>
            {r.differences.map((d, i) => (
              <tr key={i} data-kind={d.kind}>
                {r.key.length === 0 && <td>{rowText(d)}</td>}
                {d.key.map((v, n) => (
                  <td key={n} className="tw-compare-name">
                    {cellText(v)}
                  </td>
                ))}
                <td className="tw-compare-name">{kindText(d, t)}</td>
                {r.values.length !== 1 && <td className={byValue ? 'tw-compare-pair' : undefined}>{column(d)}</td>}
                {byValue ? (
                  figures(d).map((figure, n) => (
                    <td key={n} className="tw-num">
                      {figure}
                    </td>
                  ))
                ) : (
                  <>
                    <td>{cellText(d.left)}</td>
                    <td>{cellText(d.right)}</td>
                  </>
                )}
                <td className={d.split === null ? undefined : 'tw-compare-why'}>
                  {d.split !== null && <div>{splitText(d, r)}</div>}
                  {d.why.map((w, n) => engineText(w, d.whyText[n], t)).join(' ')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}
