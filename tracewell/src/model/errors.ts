/**
 * Engine errors (UI-07): every failure the engine reports says what happened and how to fix it.
 * EngineError is the only error type that crosses the engine protocol; anything else is wrapped.
 */
import type { JsonValue } from './ids';
import { members } from './literals';

export type ErrorCode =
  | 'REASON_REQUIRED'
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'PARSE_FAILED'
  | 'FORMAT_UNSUPPORTED'
  | 'UNIT_UNKNOWN'
  | 'UNIT_DIMENSION'
  | 'UNIT_CONVENTION'
  | 'UNIT_GAUGE_ABSOLUTE'
  | 'READ_ONLY_PROJECT'
  | 'ROLE_NOT_ALLOWED'
  | 'MEMORY_BUDGET'
  | 'EXPORT_REFUSED'
  | 'EXPORT_VALIDATION_FAILED'
  | 'PROJECT_INVALID'
  | 'CANCELLED'
  | 'JOB_PAUSED'
  | 'PROTOCOL_MISMATCH'
  | 'INTERNAL';

/**
 * A message as an engine wrote it, for the interface to translate (UI-09, SAD decision D-29): the
 * English template with numbered placeholders, {0}, {1}…, and the values that fill them: text as
 * the engine wrote it, or a part written with `tx` itself (a predicate in a step's description,
 * say), which is translated before it fills its place.
 */
export interface EngineText {
  template: string;
  values: EngineTextValue[];
}

export type EngineTextValue = string | EngineText;

/** The structured-clone-safe form of an EngineError, as sent over the engine protocol. */
export interface EngineErrorData {
  code: ErrorCode;
  message: string;
  fix: string;
  detail?: JsonValue;
  /** The message as a template and its values, when the engine wrote it with `tx`. */
  messageText?: EngineText;
  fixText?: EngineText;
}

/** A message an engine writes: its English text, and its template and values for translation. */
export interface Msg {
  readonly text: string;
  readonly template: string;
  readonly values: readonly EngineTextValue[];
}

function isMsg(v: unknown): v is Msg {
  return (
    isRecord(v) && typeof v['text'] === 'string' && typeof v['template'] === 'string' && Array.isArray(v['values'])
  );
}

/**
 * Writes an engine's message so the interface can translate it: tx`Dataset ${id} has no row ${row}.`
 * gives that English text, the template "Dataset {0} has no row {1}." and the values as text, so a
 * number such as an EPSG code reads exactly as the engine wrote it. A value written with `tx` is
 * kept as a part to translate, and its English goes into the text.
 */
export function tx(strings: TemplateStringsArray, ...values: readonly unknown[]): Msg {
  let text = strings[0] ?? '';
  let template = text;
  const written: EngineTextValue[] = [];
  values.forEach((v, i) => {
    const after = strings[i + 1] ?? '';
    if (isMsg(v)) {
      written.push(textOf(v));
      text += v.text + after;
    } else {
      const s = String(v);
      written.push(s);
      text += s + after;
    }
    template += `{${i}}${after}`;
  });
  return { text, template, values: written };
}

/** A message's template and values, as the protocol carries them beside its English. */
export function textOf(m: Pick<Msg, 'template' | 'values'>): EngineText {
  return { template: m.template, values: m.values.map((v) => (typeof v === 'string' ? v : textOf(v))) };
}

/** A locator's English and, beside it, its template and values (`locator`, `locatorText`). */
export function locatorFields(m: Msg): { locator: string; locatorText: EngineText } {
  return { locator: m.text, locatorText: textOf(m) };
}

/** A job phase's English and, beside it, its template and values (`phase`, `phaseText`). */
export function phaseFields(m: Msg): { phase: string; phaseText: EngineText } {
  return { phase: m.text, phaseText: textOf(m) };
}

/** Message parts joined as a list ("a, b and c"), each kept for translation. */
export function joinTexts(parts: readonly Msg[], word: 'and' | 'or'): Msg {
  if (parts.length === 0) return { text: '', template: '', values: [] };
  let joined = parts[0] as Msg;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i] as Msg;
    if (i < parts.length - 1) joined = tx`${joined}, ${part}`;
    else joined = word === 'and' ? tx`${joined} and ${part}` : tx`${joined} or ${part}`;
  }
  return joined;
}

/**
 * Message parts joined one after another ("a and b and c", or "a, b, c" with ", "), each kept for
 * translation; a single part is itself.
 */
export function chainTexts(parts: readonly Msg[], joiner: ', ' | '; ' | ' and ' | ' or '): Msg {
  if (parts.length === 0) return { text: '', template: '', values: [] };
  let joined = parts[0] as Msg;
  for (const part of parts.slice(1)) {
    if (joiner === ' and ') joined = tx`${joined} and ${part}`;
    else if (joiner === ' or ') joined = tx`${joined} or ${part}`;
    else if (joiner === '; ') joined = tx`${joined}; ${part}`;
    else joined = tx`${joined}, ${part}`;
  }
  return joined;
}

/**
 * A text that reads the same in every language, such as a workbook cell's reference or a label the
 * user wrote: its own template's only value.
 */
export function verbatim(text: string): Msg {
  return { text, template: '{0}', values: [text] };
}

