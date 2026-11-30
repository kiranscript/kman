import { Box, Text, useInput } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import type { PickKind } from '../api.js';
import { cli } from '../commands.js';
import { plural, wrapLines } from '../format.js';
import { isChord } from '../keys.js';
import type { Pick } from '../incidents.js';
import { Command } from '../ui/command.js';
import { Panel, Wrapped } from '../ui/parts.js';
import { color, severityGlyph } from '../ui/theme.js';
import { useArmed } from '../ui/useArmed.js';

const labels: Record<PickKind, string> = { country: 'country', asn: 'ASN', client: 'client', network: 'network' };

/** Lines of a box's values before the rest are only counted. */
const VALUE_LINES = 2;

/**
 * The values on at most VALUE_LINES lines, saying how many do not fit, which `cut` tells:
 * ticking adds them all. No values are no lines, and nothing cut.
 */
export function valueLines(values: string[], width: number): { lines: string[]; cut: boolean } {
  const fits = (text: string) => {
    const lines = wrapLines(text, width, VALUE_LINES + 1);
    return lines.length <= VALUE_LINES ? lines : undefined;
  };
  if (values.length === 0) return { lines: [], cut: false };
  let best = { lines: [plural(values.length, 'value')], cut: true };
  // From the front, and only until the values alone are too long: an incident can have
  // seen thousands, which are not all to be wrapped to show a few.
  let head = '';
  for (let shown = 1; shown <= values.length; shown++) {
    head += `${shown > 1 ? ', ' : ''}${values[shown - 1]}`;
    if (!fits(head)) break;
    const more = values.length - shown;
    const lines = more ? fits(`${head}, +${more} more`) : fits(head);
    if (lines) best = { lines, cut: more > 0 };
  }
  return best;
}

/** The rows of the list of every value that are not the list: the border, a gap and the keys. */
const LIST_CHROME = 4;

/**
 * "This was me": the incident ends as a false positive, and the places it saw can be added
 * as known sources, a kind at a time. Nothing is ticked to begin with.
 */
