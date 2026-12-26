// Compares a table with the one it replaces, and lists what a person should look at.
import { sortedNames } from "./json.ts";
import { globalPresets, type Reviewed } from "./generate.ts";
import { type Key, keyOf } from "./sources.ts";
import { type Entry, entryParts, type Section, type Table } from "./table.ts";

export type Flag = {
  kind: "changed" | "added" | "removed" | "max_output_equals_context";
  section: string; // a preset, or global
  model: string;
  changed?: { value: string; old: string; new: string };
  fails: boolean; // the check fails on it, rather than asking for a look
};

// A reviewed max output equal to the context window fails unless the reviewed file explains it: the review exists to
// catch exactly that. Everything else is for a person to look at.
export function check(base: Table, head: Table, reviewed: Map<Key, Reviewed>): Flag[] {
  const flags: Flag[] = [];
  const compare = (section: string, before: Section, after: Section, keysOf: (model: string) => Key[]): void => {
    for (const model of sortedNames(after.keys())) {
      const entry = after.get(model)!;
      if (entry.maxOutput > 0n && entry.maxOutput === entry.context) {
        const review = keysOf(model).map((key) => reviewed.get(key)).find((r) => r !== undefined);
        flags.push({ kind: "max_output_equals_context", section, model, fails: entry.reviewed && !review?.equalsContext });
      }
      const old = before.get(model);
      if (old === undefined) flags.push({ kind: "added", section, model, fails: false });
      else flags.push(...changes(old, entry).map((changed): Flag => ({ kind: "changed", section, model, changed, fails: false })));
    }
    for (const model of sortedNames(before.keys())) {
      if (!after.has(model)) flags.push({ kind: "removed", section, model, fails: false });
    }
  };
  compare("global", base.global, head.global, (model) => globalPresets.map((preset) => keyOf(preset, model)));
  for (const preset of sortedNames(new Set([...base.presets.keys(), ...head.presets.keys()]))) {
    compare(preset, base.presets.get(preset) ?? new Map(), head.presets.get(preset) ?? new Map(), (model) => [keyOf(preset, model)]);
  }
  return flags;
}

// Compares two entries value by value, as the table's file states them.
function changes(old: Entry, now: Entry): { value: string; old: string; new: string }[] {
  const [before, after] = [new Map(entryParts(old)), new Map(entryParts(now))];
  return sortedNames(new Set([...before.keys(), ...after.keys()]))
    .filter((value) => before.get(value) !== after.get(value))
    .map((value) => ({ value, old: before.get(value) ?? "", new: after.get(value) ?? "" }));
}

// The flags as the Markdown a reviewer reads, in the weekly pull request and in CI's job summary.
export function flagsText(flags: Flag[]): string {
  const cell = (value: string): string => (value === "" ? "(none)" : value.replaceAll("|", "\\|")); // keeps a value on one row
  const changed = flags.flatMap((f) => (f.changed ? [`| ${f.section} | \`${f.model}\` | ${f.changed.value} | ${cell(f.changed.old)} | ${cell(f.changed.new)} |\n`] : []));
  const list = (kind: Flag["kind"], title: string): string => {
    const those = flags.filter((f) => f.kind === kind);
    if (those.length === 0) return "";
    return `\n### ${title} (${those.length})\n\n${those.map((f) => `- ${f.section} \`${f.model}\`${f.fails ? " **(reviewed, not explained: fails)**" : ""}\n`).join("")}`;
  };
  return (
    (changed.length === 0 ? "No value changed.\n" : `### Values changed (${changed.length})\n\n| Section | Model | Value | Old | New |\n|---|---|---|---|---|\n${changed.join("")}`) +
    list("added", "Models added") +
    list("removed", "Models removed") +
    list("max_output_equals_context", "Max output equal to the context window")
  );
}
