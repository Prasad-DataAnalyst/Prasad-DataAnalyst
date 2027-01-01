/**
 * Emissions statements of LNG cargoes (SAD decision D-57): for each cargo what was emitted until it
 * was delivered, by stage of the chain, by source and by gas, and what that is for each MMBtu
 * delivered. An emissions step of the dataset works the figures out; a statement adds which cargo it
 * is, who states it, where each figure comes from and what is left out. A cargo that lacks a value
 * has no statement: nothing is filled in. Both engines give the same figures, texts and documents.
 */
import {
  EMISSION_STAGES,
  type CargoGap,
  type EmissionSettings,
  type EmissionSource,
  type EmissionStage,
} from './emissions';
import type { AuditSeq, ColumnId, DatasetId, RowId, Sha256Hex, StepId } from './ids';
import { members } from './literals';

/** The most cargoes whose statements are made at once: each is a document of its own. */
export const MAX_STATEMENTS = 500;
/** The longest name of who states the emissions, in characters. */
export const MAX_STATEMENT_REPORTER = 200;

/** What a statement may say of its cargo besides its name, each read from a column. */
export type CargoDetail = 'vessel' | 'imo_number' | 'load_port' | 'loaded_on' | 'discharge_port' | 'delivered_on';

/** The details, in the order a form and a statement list them. */
export const CARGO_DETAILS = members<CargoDetail>()([
  'vessel',
  'imo_number',
  'load_port',
  'loaded_on',
  'discharge_port',
  'delivered_on',
]);

export interface StatementSettings {
  /** The emissions step of the dataset whose figures are stated. */
  step: StepId;
  /** Who states the emissions, such as a company, as the statement names them. */
  reporter: string;
  /** The column that names each cargo, such as its number. */
  cargo: ColumnId;
  /** The columns of the details that the statement gives. */
  details: Partial<Record<CargoDetail, ColumnId>>;
  /** The rows of the cargoes to state; null for every row of the output. */
  rows: RowId[] | null;
}

export interface StatementRequest {
  datasetId: DatasetId;
  settings: StatementSettings;
}

/** What one source of the step emitted for a cargo, in the step's order. */
export interface StatedSource {
  /** Its amount: in tonnes, or in kg for each MMBtu of `energy`. */
  amount: number;
  /** For a figure for each unit of energy: that energy, in MMBtu. */
  energy: number | null;
  /** Tonnes of each gas; null for one that the source does not state. */
  co2: number | null;
  ch4: number | null;
  n2o: number | null;
  /** What it adds to the total, in tonnes of CO₂ equivalent; null for methane that a CO₂ equivalent already holds. */
  co2e: number | null;
  /** Whether its cell is empty, which the step reads as none. */
  blank: boolean;
}

/** What a stage of the chain emitted for a cargo. */
export interface StatedStage {
  stage: EmissionStage;
  /** Tonnes of CO₂ equivalent, and kg of it for each MMBtu delivered. */
  co2e: number;
  intensity: number;
  /** Tonnes of methane; null where a source leaves open how much there was. */
  ch4: number | null;
  /** The share of its CO₂ equivalent that rests on secondary data, %; null when it emitted nothing. */
  secondary: number | null;
}

/** Everything a statement says of what was emitted for a cargo. */
export interface CargoFigures {
  /** The energy delivered, in MMBtu by gross calorific value. */
  energy: number;
  /** The LNG delivered, in tonnes, and the energy loaded, in MMBtu; null where the step reads none. */
  mass: number | null;
  loaded: number | null;
  /** Whether more energy was delivered than loaded, which no voyage does: one of the two needs a look. */
  gained: boolean;
  /** The energy that went into a stage for each unit that left it; null where the step carries no figure through it. */
  shrinkage: { transmission: number | null; liquefaction: number | null };
  /** Tonnes of CO₂ equivalent, and kg of it for each MMBtu delivered. */
  co2e: number;
  intensity: number;
  /** Methane in tonnes, in kg for each MMBtu delivered and in % of the LNG delivered; null where it is not stated. */
  ch4: number | null;
  ch4Intensity: number | null;
  ch4Share: number | null;
  /** The share of the CO₂ equivalent that rests on secondary data, %; null when nothing was emitted. */
  secondary: number | null;
  /** The stages with a source, in the order of the chain. */
  stages: StatedStage[];
  /** In the order of the step's sources. */
  sources: StatedSource[];
}

/**
 * The stages a statement lists, in the order of the chain: those with a source, and those without one
 * that belong to the chain, which it says are not included. A chain whose emissions before the
 * loading are one figure has that stage in place of the three it is of.
 */
export function listedStages(f: CargoFigures, sources: readonly EmissionSource[]): EmissionStage[] {
  const asOne = sources.some((x) => x.place === 'before_loading');
  return EMISSION_STAGES.filter(
    (s) => s === 'shipping' || (s === 'before_loading' ? asOne : !asOne || f.stages.some((x) => x.stage === s)),
  );
}

/** A cell behind a statement that was changed by hand. */
export interface CargoChange {
  /** The name of its column. */
  column: string;
  /** The entry of the log that changed it, and the reason given there. */
  seq: AuditSeq;
  reason: string | null;
}

/** What is stated of one cargo: its figures, or what keeps it from having them. */
export type CargoStatement = {
  row: RowId;
  /** As its column names it; empty when that cell is. */
  cargo: string;
  /** What the columns of the details hold; null for an empty cell. */
  details: Partial<Record<CargoDetail, string | null>>;
  changes: CargoChange[];
} & ({ figures: CargoFigures; gap: null } | { figures: null; gap: CargoGap });

/** The statements of a dataset's cargoes (emissionStatements, protocol 0.55). */
export interface EmissionStatements {
  datasetId: DatasetId;
  /** The dataset's name. */
  name: string;
  settings: StatementSettings;
  /** What the step reads and adds up, which the statements follow. */
  emissions: EmissionSettings;
  /** The release of the emission factors and warming potentials, and the SHA-256 of its file. */
  factors: { version: string; sha256: Sha256Hex };
  /** The cargoes asked for, in the order of the output. */
  cargoes: CargoStatement[];
}

/** The statements as an export's manifest records them, their figures in full. */
export interface ExportedStatements {
  settings: StatementSettings;
  factors: { version: string; sha256: Sha256Hex };
  cargoes: { file: string; row: RowId; cargo: string; figures: CargoFigures }[];
}
