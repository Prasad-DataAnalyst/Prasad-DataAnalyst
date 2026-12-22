/**
 * A number as typed in a dialog. What is not a finite number is sent as it was typed, so that the
 * engine says what is wrong with it: a number that is not finite cannot be sent to the desktop
 * engine at all.
 */
export function typedNumber(text: string): number {
  const typed = text.trim();
  const n = Number(typed);
  return typed !== '' && Number.isFinite(n) ? n : (typed as unknown as number);
}
