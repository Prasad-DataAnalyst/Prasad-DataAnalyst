/**
 * Processing and extraction steps: declarative JSON, so each engine can translate them natively
 * (SAD section 4.2). Steps never change the original data; they build views over it.
 */
import type { AuditSeq, BBox, ColumnId, DatasetId, StepId } from './ids';
import type { BoilOffBase, BoilOffGuarantee, BoilOffOutput, BoilOffReadings } from './boil-off';
import type { EmissionOutput, EmissionSettings } from './emissions';
import type { GasProperty, GasShareUnit } from './gas';
import type { LngEnergyUnit, LngOutput, LngQuality, LngStated, LngTransfer, LngVapour, LngVolume } from './lng';
import type { DateCell, DateTimeCell } from './values';

export type PredicateValue = string | number | boolean | DateCell | DateTimeCell;

/** Every comparison with null is false (as in SQL); only 'is_null' matches a null. */
export type Predicate =
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate }
  | { column: ColumnId; op: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge'; value: PredicateValue }
  /** Inclusive at both ends. */
  | { column: ColumnId; op: 'between'; low: PredicateValue; high: PredicateValue }
  | { column: ColumnId; op: 'in'; values: (string | number)[] }
  | { column: ColumnId; op: 'contains'; text: string; caseSensitive?: boolean }
  | { column: ColumnId; op: 'is_null' | 'not_null' }
  | { bbox: BBox; geometry: ColumnId }
  | { bbox: BBox; lat: ColumnId; lon: ColumnId };

export type StepInput =
  | { kind: 'convert_unit'; columnId: ColumnId; toUnit: string; mode: 'replace' | 'add_column' }
  /**
   * Transforms the dataset's coordinates to another coordinate reference system (FR-PRC-02): its
   * geometry column, or else its latitude and longitude (easting and northing) columns, replaced in
   * the working view by the transformed ones.
   */
  | { kind: 'transform_crs'; toCrs: string }
  /**
   * Adds a column computed from number columns and numbers with + − × ÷, nested as the
   * calculation says (FR-PRC-04, SAD decision D-21). A working step: it runs with the conversions,
   * before every filter, so the checks, filters, selections and resamples see the new column. Its
   * unit follows from the units it reads, by the rules of decision D-21; none is ever guessed.
   */
  | { kind: 'calculate'; name: string; expression: Calculation }
  /**
   * Adds columns of another dataset's output, matched by key columns (FR-PRC-04, SAD decision
   * D-22): a lookup of the other output as it is when the step is recorded. Each row here takes
   * the values of the one row there whose keys equal its own, or none. A working step, as a
   * calculation is.
   */
  | {
      kind: 'join';
      datasetId: DatasetId;
      /** Pairs of a column here and a column of the other output whose values must be equal. */
      keys: { left: ColumnId; right: ColumnId }[];
      /** The other output's columns to add, each with its name here. */
      columns: { column: ColumnId; name: string }[];
    }
  /**
   * Reads a column of times kept without their offset from UTC as the local times of a time zone
   * (SAD decision D-43): a zone of the IANA Time Zone Database, another name of one, or a fixed
   * offset from UTC such as UTC+05:30. A working step, as a conversion is: its column of instants
   * replaces the one it reads, before every filter. A time the zone's clocks showed twice, in the
   * hour they went back, is the earlier instant or the later by the order of the rows of its series.
   */
  | {
      kind: 'local_time';
      /** A date-time column whose times name no zone. */
      columnId: ColumnId;
      zone: string;
      /** Columns whose values tell series apart (such as a tag); none reads all rows as one series. */
      by: ColumnId[];
    }
  /**
   * Adds columns of a gas's properties, calculated from its composition in each row by ISO
   * 6976:2016 (SAD decision D-53): the calorific value, the density, the Wobbe index and what they
   * are made from. A working step, as a calculation is. An empty cell is none of its component; a
   * row without any component, with a negative value or with a total outside the tolerance has no
   * values, and one with a total within it is scaled to 100 %.
   */
  | {
      kind: 'gas_properties';
      /**
       * The number columns that hold the gas's composition, as mole fractions, and the component of
       * each (listGasComponents). A component may have several columns, which are added: the
       * standard counts the isomers of heptane and heavier alkanes with the normal one.
       */
      components: { component: string; column: ColumnId }[];
      /** What the component columns without a unit hold; named when one has none. */
      unit?: GasShareUnit;
      /** The combustion and metering reference temperatures, °C: one of each that ISO 6976 lists (15.55 °C is 60 °F). */
      combustionTemperature: number;
      meteringTemperature: number;
      /** The most that a row's total may differ from 100 %, in mol%: 0 to MAX_GAS_TOLERANCE. */
      tolerance: number;
      /**
       * What a total may be out by as doubles add it, in mol%, on top of the tolerance: 92.51, 2.55,
       * 1.28, 0.12 and 3.54 add up to 100.00000000000001. The engine sets it on every step it records
       * (protocol 0.52, SAD decision D-54), whatever is given. A step recorded before then has none,
       * and its totals are compared as they come out, so its project keeps the values it had.
       */
      rounding?: number;
      /** The columns to add, in order: the property each holds and its name. */
      columns: { property: GasProperty; name: string }[];
    }
  /**
   * Adds columns of the energy delivered by each LNG cargo, one to a row, and what it is made from
   * (SAD decision D-54): the volume transferred × the density × the gross calorific value by mass,
   * less the energy of the gas that takes the place of the LNG, and more or less that of the gas
   * the ship burns meanwhile. A working step, as a calculation is. A row that lacks a value, or
   * whose LNG is outside the limits of the density method, has no energy; an energy of gas to the
   * engine room that is left empty is none.
   */
  | {
      kind: 'lng_energy';
      transfer: LngTransfer;
      volume: LngVolume;
      quality: LngQuality;
      /** The combustion reference temperature of the calorific values, °C: one that ISO 6976 lists. */
      combustionTemperature: number;
      /** The gas that takes the place of the LNG; not deducted when left out. */
      vapour?: LngVapour;
      /** The energy of the gas the ship burns between the two surveys: added for a loading, deducted for an unloading. */
      engineRoom?: ColumnId;
      stated?: LngStated;
      energyUnit: LngEnergyUnit;
      /** The columns to add, in order: what each holds and its name. */
      columns: { output: LngOutput; name: string }[];
    }
  /**
   * Adds columns of the boil-off between readings of a stock of LNG, or over the passage in each row
   * (SAD decision D-56): the quantity before less the quantity after, more what was put in and less
   * what was taken out meanwhile; per day, as a share of a base per day and against a guaranteed
   * boil-off, whose excess counts in proportion to the time that counts. A working step, as a
   * calculation is, that reads across rows: a row without a usable quantity is no reading, and what
   * was put in and taken out in it counts at the next. Values are added up as they are, savings too.
   */
  | {
      kind: 'boil_off';
      readings: BoilOffReadings;
      /** The time since the reading before, or of the passage, as a column states it, in place of the times. */
      duration?: ColumnId;
      /** What was put in and taken out otherwise than by boil-off since the reading before; an empty cell is none. */
      added?: ColumnId;
      removed?: ColumnId;
      /** What the rate is a share of; no rate is calculated without. */
      base?: BoilOffBase;
      guarantee?: BoilOffGuarantee;
      /** The columns to add, in order: what each holds and its name. */
      columns: { output: BoilOffOutput; name: string }[];
    }
  /**
   * Adds columns of what the chain and the voyage of the LNG cargo in each row emitted (SAD decision
   * D-57): the sources it names added up, each a fuel the ship burned, turned into gases by a
   * regulation's factors, or what a stage emitted as its source states it, by stage, by voyage and for
   * each MMBtu delivered. A working step, as a calculation is. A cargo that lacks a cell has none of
   * the values that need it, unless the step says that an empty cell means none.
   */
  | ({
      kind: 'cargo_emissions';
      /** The columns to add, in order: what each holds and its name. */
      columns: { output: EmissionOutput; name: string }[];
    } & EmissionSettings)
  | { kind: 'filter'; predicate: Predicate; label?: string }
  | { kind: 'select_columns'; columnIds: ColumnId[] }
  /**
   * Resamples the output to one row per period of each series (FR-PRC-03, SAD decision D-20): the
   * last step, after every filter and selection. Empty periods between a series' first and last are
   * listed with no values and marked, or left out; none is ever filled in.
   */
  | {
      kind: 'resample';
      /** A date or date-time column of the output so far. */
      time: ColumnId;
      interval: ResampleInterval;
      /**
       * The time zone whose local days make the periods of a day or longer (SAD decision D-44): a
       * zone of the registry, another name of one, or a fixed offset such as UTC+05:30. None counts
       * the days in UTC. Only a date-time column resampled by the day or longer can name one.
       */
      zone?: string;
      /**
       * The hour of the local day at which each day starts, 0 to 23, such as 6 for a production day
       * from 06:00; none starts each day at midnight. A day is named by the date it starts on.
       */
      dayStart?: number;
      /** Columns whose values tell series apart (such as a well ID); none resamples all rows as one. */
      by: ColumnId[];
      aggregations: { column: ColumnId; method: AggregationMethod }[];
      /**
       * How a time-weighted value goes from one reading of a date-time column to the next (SAD
       * decision D-45): held until the next reading, or in a straight line to it. A resample with a
       * time-weighted aggregation of a date-time column names one; any other resample names none.
       */
      interpolation?: ResampleInterpolation;
      gaps: 'mark' | 'omit';
    };

/** A number column or a number, or an operation on two calculations. */
export type Calculation =
  { column: ColumnId } | { value: number } | { op: CalculationOp; left: Calculation; right: Calculation };

export type CalculationOp = 'add' | 'subtract' | 'multiply' | 'divide';

/** The most operations one calculation may hold. */
export const MAX_CALCULATION_OPS = 20;

/** The most rows of the other output a join reads. */
export const MAX_JOIN_ROWS = 1_000_000;

/** Periods start at midnight UTC unless a resample names a zone or a day start; a week starts on Monday (ISO 8601). */
export type ResampleInterval = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

/**
 * Over the non-null values of a period: first and last by time, ties by row. The time-weighted
 * methods (SAD decision D-45) weigh each value by the time it holds for within the period: the
 * time-weighted mean, the total over time of a rate (an amount, such as bbl from bbl/d), and the
 * hours with a value.
 */
export type AggregationMethod =
  'sum' | 'mean' | 'min' | 'max' | 'first' | 'last' | 'count' | 'time_mean' | 'time_total' | 'time_covered';

/** How values go between readings: held until the next reading, or in a straight line to it. */
export type ResampleInterpolation = 'step' | 'linear';

/** The most rows a resample may make, empty periods included. */
export const MAX_RESAMPLE_ROWS = 1_000_000;

export type Step = StepInput & { id: StepId; seq: AuditSeq };
