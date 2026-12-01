import fs from "node:fs";
import path from "node:path";
import {
  activeColumns,
  type BudgetRow,
  type ColumnSpec,
  DEFAULT_COLUMNS,
  type FewShotExample,
} from "./schema.js";

export const DEFAULT_CSV_PATH = "inbox.csv";
export const DEFAULT_CACHE_PATH = ".quaestor_cache.jsonl";

interface CheckpointEntry {
  source_file: string;
  rows: BudgetRow[];
}

function escapeCsvCell(value: string | number | undefined): string {
  const str = value === undefined || value === null ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsvRow(row: BudgetRow, keys: string[]): string {
  return `${keys.map((k) => escapeCsvCell(row[k])).join(",")}\n`;
}

/**
 * Appends `BudgetRow` records to `csvPath`.
 * Writes CSV headers only when the target file does not exist or has 0 bytes.
 */
export function appendRows(
  csvPath: string,
  rows: BudgetRow[],
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
): number {
  if (rows.length === 0) {
    return 0;
  }

  const dir = path.dirname(csvPath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }

  let isEmpty = true;
  if (fs.existsSync(csvPath)) {
    isEmpty = fs.statSync(csvPath).size === 0;
  }

  const keys = [...activeColumns(columns).map((c) => c.key), "source_file"];
  let payload = isEmpty ? `${keys.join(",")}\n` : "";
  for (const row of rows) {
    payload += formatCsvRow(row, keys);
  }

  fs.appendFileSync(csvPath, payload, "utf8");
  return rows.length;
}

export function loadCache(cachePath: string): Map<string, BudgetRow[]> {
  const map = new Map<string, BudgetRow[]>();
  if (!fs.existsSync(cachePath)) {
    return map;
  }

  const content = fs.readFileSync(cachePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as CheckpointEntry;
      if (parsed && typeof parsed.source_file === "string" && Array.isArray(parsed.rows)) {
        map.set(parsed.source_file, parsed.rows);
      }
    } catch {
      // Skip truncated/corrupt lines gracefully
    }
  }
  return map;
}

export function appendCache(
  cachePath: string,
  sourceFile: string,
  rows: BudgetRow[],
): void {
  const dir = path.dirname(cachePath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }

  const entry: CheckpointEntry = { source_file: sourceFile, rows };
  fs.appendFileSync(cachePath, `${JSON.stringify(entry)}\n`, "utf8");
}

export function clearCache(cachePath: string): void {
  if (fs.existsSync(cachePath)) {
    fs.unlinkSync(cachePath);
  }
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

/**
 * Reads verified past transactions from `inbox.csv` and selects up to `maxExamples`
 * diverse / text-relevant few-shot examples to guide classification.
 */
export function loadCsvExamples(
  csvPath: string,
  rawText = "",
  maxExamples = 8,
): FewShotExample[] {
  if (!fs.existsSync(csvPath)) {
    return [];
  }

  try {
    const content = fs.readFileSync(csvPath, "utf8");
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      return [];
    }

    const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
    const typeIdx = headers.indexOf("type");
    const catIdx = headers.indexOf("category");
    const amtIdx = headers.indexOf("amount");
    const detailsIdx =
      headers.indexOf("details") >= 0
        ? headers.indexOf("details")
        : headers.indexOf("merchant");

    if (catIdx < 0 || amtIdx < 0 || detailsIdx < 0) {
      return [];
    }

    const all: FewShotExample[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cells = parseCsvLine(lines[i]);
      const details = (cells[detailsIdx] ?? "").trim();
      const category = (cells[catIdx] ?? "").trim();
      const type = typeIdx >= 0 ? (cells[typeIdx] ?? "").trim() || "Expenses" : "Expenses";
      const amount = Number(cells[amtIdx] ?? "0");

      if (!details || !category || !Number.isFinite(amount) || amount <= 0) {
        continue;
      }
      all.push({ details, amount, type, category });
    }

    if (all.length === 0) return [];

    // Prefer recent unique-details examples that share words with `rawText`, plus 1 per category
    const lowerText = rawText.toLowerCase();
    const seenDetails = new Set<string>();
    const picked: FewShotExample[] = [];
    const seenCategories = new Set<string>();

    // Reverse scan (most recent rows first)
    const reversed = [...all].reverse();
    for (const ex of reversed) {
      if (picked.length >= maxExamples) break;
      const key = ex.details.toLowerCase();
      if (seenDetails.has(key)) continue;

      const words = key
        .split(/[\s\-_/]+/)
        .filter((w) => w.length >= 4);
      const overlaps =
        lowerText.length > 0 && words.some((w) => lowerText.includes(w));

      if (overlaps) {
        seenDetails.add(key);
        seenCategories.add(ex.category);
        picked.push(ex);
      }
    }

    // Fill remaining slots with diverse categories
    for (const ex of reversed) {
      if (picked.length >= maxExamples) break;
      const key = ex.details.toLowerCase();
      if (seenDetails.has(key)) continue;
      if (!seenCategories.has(ex.category)) {
        seenDetails.add(key);
        seenCategories.add(ex.category);
        picked.push(ex);
      }
    }

    return picked;
  } catch {
    return [];
  }
}
