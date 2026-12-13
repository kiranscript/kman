import type { components } from "../api/types.ts";

export type PriceOverrideSet = components["schemas"]["PriceOverrideSet"];
export type PriceOverride = components["schemas"]["PriceOverride"];
export type PriceModel = components["schemas"]["PriceModel"];
export type PriceDataStatus = components["schemas"]["PriceDataStatus"];
export type PriceOverrideImportResult = components["schemas"]["PriceOverrideImportResult"];

export interface UnpricedModelKey {
  id: string;
  name: string;
}

export interface UnpricedModel {
  model: string;
  upstream: string;
  preset?: string;
  refused: number;
  keys: UnpricedModelKey[];
  last_seen: string;
}

export interface SystemStatusResponse {
  version: string;
  commit: string;
  built_at: string;
  proxy_url: string;
  dashboard_url: string;
  key_source: string;
  can_rekey_online: boolean;
  rekey_guidance: string;
  demo: boolean;
  unpriced_models: UnpricedModel[];
}

export type PriceInputUnit = "usd" | "micro";

export interface PriceOverrideDraft {
  upstream: string;
  model: string;
  unit: PriceInputUnit;
  input: string;
  output: string;
  maxOutput: string;
  cached: string;
  cacheWrite: string;
  cacheWrite1h: string;
  audioInput: string;
  audioOutput: string;
  audioCached: string;
}

export type PriceOverrideFormErrors = Partial<Record<keyof PriceOverrideDraft, string>>;

export interface PriceImportParseResult {
  format: "json" | "csv";
  overrides: PriceOverrideSet[];
  errors: string[];
}

const MAX_MICRO_DOLLARS = 9_000_000_000_000_000;
const MAX_MODEL_BYTES = 256;

const OPTIONAL_RATE_FIELDS = [
  { draftKey: "cached", jsonKey: "cached_micro", usdCol: "cached_usd", label: "Cached input" },
  { draftKey: "cacheWrite", jsonKey: "cache_write_micro", usdCol: "cache_write_usd", label: "Cache write" },
  { draftKey: "cacheWrite1h", jsonKey: "cache_write_1h_micro", usdCol: "cache_write_1h_usd", label: "1h cache write" },
  { draftKey: "audioInput", jsonKey: "audio_input_micro", usdCol: "audio_input_usd", label: "Audio input" },
  { draftKey: "audioOutput", jsonKey: "audio_output_micro", usdCol: "audio_output_usd", label: "Audio output" },
  { draftKey: "audioCached", jsonKey: "audio_cached_micro", usdCol: "audio_cached_usd", label: "Audio cached" },
] as const;

type OptionalJsonKey = (typeof OPTIONAL_RATE_FIELDS)[number]["jsonKey"];

const ALLOWED_JSON_KEYS = new Set<string>([
  "upstream",
  "model",
  "input_micro",
  "output_micro",
  "max_output",
  ...OPTIONAL_RATE_FIELDS.map((f) => f.jsonKey),
]);

const ALLOWED_CSV_COLS = new Set<string>([
  "upstream",
  "model",
  "input_micro",
  "input_usd",
  "output_micro",
  "output_usd",
  "max_output",
  ...OPTIONAL_RATE_FIELDS.flatMap((f) => [f.jsonKey, f.usdCol]),
]);

function trimFraction(rem: number): string {
  let frac = String(rem).padStart(6, "0");
  while (frac.length > 2 && frac.endsWith("0")) {
    frac = frac.slice(0, -1);
  }
  return frac;
}

export function formatMicroRateUSD(micro = 0): string {
  const sign = micro < 0 ? "-" : "";
  const abs = Math.abs(micro);
  if (abs === 0) return "$0.00";
  const whole = Math.floor(abs / 1_000_000);
  const rem = abs % 1_000_000;
  if (rem === 0) {
    return `${sign}$${whole}.00`;
  }
  return `${sign}$${whole}.${trimFraction(rem)}`;
}

