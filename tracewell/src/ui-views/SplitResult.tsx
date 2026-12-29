/**
 * Where the difference of a value comes from (SAD decision D-55): how much of it each of its factors
 * makes, such as the volume, the density and the calorific value of an LNG cargo's energy, and what
 * lies beyond them, over all rows, by each key column, and for each difference listed.
 */
import type { ComparedGroups, Comparison, ComparisonDifference, SplitFigure, SplitTally, UnitInfo } from '@tw/model';
import { formatCount, t, useT } from '@tw/ui-shell';
import { Scroller } from './common';
import {
  basisText,
  cellText,
  decimalsOf,
  differenceBars,
  differenceFigure,
  keyName,
  largestPart,
  pairName,
  partsAndRest,
  percentFigure,
  valueFigure,
  type Bar,
} from './compare-format';
import { TID } from './testids';

/** A percentage with its bar on the table's scale; the bar says nothing that the figure does not. */
export function PercentBar(p: { percent: number | null; bar: Bar | null; largest?: boolean }): React.JSX.Element {
  const figure = percentFigure(p.percent);
  return (
    <span className="tw-compare-percent">
      <svg className="tw-compare-bar" aria-hidden="true" focusable="false">
        {p.bar !== null && <rect x={`${p.bar.from}%`} y={3} width={`${p.bar.width}%`} height={8} rx={2} />}
        <line x1="50%" x2="50%" y1={0} y2={14} />
      </svg>
      <span>{p.largest === true ? <strong>{figure}</strong> : figure}</span>
    </span>
  );
}

/** The value a comparison splits and its factors, by the left's names, as the summary writes them. */
function useSplit(r: Comparison) {
  const [of, by] = [r.split === null ? undefined : r.values[r.split.of], r.split?.by ?? []];
  const factors = by.map((i) => r.values[i]?.left ?? '');
  return of === undefined || r.split === null ? null : { of, factors, all: r.split.all };
}

const decimalsOfSplits = (splits: readonly SplitTally[]) =>
  decimalsOf(splits.flatMap((s) => [s.value.left, s.value.right, s.product.left, s.product.right]));

