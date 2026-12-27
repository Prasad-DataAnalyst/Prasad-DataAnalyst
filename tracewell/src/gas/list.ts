/** What a gas step and an LNG step may name, and the data they are calculated from (listGasComponents). */
import type { GasComponentList } from '@tw/model';
import { GAS_DATA, GAS_DATA_RELEASE } from './data';
import { LNG_COMPONENTS } from './lng';
import { LNG_DATA, LNG_DATA_RELEASE } from './lng-data';

export function listGasComponents(): GasComponentList {
  const { temperature, molarMass, ...shares } = LNG_DATA.limits;
  return {
    ...GAS_DATA_RELEASE,
    standard: GAS_DATA.standard,
    basis: GAS_DATA.basis,
    sources: [...GAS_DATA.sources],
    components: GAS_DATA.components.map(({ id, name, formula, aliases }) => ({
      id,
      name,
      formula,
      aliases: [...aliases],
    })),
    lng: {
      ...LNG_DATA_RELEASE,
      standard: LNG_DATA.standard,
      method: LNG_DATA.method,
      basis: LNG_DATA.basis,
      sources: [...LNG_DATA.sources],
      components: LNG_COMPONENTS.map(({ id, as }) => ({ id, as })),
      limits: { temperature: { ...temperature }, ...shares, molarMass: { ...molarMass } },
    },
  };
}
