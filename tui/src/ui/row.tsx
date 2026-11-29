// One line of a list. The selected line of the focused panel is a solid blue bar
// across the whole width (inverse without colour); in an unfocused panel the
// selected line is only bold, as in lazygit. The text on the bar is the default
// foreground, as a colour such as red on blue is hard to read: its marks and words
// still say how severe it is.
import { Text } from 'ink';
import { graphemes, graphemeWidth, textWidth } from '../format.js';
import { color } from './theme.js';

export interface Seg {
  t: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
  /** It parts two items of a line, so a line that would open with it leaves it out. */
  separator?: boolean;
}

const len = (segs: Seg[]) => segs.reduce((n, s) => n + textWidth(s.t), 0);

/** The segments cut to `max` cells, ending in an ellipsis when cut. */
function clip(segs: Seg[], max: number): Seg[] {
  if (len(segs) <= max) return segs;
  const out: Seg[] = [];
  let left = Math.max(0, max - 1);
  for (const s of segs) {
    const w = textWidth(s.t);
    if (w >= left) {
      let used = 0;
      let text = '';
      for (const ch of graphemes(s.t)) {
        if (used + graphemeWidth(ch) > left) break;
        text += ch;
        used += graphemeWidth(ch);
      }
      out.push({ ...s, t: text + '…' });
      return out;
    }
    out.push(s);
    left -= w;
  }
  return out;
}

export function Row({
  left,
  right = [],
  width,
  selected,
  focused,
}: {
  left: Seg[];
  right?: Seg[];
  width: number;
  selected?: boolean;
  focused?: boolean;
}) {
  // The right side goes first when there is no room for both.
  const rightW = len(right);
  const keepRight = width - rightW >= Math.min(len(left), 8);
  const r = keepRight ? right : [];
  const l = clip(left, Math.max(0, width - len(r) - (r.length ? 1 : 0)));
  const gap = Math.max(0, width - len(l) - len(r));
  const on = Boolean(selected && focused);
  const part = (s: Seg, i: number) => (
    <Text key={i} color={on ? undefined : s.color} dimColor={s.dim && !on} bold={s.bold}>
      {s.t}
    </Text>
  );
  return (
    <Text backgroundColor={on ? color.selected : undefined} inverse={on && color.selected === undefined} bold={selected}>
      {l.map(part)}
      {' '.repeat(gap)}
      {r.map(part)}
    </Text>
  );
}
