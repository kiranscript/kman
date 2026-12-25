// Generates the price table from three datasets and a reviewed file of max output values, and flags what a person should
// look at (ADR 0007). It reads files only; scripts/update-price-data.sh downloads the datasets.
//
//   node tools/ts/pricegen/main.ts generate --litellm f --genai f --modelsdev f
//   node tools/ts/pricegen/main.ts check --base old-table.json
//
// See docs/price-data.md. It needs nothing installed.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { check, flagsText } from "./check.ts";
import { generate, readReviewed, reportText } from "./generate.ts";
import { checkDatasets, readDatasets } from "./sources.ts";
import { checkTable, encodeTable, readTable, type Table } from "./table.ts";

const pricing = path.join(import.meta.dirname, "../../../internal/pricing");
const defaultTable = path.join(pricing, "table.json");
const defaultReviewed = path.join(pricing, "pricegen/maxoutput.json");
const defaultReport = path.join(pricing, "pricegen/disagreements.md");

export type Out = { stdout: (text: string) => void; stderr: (text: string) => void };

// Runs the command in args and returns the exit code.
export function run(args: string[], out: Out, now: Date): number {
  try {
    const [command, ...rest] = args;
    if (command === "generate") runGenerate(rest, out, now);
    else if (command === "check") runCheck(rest, out);
    else throw new Error("usage: pricegen generate|check [flags]");
    return 0;
  } catch (err) {
    out.stderr(`pricegen: ${(err as Error).message}\n`);
    return 1;
  }
}

function runGenerate(args: string[], out: Out, now: Date): void {
  const { values } = parseArgs({
    args,
    options: {
      litellm: { type: "string" }, // LiteLLM's model_prices_and_context_window.json
      genai: { type: "string" }, // genai-prices' prices/new_data/v2/data.json
      modelsdev: { type: "string" }, // models.dev's api.json
      reviewed: { type: "string", default: defaultReviewed },
      out: { type: "string", default: defaultTable },
      report: { type: "string", default: defaultReport },
    },
  });
  const { litellm, genai, modelsdev } = values;
  if (!litellm || !genai || !modelsdev) throw new Error("generate needs --litellm, --genai and --modelsdev");
  const read = (file: string): Buffer => fs.readFileSync(file);
  const inputs = { litellm: read(litellm), "genai-prices": read(genai), "models.dev": read(modelsdev), reviewed: read(values.reviewed) };
  const datasets = readDatasets(inputs, now);
  checkDatasets(datasets);
  const { table, report } = generate(inputs, now, datasets);
  checkTable(table);
  fs.writeFileSync(values.report, reportText(report));
  if (fs.existsSync(values.out) && samePrices(read(values.out), table)) {
    out.stderr("pricegen: no price changed; the table stays as it is\n");
    return;
  }
  fs.writeFileSync(values.out, encodeTable(table));
}

// Whether the table in old says the same as table, whatever its date and source hashes, which change every week.
function samePrices(old: Buffer, table: Table): boolean {
  let was: Table;
  try {
    was = readTable(old, false);
  } catch {
    return false; // whatever it is, it isn't this table
  }
  return encodeTable(was) === encodeTable({ ...table, generatedAt: was.generatedAt, sources: was.sources });
}

function runCheck(args: string[], out: Out): void {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: "string" }, // the table this one replaces; without it the table is compared with itself
      table: { type: "string", default: defaultTable },
      reviewed: { type: "string", default: defaultReviewed },
      github: { type: "boolean", default: false }, // also print GitHub Actions warnings
    },
  });
  const head = readChecked(values.table);
  const base = values.base ? readChecked(values.base) : head;
  const flags = check(base, head, readReviewed(fs.readFileSync(values.reviewed)));
  out.stdout(flagsText(flags));
  if (values.github) {
    const count = (kind: string): number => flags.filter((f) => f.kind === kind).length;
    const [changed, added, removed, equal] = [count("changed"), count("added"), count("removed"), count("max_output_equals_context")];
    if (changed + added + removed > 0) {
      out.stderr(`::warning title=Price data changed::${changed} values changed, ${added} models added, ${removed} removed. Review them in the job summary.\n`);
    }
    if (equal > 0) out.stderr(`::warning title=Max output equals the context window::${equal} models. See the job summary.\n`);
  }
  const failing = flags.filter((f) => f.fails).map((f) => `${f.section === "global" ? "" : f.section}/${f.model}`);
  if (failing.length > 0) {
    throw new Error(`a reviewed max output equals the context window, with no explanation in the reviewed file: ${failing.join(", ")}`);
  }
}

function readChecked(file: string): Table {
  try {
    const table = readTable(fs.readFileSync(file), true);
    checkTable(table);
    return table;
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`, { cause: err });
  }
}

if (import.meta.main) {
  const out: Out = { stdout: (text) => void process.stdout.write(text), stderr: (text) => void process.stderr.write(text) };
  process.exitCode = run(process.argv.slice(2), out, new Date());
}
