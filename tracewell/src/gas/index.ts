// Public entry point of the gas module (R3, SAD decision D-53), imported elsewhere as '@tw/gas':
// the component data of ISO 6976:2016 and the properties of a gas calculated from its composition.
export type { GasComponent, GasData } from './data';
export { GAS_DATA, GAS_DATA_RELEASE, listGasComponents } from './data';
export type { GasRow } from './properties';
export { GasCalculator, LEAST_COMPRESSION_FACTOR } from './properties';
