// Public entry point of the emissions module (R3, SAD decision D-57), imported elsewhere as
// '@tw/emissions': what ships' fuels give off and global warming potentials, each as its source
// states it, and the gases of a mass of fuel.
export type { EmissionFactorData } from './data';
export { EMISSION_FACTORS, EMISSION_FACTORS_RELEASE, emissionTable, marineFuel, potentialSet } from './data';
export type { GasMasses, Potentials } from './fuels';
export { co2Equivalent, gasesOfFuel } from './fuels';
export { listEmissionFactors } from './list';
