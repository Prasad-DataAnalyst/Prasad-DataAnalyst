/**
 * Emissions statements as their documents are written from them (SAD decision D-57): the figures of
 * each cargo, and what the step that works them out reads and follows. The engine works them out
 * (src/engine/statement.ts); statement.ts sets out the document of each cargo.
 */
import type { ColumnId, ColumnSchema, EmissionFactorList, EmissionStatements } from '@tw/model';

export interface StatementData {
  statements: EmissionStatements;
  /** The columns the emissions step reads, as they are where it reads them. */
  columns: ReadonlyMap<ColumnId, ColumnSchema>;
  /** The places among the dataset's steps of the emissions step and of those that made the columns it reads. */
  steps: number[];
  /** The fuels, emission factors and warming potentials that a step may name. */
  register: EmissionFactorList;
}
