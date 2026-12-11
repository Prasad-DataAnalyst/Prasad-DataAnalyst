/**
 * The investigation form of Methane › Reconcile (FR-MET-09, SAD decision D-37): the fields as the
 * dialog holds them, and the investigation they state. The engines check it and say what is wrong.
 */
import type { Investigation, InvestigationCause } from '@tw/model';

/** The dialog's fields, as text; the cause is empty until one is chosen. */
export interface InvestigationFields {
  cause: InvestigationCause | '';
  explanation: string;
  adjustment: string;
  uncertainty: string;
}

/** The fields of a site's investigation, or empty ones for a site without one. */
export function investigationFields(current: Investigation | null): InvestigationFields {
  if (current === null) return { cause: '', explanation: '', adjustment: '', uncertainty: '' };
  return {
    cause: current.cause,
    explanation: current.explanation,
    adjustment: String(current.adjustment),
    uncertainty: current.uncertainty === null ? '' : String(current.uncertainty),
  };
}

/**
 * A number as typed. What is not a finite number is sent as it was typed, so that the engine says
 * what is wrong with it: a number that is not finite cannot be sent to the desktop engine at all.
 */
function typedNumber(text: string): number {
  const n = Number(text.trim());
  return Number.isFinite(n) ? n : (text.trim() as unknown as number);
}

/**
 * The investigation the fields state, for site `site`. An empty adjustment is none, which is 0, and
 * an empty uncertainty states none. The cause is chosen before the dialog sends it.
 */
export function investigationFromFields(site: string, f: InvestigationFields): Investigation {
  return {
    site,
    cause: f.cause as InvestigationCause,
    explanation: f.explanation,
    adjustment: f.adjustment.trim() === '' ? 0 : typedNumber(f.adjustment),
    uncertainty: f.uncertainty.trim() === '' ? null : typedNumber(f.uncertainty),
  };
}

/** Whether an investigation is the one recorded, as the engine would record it; none never is. */
export function sameInvestigation(a: Investigation, b: Investigation | null): boolean {
  return (
    b !== null &&
    a.site.trim() === b.site &&
    a.cause === b.cause &&
    a.explanation.trim() === b.explanation &&
    a.adjustment === b.adjustment &&
    a.uncertainty === b.uncertainty
  );
}
