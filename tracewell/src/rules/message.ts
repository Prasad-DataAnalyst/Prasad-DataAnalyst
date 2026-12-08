import { textOf, tx, type EngineTextValue, type LogicalType, type Msg } from '@tw/model';

/** A value for a rule's message: text, a number, or a part written with tx, translated in its turn. */
export type MessageVar = string | number | Msg;

const PLACEHOLDER = /\{(\w+)\}/g;

/** What a rule's {column} says when the issue concerns no column. */
export const THE_DATASET = tx`the dataset`;

/** A logical type's name as a part to translate, for messages that say what a column holds. */
export function typeWord(type: LogicalType): Msg {
  switch (type) {
    case 'string':
      return tx`string`;
    case 'integer':
      return tx`integer`;
    case 'number':
      return tx`number`;
    case 'boolean':
      return tx`boolean`;
    case 'date':
      return tx`date`;
    case 'datetime':
      return tx`datetime`;
    case 'geometry':
      return tx`geometry`;
  }
}

function english(v: MessageVar): string {
  return typeof v === 'object' ? v.text : String(v);
}

/** Message templates: {column} {count} {unit} {min} {max} {detail}. Unknown placeholders stay visible. */
export function renderMessage(template: string, vars: Readonly<Record<string, MessageVar>>): string {
  return template.replace(PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(vars, name) ? english(vars[name] as MessageVar) : whole,
  );
}

/**
 * A rule's message for the interface to translate (UI-09, SAD decision D-29): the English that
 * renderMessage writes, and the template with the placeholders it fills numbered in the order they
 * first appear, so "{count} rows have no value in {column}." gives "{0} rows have no value in {1}."
 * A value written with tx is kept as a part to translate; a number reads as it does in the English.
 */
export function ruleText(template: string, vars: Readonly<Record<string, MessageVar>>): Msg {
  const order: string[] = [];
  const numbered = template.replace(PLACEHOLDER, (whole, name: string) => {
    if (!Object.hasOwn(vars, name)) return whole;
    let i = order.indexOf(name);
    if (i < 0) i = order.push(name) - 1;
    return `{${i}}`;
  });
  const values: EngineTextValue[] = order.map((name) => {
    const v = vars[name] as MessageVar;
    return typeof v === 'object' ? textOf(v) : String(v);
  });
  return { text: renderMessage(template, vars), template: numbered, values };
}
