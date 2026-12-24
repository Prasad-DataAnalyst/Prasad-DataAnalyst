/**
 * Unit conversion (SAD section 7.5). Every conversion goes through SI with the registry factors:
 * y = ((x * fromFactor + fromOffset) - toOffset) / toFactor. Conversions whose result depends on
 * something the data does not say (the atmospheric pressure, the measured or reference conditions)
 * are refused with a reason and a fix instead of being guessed.
 *
 * Each reason and fix is one template written with tx, whole sentences for each case, so a
 * translation can order them as its language needs (UI-09, SAD decision D-29); a quantity's name
 * and a unit's reference conditions are parts, translated in their turn. The native engine's
 * steps.rs writes the same templates.
 */
import {
  canonicalNumber,
  EngineError,
  tx,
  type ConversionMethod,
  type Msg,
  type QuantityKind,
  type UnitConvention,
  type UnitDef,
  type UnitInfo,
} from '@tw/model';
import { quantityText, sameFamily } from './quantities';
import { allUnits, getUnit, REGISTRY_VERSION, unitInfo } from './registry';

export type ConvertCheck =
  | { ok: true }
  | {
      ok: false;
      code: 'UNIT_UNKNOWN' | 'UNIT_DIMENSION' | 'UNIT_CONVENTION' | 'UNIT_GAUGE_ABSOLUTE';
      message: Msg;
      fix: Msg;
    };

type Refusal = Extract<ConvertCheck, { ok: false }>;
type Pair = { ok: true; from: UnitDef; to: UnitDef };

/** A convention's reference conditions; the temperatures and pressures read as written. */
const CONVENTION_TEXT: Readonly<Record<UnitConvention, Msg>> = {
  gauge: tx`gauge, relative to the local atmospheric pressure`,
  'std-60F-14.696psia': tx`${'60 °F'} and ${'14.696 psia'}`,
  'std-15C-101.325kPa': tx`${'15 °C'} and ${'101.325 kPa'}`,
  'std-0C-101.325kPa': tx`${'0 °C'} and ${'101.325 kPa'}`,
  'std-20C-101.325kPa': tx`${'20 °C'} and ${'101.325 kPa'}`,
};

function refuse(code: Refusal['code'], message: Msg, fix: Msg): Refusal {
  return { ok: false, code, message, fix };
}

/** The other units `u` converts to, as a list for a fix text; empty when there are none. */
function alternatives(u: UnitDef): string {
  return compatibleUnits(u.code)
    .map((info) => info.code)
    .filter((code) => code !== u.code)
    .join(', ');
}

function unknownUnit(code: string): Refusal {
  return refuse(
    'UNIT_UNKNOWN',
    tx`"${code}" is not a unit code in the Tracewell unit registry ${REGISTRY_VERSION}.`,
    tx`Choose a unit from the registry's list, or first set the column's unit to a unit from that list.`,
  );
}

/** True when one unit has quantity x and the other quantity y. */
function isPair(a: UnitDef, b: UnitDef, x: QuantityKind, y: QuantityKind): boolean {
  return (a.quantity === x && b.quantity === y) || (a.quantity === y && b.quantity === x);
}

function gaugeAbsolute(from: UnitDef, to: UnitDef): Refusal {
  const others = alternatives(from);
  if (from.quantity === 'pressure_gauge') {
    return refuse(
      'UNIT_GAUGE_ABSOLUTE',
      tx`${from.code} is a gauge pressure and ${to.code} is an absolute pressure. Converting between them needs the local atmospheric pressure, which Tracewell does not assume.`,
      others === ''
        ? tx`No other unit that is also gauge is in the registry, so keep ${from.code}. If the values are really absolute readings, change the column's unit to ${to.code} instead of converting.`
        : tx`Choose a unit that is also gauge: ${others}. If the values are really absolute readings, change the column's unit to ${to.code} instead of converting.`,
    );
  }
  return refuse(
    'UNIT_GAUGE_ABSOLUTE',
    tx`${from.code} is an absolute pressure and ${to.code} is a gauge pressure. Converting between them needs the local atmospheric pressure, which Tracewell does not assume.`,
    others === ''
      ? tx`No other unit that is also absolute is in the registry, so keep ${from.code}. If the values are really gauge readings, change the column's unit to ${to.code} instead of converting.`
      : tx`Choose a unit that is also absolute: ${others}. If the values are really gauge readings, change the column's unit to ${to.code} instead of converting.`,
  );
}

