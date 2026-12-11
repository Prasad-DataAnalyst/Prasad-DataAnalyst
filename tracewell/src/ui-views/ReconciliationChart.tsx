/**
 * The gap chart of Methane › Reconcile (FR-MET-08, SAD decision D-36): each compared site's
 * inventory beside its measured rate on one scale, and the gap between them on another with its
 * zero line, every result a value with its 95% range; the sites ranked by gap, those most above
 * their inventory first. The inventory is a square and the measured rate a circle, so they are told
 * apart without colour, and the sites' table below is the chart's table view. Pointing at a site,
 * or moving to it with Up and Down, reads its values out; clicking it, or Enter, shows its rows.
 */
import { useId, useRef, useState } from 'react';
import type { Estimate, ReconciliationSite } from '@tw/model';
import { currentLocale, formatCount, useT } from '@tw/ui-shell';
import { numberTickText, type NumberTicks, type Range } from './chart-scale';
import { chartScales, chartSites, position, type ChartSite } from './reconcile-chart';
import { AGREEMENT_TEXT, estimateText } from './reconcile-format';
import { TID } from './testids';

/** A site's row and the axes' height, in CSS pixels. */
const ROW = 28;
const AXIS = 18;

type Kind = 'inventory' | 'measured' | 'gap';

/** A result's mark at its value and the line of its 95% range. */
function Interval(p: { e: Estimate; domain: Range; y: number; kind: Kind }): React.JSX.Element {
  const [lo, hi, at] = [position(p.e.low, p.domain), position(p.e.high, p.domain), position(p.e.value, p.domain)];
  return (
    <g className={`tw-gapchart-${p.kind}`}>
      <line className="tw-gapchart-range" x1={`${lo}%`} x2={`${hi}%`} y1={p.y} y2={p.y} />
      {p.kind === 'inventory' ? (
        <rect className="tw-gapchart-mark" x={`${at}%`} y={p.y - 4} width={8} height={8} transform="translate(-4 0)" />
      ) : (
        <circle className="tw-gapchart-mark" cx={`${at}%`} cy={p.y} r={4} />
      )}
    </g>
  );
}

function Gridlines(p: { scale: NumberTicks; zero?: boolean }): React.JSX.Element {
  return (
    <>
      {p.scale.ticks.map((v) => {
        const x = `${position(v, p.scale.domain)}%`;
        return <line key={v} className="tw-gapchart-grid" x1={x} x2={x} y1={0} y2={ROW} />;
      })}
      {p.zero === true && (
        <line
          className="tw-gapchart-zero"
          x1={`${position(0, p.scale.domain)}%`}
          x2={`${position(0, p.scale.domain)}%`}
          y1={0}
          y2={ROW}
        />
      )}
    </>
  );
}

function Axis(p: { scale: NumberTicks }): React.JSX.Element {
  const locale = currentLocale().formats;
  return (
    <svg className="tw-gapchart-axis" height={AXIS} aria-hidden="true" focusable="false">
      {p.scale.ticks.map((v) => (
        <text key={v} x={`${position(v, p.scale.domain)}%`} y={13}>
          {numberTickText(v, p.scale.step, locale)}
        </text>
      ))}
    </svg>
  );
}

/** A legend key: the mark and its range line, drawn as in the chart. */
function Key(p: { kind: Kind; label: string }): React.JSX.Element {
  return (
    <li>
      <svg width={28} height={12} aria-hidden="true" focusable="false">
        <Interval e={{ value: 0.5, low: 0, high: 1 }} domain={[-0.15, 1.15]} y={6} kind={p.kind} />
      </svg>
      {p.label}
    </li>
  );
}

