/**
 * Numbers as the methane outputs write them (SAD decision D-40): a fixed number of digits after
 * the point, rounded from the number's shortest round-trip decimal form, the canonical number of
 * SAD section 9.4. Both engines write that form alike, so they round alike; the platforms' own
 * fixed-point formatting rounds the binary value, and Rust and JavaScript break its ties apart.
 * The native engine's canonical.rs decimal_text is the same function.
 */
import { canonicalNumber } from '@tw/model';

/** Adds one to a string of decimal digits, which may grow by a digit. */
function increment(digits: string): string {
  const out = digits.split('');
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] !== '9') {
      out[i] = String(Number(out[i]) + 1);
      return out.join('');
    }
    out[i] = '0';
  }
  return `1${out.join('')}`;
}

/**
 * `x` with `places` digits after the point, rounded half away from zero as its shortest decimal
 * form reads: 1.2345 is 1.235 to three places, though the double nearest it lies below. A value
 * that rounds to zero is written without a sign.
 */
export function decimalText(x: number, places: number): string {
  if (!Number.isFinite(x)) throw new RangeError(`decimalText: ${x} is not a finite number`);
  const text = canonicalNumber(Math.abs(x));
  const [mantissa = '0', exponent] = text.split('e');
  const point = mantissa.indexOf('.');
  let digits = point < 0 ? mantissa : mantissa.slice(0, point) + mantissa.slice(point + 1);
  // The value is 0.<digits> times ten to the power `whole`: `whole` digits lie before the point.
  let whole = (point < 0 ? mantissa.length : point) + (exponent === undefined ? 0 : Number(exponent));
  while (digits.length > 1 && digits.startsWith('0')) {
    digits = digits.slice(1);
    whole--;
  }
  const kept = whole + places;
  if (kept < 0) {
    digits = '';
  } else if (kept >= digits.length) {
    digits = digits.padEnd(kept, '0');
  } else {
    const up = (digits[kept] as string) >= '5';
    digits = digits.slice(0, kept);
    if (up) {
      const next = increment(digits);
      if (next.length > digits.length) whole++;
      digits = next;
    }
  }
  const zero = /^0*$/.test(digits);
  let integer: string;
  let fraction: string;
  if (zero) {
    integer = '0';
    fraction = '0'.repeat(places);
  } else if (whole > 0) {
    integer = digits.slice(0, whole);
    fraction = digits.slice(whole);
  } else {
    integer = '0';
    fraction = '0'.repeat(-whole) + digits;
  }
  const sign = x < 0 && !zero ? '-' : '';
  return places > 0 ? `${sign}${integer}.${fraction}` : `${sign}${integer}`;
}
