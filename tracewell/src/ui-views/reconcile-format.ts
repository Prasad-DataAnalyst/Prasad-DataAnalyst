/**
 * How Methane › Reconcile writes its figures (SAD decision D-36), shared by its tables and its gap
 * chart: rates and ratios to three significant digits and hours to the tenth, as the language in
 * use writes numbers.
 */
import type {
  Agreement,
  Estimate,
  Investigation,
  InvestigationCause,
  InvestigationTrigger,
  RowNote,
  SkipReason,
} from '@tw/model';
import { currentLocale, msg, type Translate } from '@tw/ui-shell';

export const AGREEMENT_TEXT: Readonly<Record<Agreement, string>> = {
  agree: msg('Agree within the range'),
  higher: msg('Measured higher'),
  lower: msg('Measured lower'),
};

/** Why rows were left out. */
export const SKIP_TEXT: Readonly<Record<SkipReason, string>> = {
  'no-site': msg('no site'),
  ambiguous: msg('no site, and ambiguous: candidates at two or more sites count'),
  unattributed: msg('no site, and no candidate near or upwind to attribute it to'),
  'not-placed': msg('no site, and no position to attribute it by'),
  'no-time': msg('no time'),
  'outside-period': msg('outside the period'),
  'no-rate': msg('no rate'),
  'rate-out-of-range': msg('a rate below zero or above 1,000,000,000 kg/h'),
  'no-threshold': msg('a non-detect by a technology with no detection threshold'),
  'no-hours': msg('no operating hours'),
  'hours-out-of-range': msg('operating hours below zero or above the period’s'),
  'no-equipment': msg('no equipment named'),
  'same-time': msg('another reading at the same time'),
};

/** What was assumed of rows counted. */
export const NOTE_TEXT: Readonly<Record<RowNote, string>> = {
  attributed: msg('no site named, so the one its position and the wind attribute it to'),
  'default-uncertainty': msg('no uncertainty stated, so the settings’ one'),
  'invalid-uncertainty': msg('an uncertainty that is not 0 to 1000%, so the default'),
  'no-uncertainty': msg('no uncertainty, stated or the technology’s, so no spread'),
};

/** What an investigation found had caused a site's gap (FR-MET-09). */
export const CAUSE_TEXT: Readonly<Record<InvestigationCause, string>> = {
  'missing-source': msg('A source the inventory lacks'),
  'inventory-rate': msg('An inventory rate or factor that is wrong'),
  intermittent: msg('An intermittent or abnormal event'),
  measurement: msg('A measurement that is wrong or not representative'),
  attribution: msg('Emissions attributed to the wrong site'),
  other: msg('Another cause'),
};

/** Why a site calls for an investigation (FR-MET-09, FR-MET-13). */
export const TRIGGER_TEXT: Readonly<Record<InvestigationTrigger, string>> = {
  'measured-higher': msg('measured higher'),
  'measured-lower': msg('measured lower'),
  'not-in-inventory': msg('emitting, not in the inventory'),
  screening: msg('detected by screening'),
};

/** A rate or a ratio to three significant digits, as the locale writes it. */
export function figure(n: number): string {
  return new Intl.NumberFormat(currentLocale().formats, { maximumSignificantDigits: 3 }).format(n);
}

/** Hours to the tenth, as the locale writes them: a site's hours are read as recorded. */
export function hoursFigure(n: number): string {
  return tenthFigure(n);
}

/** Metres and degrees to the tenth, as the locale writes them. */
export function tenthFigure(n: number): string {
  return new Intl.NumberFormat(currentLocale().formats, { maximumFractionDigits: 1 }).format(n);
}

/** A rate and its 95% range in kg/h, as one phrase. */
export function estimateText(e: Estimate, t: Translate): string {
  return t('{value} kg/h ({low} to {high})', { value: figure(e.value), low: figure(e.low), high: figure(e.high) });
}

/** An investigation's adjustment in kg/h, signed as the locale signs numbers, with its uncertainty when it states one. */
export function adjustmentText(i: Pick<Investigation, 'adjustment' | 'uncertainty'>, t: Translate): string {
  if (i.adjustment === 0) return t('none');
  const rate = new Intl.NumberFormat(currentLocale().formats, {
    maximumSignificantDigits: 3,
    signDisplay: 'exceptZero',
  }).format(i.adjustment);
  return i.uncertainty === null
    ? t('{rate} kg/h', { rate })
    : t('{rate} kg/h ± {uncertainty}%', { rate, uncertainty: figure(i.uncertainty) });
}