export function formatMicroInt(micro = 0): string {
  return `${micro.toLocaleString("en-US")} µ$`;
}

export function microToRateInput(micro: number | undefined, unit: PriceInputUnit): string {
  if (micro === undefined) return "";
  if (micro === 0) return "0";
  if (unit === "micro") return String(micro);
  const whole = Math.floor(micro / 1_000_000);
  const rem = micro % 1_000_000;
  if (rem === 0) return String(whole);
  return `${whole}.${trimFraction(rem)}`;
}

export function parsePriceAmount(
  raw: string,
  unit: PriceInputUnit,
  options: { required?: boolean; label?: string } = {},
): { micro?: number; error?: string } {
  const label = options.label ?? "Amount";
  const trimmed = raw.trim();
  if (trimmed === "") {
    return options.required ? { error: `${label} is required.` } : {};
  }

  if (unit === "micro") {
    if (trimmed.startsWith("-")) {
      return { error: `${label} must be non-negative (0 or greater).` };
    }
    if (!/^\d+$/.test(trimmed)) {
      return { error: `${label} must be a non-negative whole number of microdollars.` };
    }
    const val = Number(trimmed);
    if (!Number.isSafeInteger(val) || val > MAX_MICRO_DOLLARS) {
      return { error: `${label} is too large.` };
    }
    return { micro: val };
  }

  const withoutDollar = trimmed.startsWith("$") ? trimmed.slice(1).trim() : trimmed;
  if (withoutDollar === "" || withoutDollar.startsWith("-")) {
    return { error: `${label} must be non-negative (0 or greater), e.g. 2.50 or 0.` };
  }
  const parts = withoutDollar.split(".");
  if (parts.length > 2) {
    return { error: `${label} must be a valid USD amount with at most six decimal places.` };
  }
  const wholeStr = parts[0] ?? "";
  const fracStr = parts[1] ?? "";
  if (
    !/^\d+$/.test(wholeStr) ||
    (parts.length === 2 && (!/^\d+$/.test(fracStr) || fracStr.length > 6))
  ) {
    return { error: `${label} must be a valid USD amount with at most six decimal places.` };
  }
  const whole = Number.parseInt(wholeStr, 10);
  const frac = Number.parseInt(fracStr.padEnd(6, "0"), 10);
  if (!Number.isSafeInteger(whole) || whole > Math.floor(MAX_MICRO_DOLLARS / 1_000_000)) {
    return { error: `${label} is too large.` };
  }
  return { micro: whole * 1_000_000 + frac };
}

export function validateModelId(model: string): string | undefined {
  if (model === "") {
    return "Model ID is required.";
  }
  if (new TextEncoder().encode(model).length > MAX_MODEL_BYTES) {
    return `Model ID must be at most ${MAX_MODEL_BYTES} bytes.`;
  }
  for (let i = 0; i < model.length; i++) {
    const code = model.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || /\s/.test(model[i]!)) {
      return "Model ID cannot contain whitespace or control characters.";
    }
  }
  return undefined;
}

export function validateMaxOutput(raw: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { error: "Max output tokens is required." };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { error: "Max output tokens must be a whole integer of at least 1." };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    return { error: "Max output tokens must be at least 1." };
  }
  if (value > MAX_MICRO_DOLLARS) {
    return { error: "Max output tokens is too large." };
  }
  return { value };
}