function conditionsOf(u: UnitDef): Msg {
  return u.convention === null ? tx`no stated reference conditions` : CONVENTION_TEXT[u.convention];
}

function actualStandard(from: UnitDef, to: UnitDef): Refusal {
  const fromActual = from.convention === null;
  const [actual, standard] = fromActual ? [from, to] : [to, from];
  const others = alternatives(from);
  const message = tx`${actual.code} measures volume at the conditions where it was measured and ${standard.code} measures volume at ${conditionsOf(standard)}. Converting needs the measured pressure and temperature, which Tracewell does not assume.`;
  if (fromActual) {
    return refuse(
      'UNIT_CONVENTION',
      message,
      others === ''
        ? tx`No other unit of the same kind is in the registry, so keep ${from.code}. If the values are already at standard conditions, change the column's unit to ${to.code} instead of converting.`
        : tx`Choose a unit of the same kind: ${others}. If the values are already at standard conditions, change the column's unit to ${to.code} instead of converting.`,
    );
  }
  return refuse(
    'UNIT_CONVENTION',
    message,
    others === ''
      ? tx`No other unit of the same kind is in the registry, so keep ${from.code}. If the values are really at the measured conditions, change the column's unit to ${to.code} instead of converting.`
      : tx`Choose a unit of the same kind: ${others}. If the values are really at the measured conditions, change the column's unit to ${to.code} instead of converting.`,
  );
}

/** Two calorific values by volume, or two densities, one of which states no reference conditions of its volume. */
function unstatedConditions(from: UnitDef, to: UnitDef): Refusal {
  const others = alternatives(from);
  const [unstated, stated] = from.convention === null ? [from, to] : [to, from];
  const conditions = conditionsOf(stated);
  const message = tx`${unstated.code} does not state the reference conditions of its volume and ${stated.code} is at ${conditions}, so one cannot be converted to the other.`;
  if (from === unstated) {
    return refuse(
      'UNIT_CONVENTION',
      message,
      others === ''
        ? tx`If the values are at ${conditions}, change the column's unit to ${to.code} instead of converting.`
        : tx`If the values are at ${conditions}, change the column's unit to ${to.code} instead of converting. Otherwise choose a unit that states none either: ${others}.`,
    );
  }
  return refuse(
    'UNIT_CONVENTION',
    message,
    others === ''
      ? tx`No other unit at ${conditions} is in the registry, so keep ${from.code}.`
      : tx`Choose a unit at ${conditions}: ${others}.`,
  );
}

function dimension(from: UnitDef, to: UnitDef): Refusal {
  const [a, b] = [quantityText(from.quantity), quantityText(to.quantity)];
  const kinds = new Set([from.quantity, to.quantity]);
  // Why two quantities that look alike still differ, when something needs saying: a pressure
  // difference only against a pressure, since next to a length or a temperature the note would
  // explain nothing.
  const message =
    kinds.has('temperature') && kinds.has('temperature_diff')
      ? tx`${from.code} measures ${a} and ${to.code} measures ${b}, so one cannot be converted to the other. A temperature difference has no zero offset: 10 °C warmer is 10 K warmer, but 10 °C is 283.15 K.`
      : kinds.has('pressure_diff') && (kinds.has('pressure_abs') || kinds.has('pressure_gauge'))
        ? tx`${from.code} measures ${a} and ${to.code} measures ${b}, so one cannot be converted to the other. A pressure difference is not measured from vacuum or from the atmosphere, so it is not a pressure.`
        : tx`${from.code} measures ${a} and ${to.code} measures ${b}, so one cannot be converted to the other.`;
  const others = alternatives(from);
  return refuse(
    'UNIT_DIMENSION',
    message,
    others === ''
      ? tx`No other unit of ${a} is in the registry, so keep ${from.code}.`
      : tx`Choose a unit of ${a}: ${others}.`,
  );
}

function convention(from: UnitDef, to: UnitDef): Refusal {
  const conditions = conditionsOf(from);
  const others = alternatives(from);
  return refuse(
    'UNIT_CONVENTION',
    tx`${from.code} is a ${quantityText(from.quantity)} at ${conditions} and ${to.code} is at ${conditionsOf(to)}. Changing the reference conditions needs a correction for the fluid, which Tracewell does not apply silently.`,
    others === ''
      ? tx`No other unit at ${conditions} is in the registry, so keep ${from.code}. Conversions between reference conditions are not supported in this version.`
      : tx`Choose a unit at ${conditions}: ${others}. Conversions between reference conditions are not supported in this version.`,
  );
}