export function GapChart(p: {
  sites: readonly ReconciliationSite[];
  /** The site whose rows are shown, and how to show a site's rows. */
  picked: string | null;
  onPick: (site: string) => void;
}): React.JSX.Element {
  const t = useT();
  const readout = useId();
  const { shown, compared } = chartSites(p.sites);
  const { rates, gaps } = chartScales(shown);
  const [active, setActive] = useState<{ site: string; keyboard: boolean } | null>(null);
  const rows = useRef<(HTMLDivElement | null)[]>([]);
  const index = active === null ? -1 : shown.findIndex((s) => s.site === active.site);
  const current: ChartSite | undefined = shown[index];

  const move = (to: number) => {
    const s = shown[to];
    if (s === undefined) return;
    setActive({ site: s.site, keyboard: true });
    rows.current[to]?.scrollIntoView({ block: 'nearest' });
  };
  const onKey = (e: React.KeyboardEvent) => {
    const last = shown.length - 1;
    if (e.key === 'ArrowDown') move(index < 0 ? 0 : Math.min(last, index + 1));
    else if (e.key === 'ArrowUp') move(index < 0 ? 0 : Math.max(0, index - 1));
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(last);
    else if ((e.key === 'Enter' || e.key === ' ') && current !== undefined) p.onPick(current.site);
    else return;
    e.preventDefault();
  };

  return (
    <section aria-label={t('Gap chart')} data-testid={TID.reconcileChart}>
      <h3 className="tw-prop-subtitle">{t('Gap chart')}</h3>
      <p className="tw-hint">
        {shown.length < compared
          ? t(
              'The {shown} sites with the largest gaps, of {count} compared, ranked by gap; the table of the sites lists them all.',
              { shown: formatCount(shown.length), count: formatCount(compared) },
            )
          : t('The compared sites, ranked by gap: measured most above the inventory first.')}
      </p>
      <ul className="tw-gapchart-legend" aria-label={t('Legend')}>
        <Key kind="inventory" label={t('Inventory')} />
        <Key kind="measured" label={t('Measured')} />
        <Key kind="gap" label={t('Gap, measured minus inventory')} />
        <li className="tw-muted">{t('Each line spans the 95% range.')}</li>
      </ul>
      <div
        className="tw-gapchart"
        role="group"
        tabIndex={0}
        aria-label={t(
          'Sites ranked by gap. Up and Down move from site to site, Home and End to the first and last, and Enter shows the rows of the site.',
        )}
        aria-describedby={readout}
        onKeyDown={onKey}
        onPointerLeave={() => setActive((a) => (a?.keyboard === true ? a : null))}
      >
        <div className="tw-gapchart-head">
          <span />
          <span>{t('Inventory and measured, kg/h')}</span>
          <span>{t('Gap, kg/h')}</span>
        </div>
        <div className="tw-gapchart-head" aria-hidden="true">
          <span />
          <Axis scale={rates} />
          <Axis scale={gaps} />
        </div>
        {shown.map((s, i) => (
          <div
            key={s.site}
            ref={(el) => {
              rows.current[i] = el;
            }}
            className="tw-gapchart-row"
            data-site={s.site}
            data-agreement={s.agreement}
            data-active={i === index ? '' : undefined}
            data-picked={s.site === p.picked ? '' : undefined}
            onPointerEnter={() => setActive({ site: s.site, keyboard: false })}
            onClick={() => p.onPick(s.site)}
          >
            <span className="tw-gapchart-site" title={s.site}>
              {s.site}
            </span>
            <svg height={ROW} aria-hidden="true" focusable="false">
              <Gridlines scale={rates} />
              <Interval e={s.inventory} domain={rates.domain} y={9} kind="inventory" />
              <Interval e={s.measured} domain={rates.domain} y={19} kind="measured" />
            </svg>
            <svg height={ROW} aria-hidden="true" focusable="false">
              <Gridlines scale={gaps} zero />
              <Interval e={s.gap} domain={gaps.domain} y={14} kind="gap" />
            </svg>
          </div>
        ))}
      </div>
      <p id={readout} className="tw-gapchart-readout" aria-live="polite" data-testid={TID.reconcileReadout}>
        {current === undefined
          ? t(
              'Point at a site, or move to one with Up and Down, to read its values; click it, or press Enter, for its rows.',
            )
          : t('{site}: inventory {inventory}, measured {measured}, gap {gap}. {agreement}.', {
              site: current.site,
              inventory: estimateText(current.inventory, t),
              measured: estimateText(current.measured, t),
              gap: estimateText(current.gap, t),
              agreement: t(AGREEMENT_TEXT[current.agreement]),
            })}
      </p>
    </section>
  );
}
