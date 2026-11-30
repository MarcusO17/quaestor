import fs from "node:fs";
import path from "node:path";
import {
  activeColumns,
  type BudgetRow,
  type ColumnSpec,
  DEFAULT_COLUMNS,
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
