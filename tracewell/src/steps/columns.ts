/**
 * The columns a step reads for named things, such as the volume or the temperature of LNG: each is
 * a column of numbers in a unit of the quantity it is read for, and is read for one thing only. The
 * native engine (columns.rs) checks them in the same order, with the same messages.
 */
import { typeWord, tx } from '@tw/model';
import type { ColumnId, ColumnSchema, ConversionMethod, Msg, QuantityKind, TableSchema } from '@tw/model';
import { allUnits, conversionMethod, getUnit, quantityText } from '@tw/units';
import { findColumn, invalid, isObject } from './gas';

/** What a column is read for: how a message names it, its quantity, the unit it is taken to, and one it may be in. */
export interface Use {
  what: Msg;
  quantity: QuantityKind;
  unit: string;
  example: string;
}

export const use = (what: Msg, quantity: QuantityKind, unit: string, example: string): Use => ({
  what,
  quantity,
  unit,
  example,
});

/** A column the step reads, and the conversion of its values to the unit they are calculated in. */
export interface Source {
  column: ColumnSchema;
  method: ConversionMethod;
}

/** Whether a setting has text, as a column ID is, in each of `keys`, and nothing in any of `others`. */
export const holdsText = (v: unknown, keys: readonly string[], others: readonly string[] = []): boolean =>
  isObject(v) && keys.every((k) => typeof v[k] === 'string') && !others.some((k) => k in v);

/** Refuses a column that has no unit, for something that needs one. */
export function unitOf(column: ColumnSchema, what: Msg, example: string): string {
  const unit = column.unit.value;
  if (unit !== null) return unit;
  throw invalid(
    tx`${column.name} has no unit, and ${what} needs one.`,
    tx`Set the column unit first, such as ${example}.`,
  );
}

/** Reads the columns of a step one after another, each checked against what it is read for. */
export class NumberColumns {
  private readonly named = new Map<ColumnId, Msg>();

  constructor(protected readonly schema: TableSchema) {}

  /** A column of numbers in a unit of what it is read for. */
  source(id: ColumnId, of: Use): Source {
    return this.inUnitOf(this.number(id, of.what), of);
  }

  /** A column of numbers, which the step reads for one thing only. */
  number(id: ColumnId, what: Msg): ColumnSchema {
    const c = findColumn(this.schema, id);
    if (c.type.value !== 'number' && c.type.value !== 'integer') {
      throw invalid(
        tx`${c.name} holds ${typeWord(c.type.value)} values, and ${what} is a number.`,
        tx`Choose a number column, or change the column type first.`,
      );
    }
    this.claim(c, what);
    return c;
  }

  /** Takes a column for one thing, which no other of the step may then be read from. */
  claim(c: ColumnSchema, what: Msg): void {
    const other = this.named.get(c.id);
    if (other !== undefined) {
      throw invalid(tx`${c.name} is chosen for ${other} and for ${what}.`, tx`Choose another column for one of them.`);
    }
    this.named.set(c.id, what);
  }

  protected inUnitOf(column: ColumnSchema, { what, quantity, unit, example }: Use): Source {
    const from = unitOf(column, what, example);
    if (getUnit(from)?.quantity !== quantity) {
      const units = allUnits().filter((u) => u.quantity === quantity);
      throw invalid(
        tx`${column.name} is in ${from}, which is not a unit of ${quantityText(quantity)}.`,
        tx`Choose a column in ${units.map((u) => u.code).join(', ')}, or correct its unit first.`,
      );
    }
    return { column, method: conversionMethod(from, unit) };
  }
}
