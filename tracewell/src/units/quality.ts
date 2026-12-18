/**
 * Quality codes of readings (SAD decision D-49): how the system that recorded each reading judged
 * it, as SCADA systems and OPC servers export it beside the value.
 *
 *   - An OPC Data Access quality is a whole number from 0 to 255. Its two highest bits say whether
 *     the reading is good (11), uncertain (01) or bad (00); 10 is no quality. The four bits below
 *     them name a substatus, such as a communication failure, and the two lowest say whether the
 *     value is limited.
 *   - A quality word starts with Good, Uncertain or Bad, in any case, and goes on with nothing or
 *     with a character other than a lower-case letter: 'Good', 'BAD', 'BadCommunicationError',
 *     'Uncertain_LastUsableValue'. OPC UA names its status codes so, by their severity.
 *
 * Letters are compared in ASCII, so both engines read a code alike.
 */
import { rawToText, type CellValue, type GeometryCell } from '@tw/model';

export type QualityLevel = 'good' | 'uncertain' | 'bad';

/** The level an OPC DA quality gives, or null when the number is not one. */
export function opcQualityLevel(code: number): QualityLevel | null {
  if (!Number.isInteger(code) || code < 0 || code > 255) return null;
  switch (code >> 6) {
    case 3:
      return 'good';
    case 1:
      return 'uncertain';
    case 0:
      return 'bad';
    default:
      return null;
  }
}

/** The substatus names of OPC DA qualities, by the quality's six highest bits. */
const OPC_NAMES: ReadonlyMap<number, string> = new Map([
  [0x00, 'Bad'],
  [0x04, 'Bad: Configuration Error'],
  [0x08, 'Bad: Not Connected'],
  [0x0c, 'Bad: Device Failure'],
  [0x10, 'Bad: Sensor Failure'],
  [0x14, 'Bad: Last Known Value'],
  [0x18, 'Bad: Comm Failure'],
  [0x1c, 'Bad: Out of Service'],
  [0x20, 'Bad: Waiting for Initial Data'],
  [0x40, 'Uncertain'],
  [0x44, 'Uncertain: Last Usable Value'],
  [0x50, 'Uncertain: Sensor Not Accurate'],
  [0x54, 'Uncertain: Engineering Units Exceeded'],
  [0x58, 'Uncertain: Sub-Normal'],
  [0xc0, 'Good'],
  [0xd8, 'Good: Local Override'],
]);

/** An OPC DA quality as the OPC specifications name it, or null when its substatus has no name. */
export function opcQualityName(code: number): string | null {
  if (opcQualityLevel(code) === null) return null;
  return OPC_NAMES.get(code & 0xfc) ?? null;
}

const WORD_LEVELS: readonly [string, QualityLevel][] = [
  ['good', 'good'],
  ['uncertain', 'uncertain'],
  ['bad', 'bad'],
];

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** The level a quality word gives, or null when the text is not one. */
export function qualityWordLevel(text: string): QualityLevel | null {
  const t = text.trim();
  const lower = asciiLower(t);
  for (const [word, level] of WORD_LEVELS) {
    if (!lower.startsWith(word)) continue;
    const next = t.charAt(word.length);
    return next === '' || !/[a-z]/.test(next) ? level : null;
  }
  return null;
}

/**
 * The level of a quality column's value: an OPC DA quality when it is a number, a quality word
 * when it is text. Null for anything else, which says nothing of the reading.
 */
export function qualityLevel(v: CellValue): QualityLevel | null {
  if (typeof v === 'number') return opcQualityLevel(v);
  if (typeof v === 'string') return qualityWordLevel(v);
  return null;
}

/** A quality as a check shows it: an OPC DA quality with its name, anything else as written. */
export function qualityText(v: Exclude<CellValue, null | GeometryCell>): string {
  const text = rawToText(v);
  const name = typeof v === 'number' ? opcQualityName(v) : null;
  return name === null ? text : `${text} (${name})`;
}
