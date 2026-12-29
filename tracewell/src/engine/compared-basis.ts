/**
 * Whether two sides' energies and calorific values are on one basis (FR-CNV-03, SAD decision D-55).
 * What a gas gives depends on the reference temperature it is taken to burn at, by about 0.1 % between
 * 15 °C and 25 °C (ISO 6976:2016, table 3), as much as the ship's and the shore's figures of the cargo
 * in NBSIR 85-3028 differ by. Units do not say it, so two values at different temperatures are refused
 * where both are known, and the summary says so where one is not. The native engine
 * (compared_basis.rs) follows the same rules, with the same messages.
 */
import { EngineError, referenceTemperatureText, tx, type Msg, type QuantityKind } from '@tw/model';
import type { View } from '@tw/table';
import { getUnit } from '@tw/units';
import { pairText, type CheckedPair, type SideColumn } from './compared-values';
import { conventionsOf } from './reducer';
import type { DatasetState, ProjectState } from './state';
import { workingView } from './views';

const CALORIFIC: ReadonlySet<QuantityKind> = new Set([
  'calorific_mass',
  'calorific_volume',
  'calorific_std_volume',
  'calorific_molar',
]);

/** The combustion reference temperature of a column's values, and whether a gas or LNG step made them. */
interface Burned {
  at: number | null;
  ofGas: boolean;
}

/**
 * At which reference temperature a column's values burn, as far as the project says: that of the step
 * that calculated them, else the one the dataset works to. A joined column is another dataset's, whose
 * conventions may be others, so nothing says it.
 */
function burnedAt(state: ProjectState, ds: DatasetState, view: View, column: SideColumn): Burned {
  const working = workingView(ds);
  let from = view.columnSchema(column.id).derivedFrom;
  while (from !== undefined) {
    const { step: id, column: source } = from;
    const step = ds.steps.find((s) => s.id === id);
    if (step?.kind === 'gas_properties' || step?.kind === 'lng_energy') {
      return { at: step.combustionTemperature, ofGas: true };
    }
    if (step?.kind === 'join') return { at: null, ofGas: false };
    // A converted column and a resampled one hold their source's values.
    if (step?.kind !== 'convert_unit' && step?.kind !== 'resample') break;
    from = working.columnSchema(source).derivedFrom;
  }
  return { at: conventionsOf(state, ds).combustionTemperature, ofGas: false };
}

/**
 * What the summary says of the pairs' reference temperatures, one line for each pair of energies or
 * calorific values, or null for a pair it does not concern: every pair where no gas is compared, as
 * an energy may be electricity. Refused where the two sides of a pair are known to differ.
 */
export function combustionLines(
  state: ProjectState,
  left: { ds: DatasetState; view: View },
  right: { ds: DatasetState; view: View },
  pairs: readonly CheckedPair[],
): (Msg | null)[] {
  const read = pairs.map((p) => {
    const quantity = p.right.unit === null ? undefined : getUnit(p.right.unit)?.quantity;
    const calorific = quantity !== undefined && CALORIFIC.has(quantity);
    if (!calorific && quantity !== 'energy' && quantity !== 'energy_rate') return null;
    const [l, r] = [burnedAt(state, left.ds, left.view, p.left), burnedAt(state, right.ds, right.view, p.right)];
    const name = pairText({ left: p.left.name, right: p.right.name });
    if (l.at !== null && r.at !== null && l.at !== r.at) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`${name} is at a combustion reference temperature of ${referenceTemperatureText(l.at)} on the left and of ${referenceTemperatureText(r.at)} on the right, so the values cannot be compared.`,
        tx`Calculate one side's from the composition at the other's temperature, and compare those, or leave this value out.`,
      );
    }
    return { name, left: l.at, right: r.at, ofGas: calorific || l.ofGas || r.ofGas };
  });
  const gas = read.some((p) => p?.ofGas === true);
  return read.map((p) => {
    if (p === null || !gas) return null;
    if (p.left === null && p.right === null) {
      return tx`${p.name}: neither side states the combustion reference temperature; 15 °C instead of 25 °C alone gives about 0.1% more.`;
    }
    if (p.left === null) {
      return tx`${p.name}: the combustion reference temperature is ${referenceTemperatureText(p.right as number)} on the right and not stated on the left; 15 °C instead of 25 °C alone gives about 0.1% more.`;
    }
    if (p.right === null) {
      return tx`${p.name}: the combustion reference temperature is ${referenceTemperatureText(p.left)} on the left and not stated on the right; 15 °C instead of 25 °C alone gives about 0.1% more.`;
    }
    return tx`${p.name}: the combustion reference temperature is ${referenceTemperatureText(p.left)} on both sides.`;
  });
}
