/**
 * The conventions a step works by against those its dataset works to (FR-CNV-03): the reference
 * temperatures of a gas-properties step (SAD decision D-53) and of an LNG step, and the unit of an
 * LNG step's energies (D-54). The native engine (step_conventions.rs) follows the same rules, with
 * the same messages.
 */
import { referenceTemperatureText, tx, type Conventions, type StepInput } from '@tw/model';
import { invalid } from './gas';

/** The first convention that a step and its dataset differ in: which, the step's and the dataset's, as text. */
export interface ConventionClash {
  what: 'combustion' | 'metering' | 'energy';
  step: string;
  convention: string;
}

function temperatures(
  combustion: number,
  metering: number | null,
  { combustionTemperature: burned, meteringTemperature: metered }: Conventions,
): ConventionClash | null {
  const clash = (what: 'combustion' | 'metering', step: number, convention: number) => ({
    what,
    step: referenceTemperatureText(step),
    convention: referenceTemperatureText(convention),
  });
  if (burned !== null && burned !== combustion) return clash('combustion', combustion, burned);
  if (metered !== null && metering !== null && metered !== metering) return clash('metering', metering, metered);
  return null;
}

/** The first convention that the step has otherwise than the conventions set it; null for none. */
export function conventionClash(s: StepInput, conventions: Conventions): ConventionClash | null {
  if (s.kind === 'gas_properties') return temperatures(s.combustionTemperature, s.meteringTemperature, conventions);
  if (s.kind !== 'lng_energy') return null;
  // A volume of gas is metered only where the energy of the displaced gas is calculated.
  const metering = s.vapour !== undefined && 'temperature' in s.vapour ? s.vapour.meteringTemperature : null;
  const clash = temperatures(s.combustionTemperature, metering, conventions);
  if (clash !== null) return clash;
  const { energyUnit } = conventions;
  // Cargoes are traded in MWh where the convention says kWh: the same unit, a thousand to one.
  const unit = s.energyUnit === 'MWh' ? 'kWh' : s.energyUnit;
  return energyUnit === null || energyUnit === unit
    ? null
    : { what: 'energy', step: s.energyUnit, convention: energyUnit };
}

/** Refuses a step that works by other conventions than its dataset (FR-CNV-03). */
export function requireConventions(s: StepInput, conventions: Conventions): void {
  const clash = conventionClash(s, conventions);
  if (clash === null) return;
  const { what, step, convention } = clash;
  throw invalid(
    what === 'combustion'
      ? tx`The dataset works to a combustion reference temperature of ${convention}, and this step has ${step}.`
      : what === 'metering'
        ? tx`The dataset works to a metering reference temperature of ${convention}, and this step has ${step}.`
        : tx`The dataset works to energies in ${convention}, and this step gives them in ${step}.`,
    tx`Choose ${convention}, or change the conventions the dataset works to first.`,
  );
}
