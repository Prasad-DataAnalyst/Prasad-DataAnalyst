/**
 * A translated sentence with marked parts (UI-09, decision D-29): a link or an emphasis inside a
 * sentence stays inside the one message, marked `<name>…</name>`, so a translation can move it
 * where its language puts it. The marks become elements; the text is never read as HTML.
 */
import { Fragment, type ReactNode } from 'react';

export function richText(text: string, parts: Readonly<Record<string, (inner: string) => ReactNode>>): ReactNode {
  const out: ReactNode[] = [];
  const mark = /<([a-z]+)>(.*?)<\/\1>/gs;
  let at = 0;
  for (const m of text.matchAll(mark)) {
    const render = parts[m[1] as string];
    if (render === undefined) continue;
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(<Fragment key={out.length}>{render(m[2] as string)}</Fragment>);
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
