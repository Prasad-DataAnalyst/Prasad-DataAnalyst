/**
 * The Methane › Reconciliation settings… form (FR-MET-04 to FR-MET-07, SAD decision D-36): the
 * fields as the dialog holds them, what a project without settings starts from, and the settings
 * the fields make. The engines check the settings and say what is wrong.
 */
import type { ReconciliationSettings } from '@tw/model';

/** The dialog's fields, as text. */
export interface ReconciliationFields {
  from: string;
  to: string;
  inventoryUncertainty: string;
  iterations: string;
  seed: string;
}

/** The uncertainty, plus or minus percent, of an inventory rate whose row states none, at first. */
export const DEFAULT_INVENTORY_UNCERTAINTY = 30;
export const DEFAULT_ITERATIONS = 10_000;
export const DEFAULT_SEED = 1;

/**
 * The fields of a project's settings. A project without settings starts from the last whole
 * calendar year before today (YYYY-MM-DD), the usual reporting period, and the defaults.
 */
export function reconciliationFields(current: ReconciliationSettings | null, today: string): ReconciliationFields {
  if (current !== null) {
    return {
      from: current.from,
      to: current.to,
      inventoryUncertainty: String(current.inventoryUncertainty),
      iterations: String(current.iterations),
      seed: String(current.seed),
    };
  }
  const year = String(Number(today.slice(0, 4)) - 1).padStart(4, '0');
  return {
    from: `${year}-01-01`,
    to: `${year}-12-31`,
    inventoryUncertainty: String(DEFAULT_INVENTORY_UNCERTAINTY),
    iterations: String(DEFAULT_ITERATIONS),
    seed: String(DEFAULT_SEED),
  };
}

/** A number as typed; empty or unreadable is not a number, which the engine then explains. */
function typedNumber(text: string): number {
  return text.trim() === '' ? Number.NaN : Number(text.trim());
}

/** The settings the fields state, sent as they are for the engine to check. */
export function settingsFromFields(f: ReconciliationFields): ReconciliationSettings {
  return {
    from: f.from,
    to: f.to,
    inventoryUncertainty: typedNumber(f.inventoryUncertainty),
    iterations: typedNumber(f.iterations),
    seed: typedNumber(f.seed),
  };
}

/** Whether two settings are the same; none and some never are. */
export function sameSettings(a: ReconciliationSettings, b: ReconciliationSettings | null): boolean {
  return (
    b !== null &&
    a.from === b.from &&
    a.to === b.to &&
    a.inventoryUncertainty === b.inventoryUncertainty &&
    a.iterations === b.iterations &&
    a.seed === b.seed
  );
}