/** The split of all rows together, as a sum: the product by its factors, what lies beyond it, and the value. */
export function SplitTable(p: { result: Comparison; units: readonly UnitInfo[] }): React.JSX.Element | null {
  const t = useT();
  const { result: r, units } = p;
  const split = useSplit(r);
  if (split === null) return null;
  const { of, factors, all } = split;
  const title = t('Where the difference of {value} comes from', { value: pairName(of, t) });
  const [decimals, largest] = [decimalsOfSplits([all]), largestPart(all)];
  const quantities = (r.split?.by ?? []).map((i) => units.find((u) => u.code === r.values[i]?.unit)?.quantity);
  const lines: {
    name: React.ReactNode;
    figure: Partial<SplitFigure> | undefined;
    part?: boolean;
    largest?: boolean;
  }[] = [
    { name: factors.join(' × '), figure: all.product },
    ...factors.map((factor, i) => ({
      name: t('from {factor}', { factor }),
      figure: all.parts[i],
      part: true,
      largest: i === largest,
    })),
    { name: t('Beyond these factors'), figure: all.rest, largest: largest === factors.length },
    {
      name: (
        <>
          {pairName(of, t)}
          <span className="tw-compare-note">
            {t('{basis}, {count, plural, one {# row split} other {# rows split}}', {
              basis: basisText(of, t),
              count: all.rows,
            })}
          </span>
        </>
      ),
      figure: all.value,
    },
  ];
  return (
    <>
      <h3 className="tw-prop-subtitle">{title}</h3>
      <Scroller label={t('Table of what the difference comes from')}>
        <table className="tw-table" data-testid={TID.compareSplitAll} aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{t('Made of')}</th>
              {[t('Left'), t('Right'), t('Difference'), t('% of the right')].map((head) => (
                <th key={head} scope="col" className="tw-num">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map(({ name, figure: f, part = false, largest: marked }, i) => {
              const cells = [
                part ? '' : valueFigure(f?.left ?? null, decimals),
                part ? '' : valueFigure(f?.right ?? null, decimals),
                differenceFigure(f?.difference ?? null, all.value.right, decimals),
                percentFigure(f?.percent ?? null),
              ];
              return (
                <tr key={i}>
                  <th scope="row" className={part ? 'tw-compare-part' : 'tw-compare-pair'}>
                    {name}
                  </th>
                  {cells.map((text, n) => (
                    <td key={n} className="tw-num">
                      {marked === true && n > 1 ? <strong>{text}</strong> : text}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </Scroller>
      <p className="tw-hint">
        {t(
          "A factor's part is what the product changes by as that factor goes from the right's value to the left's, averaged over every order the factors can change in, so the parts add up to the whole. What lies beyond these factors is in the value alone, such as gas taken off on one side only, or a slip in its arithmetic.",
        )}
        {quantities.includes('volume') && quantities.includes('density') && (
          <>
            {' '}
            {t(
              'Parts of a volume and a density that cancel point to two temperatures: the same mass takes more room at a lower density when it is warmer.',
            )}
          </>
        )}
      </p>
    </>
  );
}

/** The split by the values of a key column, every part drawn on one scale, the largest in a row beyond its tolerance marked. */
export function SplitGroupTable(p: {
  result: Comparison;
  groups: ComparedGroups;
  index: number;
}): React.JSX.Element | null {
  const t = useT();
  const { result: r, groups: g } = p;
  const split = useSplit(r);
  if (split === null || r.split === null) return null;
  const { of } = r.split;
  const rows = g.groups.flatMap((x) =>
    x.split === null ? [] : [{ of: x.value, tally: x.values[of], split: x.split }],
  );
  const figures = rows.map((x) => [x.split.value, ...partsAndRest(x.split)]);
  const bars = differenceBars(figures.flatMap((cells) => cells.map((f) => f.percent)));
  const decimals = decimalsOfSplits(rows.map((x) => x.split));
  const [value, column] = [pairName(split.of, t), keyName(g.key)];
  const title = t('Where the difference of {value} comes from, by {column}', { value, column });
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
      <Scroller label={t('Table of what the difference comes from, by {column}', { column })}>
        <table className="tw-table tw-compare-parts" data-testid={TID.compareSplitGroups(p.index)} aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{column}</th>
              {[t('Difference'), ...split.factors, t('Beyond these factors')].map((head, i) => (
                <th key={i} scope="col" className="tw-num">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((x, i) => {
              const beyond = x.tally !== undefined && x.tally.agree < x.tally.compared;
              const cells = figures[i] ?? [];
              const largest = largestPart(x.split) + 1;
              return (
                <tr key={i}>
                  <th scope="row" className="tw-compare-name">
                    {x.of === null ? t('none') : cellText(x.of)}
                    {x.split.lacking > 0 && (
                      <span className="tw-compare-note">
                        {t('{count, plural, one {# row lacks} other {# rows lack}} a factor', {
                          count: x.split.lacking,
                        })}
                      </span>
                    )}
                  </th>
                  {cells.map((f, n) => {
                    const marked = beyond && (n === 0 || n === largest);
                    return (
                      <td key={n} className="tw-num" data-beyond={marked ? '' : undefined}>
                        <PercentBar
                          percent={f.percent}
                          bar={bars[i * cells.length + n] ?? null}
                          largest={marked && n > 0}
                        />
                        {f.difference !== null && (
                          <span className="tw-compare-note">
                            {differenceFigure(f.difference, x.split.value.right, decimals)}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** What a listed difference is made of, each part as a percentage of the right's value; null for one not split. */
export function splitText(d: ComparisonDifference, r: Comparison): string | null {
  if (d.split === null || r.split === null || typeof d.right !== 'number') return null;
  const right = d.right;
  const share = (v: number | null) =>
    right === 0 || v === null ? differenceFigure(v, 0, 0) : percentFigure((v * 100) / Math.abs(right));
  const names = [...r.split.by.map((i) => r.values[i]?.left ?? ''), t('beyond them')];
  return names
    .map((name, i) => `${name} ${share([...(d.split?.parts ?? []), d.split?.rest ?? null][i] ?? null)}`)
    .join(' · ');
}
