/**
 * What the investigations table of Methane › Reconcile lists (FR-MET-09, FR-MET-13, SAD decision
 * D-37): each site of the reconciliation that calls for an investigation or has one, in the
 * reconciliation's order, then the investigations of sites it does not list.
 */
import {
  investigationTriggers,
  type Investigation,
  type InvestigationTrigger,
  type Reconciliation,
  type ReconciliationSite,
} from '@tw/model';

export interface InvestigationLine {
  site: string;
  /** The site's results, or null for a site the reconciliation does not list. */
  result: ReconciliationSite | null;
  /** Why the site calls for an investigation; none when it does not. */
  triggers: InvestigationTrigger[];
  investigation: Investigation | null;
}

export interface InvestigationLines {
  lines: InvestigationLine[];
  /** The sites that call for an investigation. */
  called: number;
  /** Those of them with one recorded. */
  explained: number;
}

export function investigationLines(r: Reconciliation, investigations: readonly Investigation[]): InvestigationLines {
  const bySite = new Map(investigations.map((i) => [i.site, i]));
  const lines: InvestigationLine[] = [];
  let called = 0;
  let explained = 0;
  for (const s of r.sites) {
    const triggers = investigationTriggers(s);
    const investigation = bySite.get(s.site) ?? null;
    bySite.delete(s.site);
    if (triggers.length > 0) {
      called++;
      if (investigation !== null) explained++;
    }
    if (triggers.length > 0 || investigation !== null) lines.push({ site: s.site, result: s, triggers, investigation });
  }
  for (const i of bySite.values()) lines.push({ site: i.site, result: null, triggers: [], investigation: i });
  return { lines, called, explained };
}