export function ThisWasMeDialog({
  id,
  picks,
  ticked,
  width,
  height,
  busy,
  error,
  guardMs = 0,
  onListing,
  onTick,
  onConfirm,
  onCancel,
}: {
  id: number;
  /** Undefined until the incident's detail has loaded. */
  picks: Pick[] | undefined;
  /** The kinds ticked. They are held above, as what the incident saw can change under them. */
  ticked: ReadonlySet<PickKind>;
  width: number;
  height: number;
  busy: boolean;
  error?: string;
  guardMs?: number;
  /** Told whether every value of a kind is being listed. */
  onListing?: (listing: boolean) => void;
  onTick: (kind: PickKind) => void;
  onConfirm: (kinds: PickKind[], everyKey: boolean) => void;
  onCancel: () => void;
}) {
  const [cursor, setCursor] = useState(0);
  const [everyKey, setEveryKey] = useState(false);
  // Boxes that change under the cursor are a screen just shown: a key meant for the old
  // ones does nothing.
  const armed = useArmed(guardMs, JSON.stringify(picks));
  const boxes = picks ?? [];
  // The scope is the row under the boxes.
  const rows = boxes.length ? boxes.length + 1 : 0;
  const at = Math.min(cursor, Math.max(0, rows - 1));
  const kinds = boxes.filter((p) => !p.withheld && ticked.has(p.kind)).map((p) => p.kind);
  const panelWidth = Math.min(70, width);
  const valueW = panelWidth - 4 - 16;
  // Worked out when the values change, not at every key.
  const shown = useMemo(() => (picks ?? []).map((p) => valueLines(p.values, valueW)), [picks, valueW]);
  // The kind whose values are all listed, and how far down the list is.
  const [list, setList] = useState<{ kind: PickKind; top: number } | undefined>();
  const listed = boxes.find((p) => p.kind === list?.kind && !p.withheld);
  // A value to a line; what a long one runs on to is indented, so it does not read as another.
  const all = useMemo(
    () => (listed ? listed.values.flatMap((v) => wrapLines(v, panelWidth - 6, v.length).map((line, i) => (i ? `  ${line}` : line))) : []),
    [listed, panelWidth],
  );
  const room = Math.max(1, height - LIST_CHROME);
  const top = Math.max(0, Math.min(list?.top ?? 0, all.length - room));
  const listing = listed !== undefined;
  useEffect(() => {
    onListing?.(listing);
    return () => onListing?.(false);
  }, [listing, onListing]);
  // A list whose values went is closed for good: it does not open again unasked.
  useEffect(() => {
    if (list && !listed) setList(undefined);
  }, [list, listed]);
  /** Whether the box under the cursor has more values than it shows. */
  const more = shown[at]?.cut === true && boxes[at]?.withheld === false;

  useInput((input, key) => {
    if (busy) return;
    if (listed) {
      if (key.escape || (input === 'v' && !isChord(key))) return setList(undefined);
      if (isChord(key)) return;
      const by = key.upArrow || input === 'k' ? -1 : key.downArrow || input === 'j' ? 1 : key.pageUp ? -room : key.pageDown ? room : 0;
      if (by) setList({ kind: listed.kind, top: Math.max(0, Math.min(all.length - room, top + by)) });
      return;
    }
    if (key.escape) return onCancel();
    if (isChord(key)) return;
    if (key.upArrow || input === 'k') return setCursor(Math.max(0, at - 1));
    if (key.downArrow || input === 'j') return setCursor(Math.min(Math.max(0, rows - 1), at + 1));
    if (input === 'v' && more) return setList({ kind: boxes[at]!.kind, top: 0 });
    if (!armed() || !picks) return;
    if (key.return) return onConfirm(kinds, everyKey && kinds.length > 0);
    const onScope = at === boxes.length;
    if (onScope && (input === ' ' || key.leftArrow || key.rightArrow)) return setEveryKey((v) => !v);
    const box = boxes[at];
    if (input === ' ' && box && !box.withheld) onTick(box.kind);
  });

  const mark = (here: boolean) => (
    <Text bold color={color.accent}>
      {here ? '>' : ' '}{' '}
    </Text>
  );
  if (listed) {
    return (
      <Panel title={`Every ${labels[listed.kind]} #${id} saw (${listed.values.length})`} width={panelWidth} tone={color.accent}>
        {all.slice(top, top + room).map((line, i) => (
          <Text key={top + i} wrap="truncate-end">
            {line}
          </Text>
        ))}
        <Box marginTop={1}>
          <Text wrap="truncate-end">
            {all.length > room ? (
              <Text dimColor>
                lines {top + 1}–{top + room} of {all.length}   <Text bold color={color.key}>↑↓</Text> scroll   {''}
              </Text>
            ) : null}
            <Text bold color={color.key}>Esc</Text>
            <Text dimColor> back</Text>
          </Text>
        </Box>
      </Panel>
    );
  }
  return (
    <Panel title={`This was you? Incident #${id}`} width={panelWidth} tone={color.accent}>
      <Text wrap="wrap">It becomes a false positive. Tick what should not count as new:</Text>
      {!picks ? <Text dimColor>Loading what it saw…</Text> : null}
      {picks && boxes.length === 0 ? <Text dimColor>It saw nothing that can be added.</Text> : null}
      {boxes.map((p, n) => (
        <Box key={p.kind}>
          {mark(n === at)}
          <Box width={14} flexShrink={0}>
            <Text dimColor={p.withheld} bold={n === at}>
              {p.withheld ? ' – ' : ticked.has(p.kind) ? '[x]' : '[ ]'} {labels[p.kind]}
            </Text>
          </Box>
          <Box flexDirection="column">
            {p.withheld ? (
              <>
                <Text dimColor>unavailable: withheld while</Text>
                <Text dimColor>expose_client_addresses is off</Text>
              </>
            ) : (
              shown[n]!.lines.map((line, i) => <Text key={i}>{line}</Text>)
            )}
          </Box>
        </Box>
      ))}
      {boxes.length ? (
        <Box marginTop={1}>
          {mark(at === boxes.length)}
          <Text bold={at === boxes.length}>
            For {everyKey ? 'every key' : 'this key only'}
            <Text dimColor>  Space or ← → changes</Text>
          </Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text dimColor wrap="wrap">
          {kinds.length
            ? `Adds what is ticked as known sources, ${everyKey ? 'for every key' : 'for this key'}.`
            : // Run on a terminal, the command below asks whether to add every place it saw.
              `Nothing ticked: it adds no known source.${boxes.length ? ' A shell asks: answer N.' : ''}`}
        </Text>
      </Box>
      <Command marginTop={0}>{cli.thisWasMe(id, kinds, everyKey)}</Command>
      {error ? <Wrapped text={error} marker={`${severityGlyph.danger} `} width={panelWidth - 4} maxLines={3} tone={color.danger} /> : null}
      {busy ? (
        <Text dimColor>Resolving…</Text>
      ) : (
        <Text>
          <Text bold color={color.key}>Space</Text>
          <Text dimColor> tick   </Text>
          {more ? (
            <>
              <Text bold color={color.key}>v</Text>
              <Text dimColor> show all   </Text>
            </>
          ) : null}
          <Text bold color={color.key}>Enter</Text>
          <Text dimColor> resolve   </Text>
          <Text bold color={color.key}>Esc</Text>
          <Text dimColor> cancel</Text>
        </Text>
      )}
    </Panel>
  );
}