function refusalFor(from: UnitDef, to: UnitDef): Refusal | null {
  if (isPair(from, to, 'pressure_abs', 'pressure_gauge')) return gaugeAbsolute(from, to);
  if (isPair(from, to, 'volume', 'std_volume') || isPair(from, to, 'volume_rate', 'std_volume_rate')) {
    return actualStandard(from, to);
  }
  if (isPair(from, to, 'calorific_volume', 'calorific_std_volume') || isPair(from, to, 'density', 'std_density')) {
    return unstatedConditions(from, to);
  }
  if (!sameFamily(from.quantity, to.quantity)) return dimension(from, to);
  if (from.convention !== to.convention) return convention(from, to);
  return null;
}

function evaluate(from: string, to: string): Pair | Refusal {
  const a = getUnit(from);
  if (a === undefined) return unknownUnit(from);
  const b = getUnit(to);
  if (b === undefined) return unknownUnit(to);
  return refusalFor(a, b) ?? { ok: true, from: a, to: b };
}

/** Whether `from` converts to `to` (both registry codes), and if not why and how to fix it. */
export function checkConvertible(from: string, to: string): ConvertCheck {
  const result = evaluate(from, to);
  return result.ok ? { ok: true } : result;
}

/** The units `code` converts to, including itself: the same dimension and the same convention. */
export function compatibleUnits(code: string): UnitInfo[] {
  const u = getUnit(code);
  if (u === undefined) return [];
  return allUnits()
    .filter((v) => sameFamily(u.quantity, v.quantity) && v.convention === u.convention)
    .map(unitInfo);
}

/** `expr + value`, written `expr - |value|` for a negative value; expr itself when value is 0. */
function plus(expr: string, value: number): string {
  if (value === 0) return expr;
  return value > 0 ? `${expr} + ${canonicalNumber(value)}` : `${expr} - ${canonicalNumber(-value)}`;
}

/** The formula as applyConversion evaluates it, left to right, e.g. 'y = x * 6894.757293168361 / 1000'. */
function formulaText(fromFactor: number, fromOffset: number, toFactor: number, toOffset: number): string {
  if (fromFactor === toFactor && fromOffset === toOffset) return 'y = x';
  const scaled = fromFactor === 1 ? 'x' : `x * ${canonicalNumber(fromFactor)}`;
  const shifted = plus(plus(scaled, fromOffset), -toOffset);
  if (toFactor === 1) return `y = ${shifted}`;
  const dividend = shifted === scaled ? shifted : `(${shifted})`;
  return `y = ${dividend} / ${canonicalNumber(toFactor)}`;
}

function citation(from: UnitDef, to: UnitDef): string {
  return from.source === to.source ? from.source : `${from.code}: ${from.source} | ${to.code}: ${to.source}`;
}

/**
 * The method that converts `from` to `to`, recorded with the conversion in the audit log.
 * Throws EngineError with the ConvertCheck code, message and fix when the conversion is refused.
 */
export function conversionMethod(from: string, to: string): ConversionMethod {
  const result = evaluate(from, to);
  if (!result.ok) throw new EngineError(result.code, result.message, result.fix, { from, to });
  const { factor: fromFactor, offset: fromOffset } = result.from.toSI;
  const { factor: toFactor, offset: toOffset } = result.to.toSI;
  return {
    from: result.from.code,
    to: result.to.code,
    fromFactor,
    fromOffset,
    toFactor,
    toOffset,
    formula: formulaText(fromFactor, fromOffset, toFactor, toOffset),
    source: citation(result.from, result.to),
    registryVersion: REGISTRY_VERSION,
  };
}

/**
 * y = ((x * fromFactor + fromOffset) - toOffset) / toFactor. Units with identical factor and offset
 * (such as psi and psia) return x unchanged, so a no-op conversion never perturbs a value.
 */
export function applyConversion(m: ConversionMethod, x: number): number {
  if (m.fromFactor === m.toFactor && m.fromOffset === m.toOffset) return x;
  return (x * m.fromFactor + m.fromOffset - m.toOffset) / m.toFactor;
}