export function buildPriceOverridePayload(draft: PriceOverrideDraft): {
  payload?: PriceOverrideSet;
  errors: PriceOverrideFormErrors;
} {
  const errors: PriceOverrideFormErrors = {};
  const model = draft.model.trim();
  const modelErr = validateModelId(model);
  if (modelErr) {
    errors.model = modelErr;
  }

  const input = parsePriceAmount(draft.input, draft.unit, {
    required: true,
    label: "Input price",
  });
  if (input.error) errors.input = input.error;

  const output = parsePriceAmount(draft.output, draft.unit, {
    required: true,
    label: "Output price",
  });
  if (output.error) errors.output = output.error;

  const maxOutput = validateMaxOutput(draft.maxOutput);
  if (maxOutput.error) errors.maxOutput = maxOutput.error;

  const optionalRates: Partial<Record<OptionalJsonKey, number>> = {};
  for (const field of OPTIONAL_RATE_FIELDS) {
    const parsed = parsePriceAmount(draft[field.draftKey], draft.unit, {
      required: false,
      label: field.label,
    });
    if (parsed.error) {
      errors[field.draftKey] = parsed.error;
    } else if (parsed.micro !== undefined) {
      optionalRates[field.jsonKey] = parsed.micro;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { errors };
  }

  const upstream = draft.upstream.trim();
  const payload: PriceOverrideSet = {
    ...(upstream ? { upstream } : {}),
    model,
    input_micro: input.micro!,
    output_micro: output.micro!,
    max_output: maxOutput.value!,
    ...optionalRates,
  };

  return { payload, errors };
}

function validateJsonMicroInt(
  value: unknown,
  label: string,
  { required, min = 0 }: { required: boolean; min?: number },
): { value?: number; error?: string } {
  if (value === undefined || value === null) {
    return required ? { error: `${label} is required.` } : {};
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return { error: `${label} must be a whole integer.` };
  }
  if (value < min) {
    return {
      error: min === 1 ? `${label} must be at least 1.` : `${label} must be non-negative.`,
    };
  }
  if (value > MAX_MICRO_DOLLARS) {
    return { error: `${label} is too large.` };
  }
  return { value };
}

function checkDuplicateTargets(overrides: PriceOverrideSet[], errors: string[]) {
  const seen = new Set<string>();
  overrides.forEach((item, idx) => {
    const scope = item.upstream ? `upstream "${item.upstream}"` : "install-wide";
    const key = `${item.upstream ?? ""}::${item.model}`;
    if (seen.has(key)) {
      errors.push(`Row ${idx + 1}: duplicate override for "${item.model}" (${scope}).`);
    } else {
      seen.add(key);
    }
  });
}

function parseJsonImport(rawText: string): PriceImportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      format: "json",
      overrides: [],
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : "parse failed"}.`],
    };
  }

  let rows: unknown;
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === "object" && "overrides" in parsed) {
    rows = (parsed as { overrides: unknown }).overrides;
  } else {
    return {
      format: "json",
      overrides: [],
      errors: ['JSON must be an array of overrides or an object with an "overrides" array.'],
    };
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      format: "json",
      overrides: [],
      errors: ["JSON import must contain at least one override."],
    };
  }

  const overrides: PriceOverrideSet[] = [];
  const errors: string[] = [];

  rows.forEach((entry, index) => {
    const rowLabel = `Row ${index + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${rowLabel}: must be a JSON object.`);
      return;
    }
    const obj = entry as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_JSON_KEYS.has(key)) {
        errors.push(`${rowLabel}: unknown field "${key}".`);
      }
    }

    const upstreamRaw = obj.upstream;
    let upstream = "";
    if (upstreamRaw !== undefined && upstreamRaw !== null) {
      if (typeof upstreamRaw !== "string") {
        errors.push(`${rowLabel}: "upstream" must be a string.`);
      } else {
        upstream = upstreamRaw.trim();
      }
    }

    const modelRaw = obj.model;
    const model = typeof modelRaw === "string" ? modelRaw : "";
    if (typeof modelRaw !== "string") {
      errors.push(`${rowLabel}: "model" must be a string.`);
    } else {
      const modelErr = validateModelId(model);
      if (modelErr) errors.push(`${rowLabel}: ${modelErr}`);
    }

    const inputRes = validateJsonMicroInt(obj.input_micro, "input_micro", { required: true });
    if (inputRes.error) errors.push(`${rowLabel}: ${inputRes.error}`);

    const outputRes = validateJsonMicroInt(obj.output_micro, "output_micro", { required: true });
    if (outputRes.error) errors.push(`${rowLabel}: ${outputRes.error}`);

    const maxOutRes = validateJsonMicroInt(obj.max_output, "max_output", {
      required: true,
      min: 1,
    });
    if (maxOutRes.error) errors.push(`${rowLabel}: ${maxOutRes.error}`);

    const optionalRates: Partial<Record<OptionalJsonKey, number>> = {};
    for (const field of OPTIONAL_RATE_FIELDS) {
      const opt = validateJsonMicroInt(obj[field.jsonKey], field.jsonKey, { required: false });
      if (opt.error) {
        errors.push(`${rowLabel}: ${opt.error}`);
      } else if (opt.value !== undefined) {
        optionalRates[field.jsonKey] = opt.value;
      }
    }

    if (
      inputRes.value !== undefined &&
      outputRes.value !== undefined &&
      maxOutRes.value !== undefined &&
      typeof modelRaw === "string" &&
      !validateModelId(model)
    ) {
      overrides.push({
        ...(upstream ? { upstream } : {}),
        model,
        input_micro: inputRes.value,
        output_micro: outputRes.value,
        max_output: maxOutRes.value,
        ...optionalRates,
      });
    }
  });

  if (errors.length === 0) {
    checkDuplicateTargets(overrides, errors);
  }

  return {
    format: "json",
    overrides: errors.length === 0 ? overrides : [],
    errors,
  };
}

function parseCSVLines(text: string): { rows: string[][]; error?: string } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (cell.length > 0) {
        return { rows: [], error: "Invalid CSV quoting inside an unquoted cell." };
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    return { rows: [], error: "Unterminated quoted field in CSV." };
  }

  row.push(cell);
  if (row.some((c) => c.trim() !== "")) {
    rows.push(row);
  }
  return { rows };
}

function parseCsvImport(rawText: string): PriceImportParseResult {
  const parsed = parseCSVLines(rawText);
  if (parsed.error) {
    return { format: "csv", overrides: [], errors: [parsed.error] };
  }
  if (parsed.rows.length < 2) {
    return {
      format: "csv",
      overrides: [],
      errors: ["CSV import must include a header row and at least one data row."],
    };
  }

  const headers = parsed.rows[0]!.map((h) => h.trim().toLowerCase());
  const errors: string[] = [];
  const colIndex = new Map<string, number>();

  headers.forEach((h, idx) => {
    if (!h) {
      errors.push(`Header column ${idx + 1} is empty.`);
      return;
    }
    if (!ALLOWED_CSV_COLS.has(h)) {
      errors.push(`Unknown column "${h}".`);
      return;
    }
    if (colIndex.has(h)) {
      errors.push(`Duplicate column "${h}".`);
      return;
    }
    colIndex.set(h, idx);
  });

  if (!colIndex.has("model")) errors.push('Missing required column "model".');
  if (!colIndex.has("max_output")) errors.push('Missing required column "max_output".');

  const hasInputMicro = colIndex.has("input_micro");
  const hasInputUsd = colIndex.has("input_usd");
  if (!hasInputMicro && !hasInputUsd) {
    errors.push('Missing required column "input_micro" or "input_usd".');
  } else if (hasInputMicro && hasInputUsd) {
    errors.push('Specify either "input_micro" or "input_usd", not both.');
  }

  const hasOutputMicro = colIndex.has("output_micro");
  const hasOutputUsd = colIndex.has("output_usd");
  if (!hasOutputMicro && !hasOutputUsd) {
    errors.push('Missing required column "output_micro" or "output_usd".');
  } else if (hasOutputMicro && hasOutputUsd) {
    errors.push('Specify either "output_micro" or "output_usd", not both.');
  }

  for (const field of OPTIONAL_RATE_FIELDS) {
    if (colIndex.has(field.jsonKey) && colIndex.has(field.usdCol)) {
      errors.push(`Specify either "${field.jsonKey}" or "${field.usdCol}", not both.`);
    }
  }

  if (errors.length > 0) {
    return { format: "csv", overrides: [], errors };
  }

  const overrides: PriceOverrideSet[] = [];

  for (let i = 1; i < parsed.rows.length; i++) {
    const row = parsed.rows[i]!;
    const rowNum = i + 1;
    if (row.length !== headers.length) {
      errors.push(`Row ${rowNum}: expected ${headers.length} columns, got ${row.length}.`);
      continue;
    }

    const cell = (name: string) => {
      const idx = colIndex.get(name);
      return idx === undefined ? "" : (row[idx] ?? "").trim();
    };

    const upstream = cell("upstream");
    const model = cell("model");
    const modelErr = validateModelId(model);
    if (modelErr) errors.push(`Row ${rowNum}: ${modelErr}`);

    const inputRes = hasInputMicro
      ? parsePriceAmount(cell("input_micro"), "micro", { required: true, label: "input_micro" })
      : parsePriceAmount(cell("input_usd"), "usd", { required: true, label: "input_usd" });
    if (inputRes.error) errors.push(`Row ${rowNum}: ${inputRes.error}`);

    const outputRes = hasOutputMicro
      ? parsePriceAmount(cell("output_micro"), "micro", { required: true, label: "output_micro" })
      : parsePriceAmount(cell("output_usd"), "usd", { required: true, label: "output_usd" });
    if (outputRes.error) errors.push(`Row ${rowNum}: ${outputRes.error}`);

    const maxOutRes = validateMaxOutput(cell("max_output"));
    if (maxOutRes.error) errors.push(`Row ${rowNum}: ${maxOutRes.error}`);

    const optionalRates: Partial<Record<OptionalJsonKey, number>> = {};
    for (const field of OPTIONAL_RATE_FIELDS) {
      if (colIndex.has(field.jsonKey)) {
        const res = parsePriceAmount(cell(field.jsonKey), "micro", {
          required: false,
          label: field.jsonKey,
        });
        if (res.error) errors.push(`Row ${rowNum}: ${res.error}`);
        else if (res.micro !== undefined) optionalRates[field.jsonKey] = res.micro;
      } else if (colIndex.has(field.usdCol)) {
        const res = parsePriceAmount(cell(field.usdCol), "usd", {
          required: false,
          label: field.usdCol,
        });
        if (res.error) errors.push(`Row ${rowNum}: ${res.error}`);
        else if (res.micro !== undefined) optionalRates[field.jsonKey] = res.micro;
      }
    }

    if (
      !modelErr &&
      inputRes.micro !== undefined &&
      outputRes.micro !== undefined &&
      maxOutRes.value !== undefined
    ) {
      overrides.push({
        ...(upstream ? { upstream } : {}),
        model,
        input_micro: inputRes.micro,
        output_micro: outputRes.micro,
        max_output: maxOutRes.value,
        ...optionalRates,
      });
    }
  }

  if (errors.length === 0) {
    checkDuplicateTargets(overrides, errors);
  }

  return {
    format: "csv",
    overrides: errors.length === 0 ? overrides : [],
    errors,
  };
}

export function parsePriceOverrideImport(
  rawText: string,
  formatHint: "auto" | "json" | "csv" = "auto",
): PriceImportParseResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      format: formatHint === "csv" ? "csv" : "json",
      overrides: [],
      errors: ["Paste or upload JSON or CSV price overrides to preview and import."],
    };
  }

  const useJson =
    formatHint === "json" ||
    (formatHint === "auto" && (trimmed.startsWith("[") || trimmed.startsWith("{")));

  return useJson ? parseJsonImport(trimmed) : parseCsvImport(trimmed);
}