/** An error's message as a part of another message: with its template when it has one. */
export function messageOf(e: Pick<EngineErrorData, 'message' | 'messageText'>): Msg | string {
  return e.messageText === undefined
    ? e.message
    : { text: e.message, template: e.messageText.template, values: e.messageText.values };
}

export function isEngineText(v: unknown): v is EngineText {
  return (
    isRecord(v) &&
    typeof v['template'] === 'string' &&
    Array.isArray(v['values']) &&
    v['values'].every((x) => typeof x === 'string' || isEngineText(x))
  );
}

const ERROR_CODES: ReadonlySet<string> = new Set(
  members<ErrorCode>()([
    'REASON_REQUIRED',
    'NOT_FOUND',
    'INVALID_INPUT',
    'PARSE_FAILED',
    'FORMAT_UNSUPPORTED',
    'UNIT_UNKNOWN',
    'UNIT_DIMENSION',
    'UNIT_CONVENTION',
    'UNIT_GAUGE_ABSOLUTE',
    'READ_ONLY_PROJECT',
    'ROLE_NOT_ALLOWED',
    'MEMORY_BUDGET',
    'EXPORT_REFUSED',
    'EXPORT_VALIDATION_FAILED',
    'PROJECT_INVALID',
    'CANCELLED',
    'JOB_PAUSED',
    'PROTOCOL_MISMATCH',
    'INTERNAL',
  ]),
);

const INTERNAL_FIX = tx`Try the operation again. If it fails again, save the project and report the steps that led to this error, together with the project file.`;

const CANCELLED_MESSAGE = tx`The operation was cancelled.`;
const CANCELLED_FIX = tx`Start the operation again when you are ready.`;

function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && ERROR_CODES.has(v);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Recognises EngineErrorData, including an EngineError that lost its class in a structured clone. */
function asErrorData(v: unknown): EngineErrorData | null {
  if (!isRecord(v)) return null;
  const { code, message, fix, detail, messageText, fixText } = v;
  if (!isErrorCode(code) || typeof message !== 'string' || typeof fix !== 'string') return null;
  const data: EngineErrorData = { code, message, fix };
  if (detail !== undefined) data.detail = detail as JsonValue;
  if (isEngineText(messageText)) data.messageText = textOf(messageText);
  if (isEngineText(fixText)) data.fixText = textOf(fixText);
  return data;
}

function isAbort(e: unknown): boolean {
  return isRecord(e) && e['name'] === 'AbortError';
}

export class EngineError extends Error {
  readonly code: ErrorCode;
  readonly fix: string;
  // Declared, not defined, so an error without detail has no `detail` key at all.
  declare readonly detail?: JsonValue;
  declare readonly messageText?: EngineText;
  declare readonly fixText?: EngineText;

  /** A message and fix written with `tx` carry their templates, so the interface can translate them. */
  constructor(code: ErrorCode, message: string | Msg, fix: string | Msg, detail?: JsonValue) {
    super(typeof message === 'string' ? message : message.text);
    this.name = 'EngineError';
    this.code = code;
    this.fix = typeof fix === 'string' ? fix : fix.text;
    if (detail !== undefined) this.detail = detail;
    if (typeof message !== 'string') this.messageText = textOf(message);
    if (typeof fix !== 'string') this.fixText = textOf(fix);
  }

  toData(): EngineErrorData {
    const data: EngineErrorData = { code: this.code, message: this.message, fix: this.fix };
    if (this.detail !== undefined) data.detail = this.detail;
    if (this.messageText !== undefined) data.messageText = this.messageText;
    if (this.fixText !== undefined) data.fixText = this.fixText;
    return data;
  }

  /**
   * Turns anything thrown into an EngineError. EngineErrors and their data form keep their code,
   * message, fix and detail; an AbortError becomes CANCELLED; anything else becomes INTERNAL,
   * keeping a `fix` text if the thrown value carries one, and the original as `cause`.
   */
  static from(e: unknown): EngineError {
    if (e instanceof EngineError) return e;
    const data = asErrorData(e);
    if (data !== null) {
      const text = (plain: string, t: EngineText | undefined): string | Msg =>
        t === undefined ? plain : { text: plain, template: t.template, values: t.values };
      return new EngineError(
        data.code,
        text(data.message, data.messageText),
        text(data.fix, data.fixText),
        data.detail,
      );
    }
    if (isAbort(e)) return withCause(new EngineError('CANCELLED', CANCELLED_MESSAGE, CANCELLED_FIX), e);
    return withCause(internalError(e), e);
  }
}

function internalError(e: unknown): EngineError {
  if (!isRecord(e)) {
    return new EngineError('INTERNAL', internalMessage(typeof e === 'string' ? e : ''), INTERNAL_FIX);
  }
  const { message, fix, name } = e;
  const text = internalMessage(typeof message === 'string' ? message : '');
  const kept = typeof fix === 'string' && fix.trim() !== '' ? fix : INTERNAL_FIX;
  return typeof name === 'string'
    ? new EngineError('INTERNAL', text, kept, { name })
    : new EngineError('INTERNAL', text, kept);
}

function internalMessage(text: string): Msg {
  return text === '' ? tx`An internal error occurred.` : tx`An internal error occurred: ${text}`;
}

function withCause(error: EngineError, cause: unknown): EngineError {
  error.cause = cause;
  return error;
}
