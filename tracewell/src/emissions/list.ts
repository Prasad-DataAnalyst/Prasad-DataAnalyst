/** The fuels, tables of factors and warming potentials that a step may name, and their sources (listEmissionFactors). */
import type { EmissionFactorList } from '@tw/model';
import { EMISSION_FACTORS, EMISSION_FACTORS_RELEASE } from './data';

export function listEmissionFactors(): EmissionFactorList {
  const { basis, sources, fuels, tables, potentials } = EMISSION_FACTORS;
  return {
    ...EMISSION_FACTORS_RELEASE,
    basis,
    sources: [...sources],
    fuels: fuels.map((f) => ({ ...f })),
    tables: tables.map((t) => ({ ...t, factors: structuredClone(t.factors) })),
    potentials: potentials.map((p) => ({ ...p })),
  };
}
