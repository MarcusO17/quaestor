import fs from "node:fs";
import path from "node:path";
import * as exporter from "./exporter.js";
import { LlmClient } from "./llm.js";
import {
  type BudgetRow,
  type ColumnSpec,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
} from "./schema.js";
import { LlamaServer, type ServerConfig } from "./server.js";

export const SUPPORTED_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
  ".pdf",
]);

export type WorkerEvent =
  | { type: "server_starting" }
  | { type: "server_log"; line: string }
  | { type: "server_ready" }
  | { type: "processing_file"; index: number; total: number; filename: string }
  | { type: "file_log"; filename: string; text: string }
  | {
      type: "stream_update";
      filename: string;
      page: number;
      totalPages: number;
      tokens: number;
      tokPerSec: number;
      preview: string;
    }
  | {
      type: "file_succeeded";
      filename: string;
      rows: BudgetRow[];
      fromCache: boolean;
    }
  | { type: "file_failed"; filename: string; error: string }
  | {
      type: "batch_finished";
      totalFiles: number;
      succeeded: number;
      failed: number;
      cancelled: boolean;
    }
  | { type: "fatal_error"; error: string };

export interface BatchJob {
  files: string[];
  cachePath: string;
  useCache: boolean;
  serverConfig: ServerConfig;
  columns?: ColumnSpec[];
  categories?: string[];
  /** Optional 1-based page selection per PDF file (keyed by full path or basename). */
  pdfPages?: Record<string, number[]>;
  /** Optional background-warmed server owned by the caller (not stopped on batch end). */
  sharedServer?: Promise<LlamaServer>;
}

export function isSupportedImage(filePath: string): boolean {
  try {
    return (
      fs.statSync(filePath).isFile() &&
      SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase())
    );
  } catch {
    return false;
  }
}

export function scanImages(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const images: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    if (SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      images.push(full);
    }
  }
  images.sort((a, b) => a.localeCompare(b));
  return images;
}

export function collectInputImages(inputs: string[]): string[] {
  const unique = new Set<string>();
  for (const input of inputs) {
    if (!fs.existsSync(input)) continue;
    const stat = fs.statSync(input);
    if (stat.isDirectory()) {
      for (const img of scanImages(input)) {
        unique.add(path.resolve(img));
      }
    } else if (isSupportedImage(input)) {
      unique.add(path.resolve(input));
    }
  }
  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}

export async function runBatch(
  job: BatchJob,
  onEvent: (ev: WorkerEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const total = job.files.length;
  if (total === 0) {
    onEvent({
      type: "batch_finished",
      totalFiles: 0,
      succeeded: 0,
      failed: 0,
      cancelled: false,
    });
    return;
  }

  const cache = job.useCache ? exporter.loadCache(job.cachePath) : new Map<string, BudgetRow[]>();
  let ownedServer: LlamaServer | null = null;
  let activeServer: LlamaServer | null = null;
  let client: LlmClient | null = null;

  let succeeded = 0;
  let failed = 0;
  let cancelled = false;

  try {
    for (let idx = 0; idx < total; idx++) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      const filePath = job.files[idx];
      const filename = path.basename(filePath);
      const selectedPages =
        job.pdfPages?.[filePath] ?? job.pdfPages?.[filename];
      const cacheKey =
        selectedPages && selectedPages.length > 0
          ? `${filename}#p${selectedPages.join(",")}`
          : filename;

      onEvent({ type: "processing_file", index: idx, total, filename });

      const cachedRows = cache.get(cacheKey);
      if (cachedRows) {
        succeeded++;
        onEvent({
          type: "file_succeeded",
          filename,
          rows: cachedRows,
          fromCache: true,
        });
        continue;
      }

      if (!activeServer) {
        onEvent({ type: "server_starting" });
        try {
          if (job.sharedServer) {
            activeServer = await job.sharedServer;
          } else {
            ownedServer = await LlamaServer.start(
              job.serverConfig,
              signal,
              (line) => onEvent({ type: "server_log", line }),
            );
            activeServer = ownedServer;
          }
          client = new LlmClient(
            activeServer.baseUrl,
            job.serverConfig.model,
            job.columns ?? DEFAULT_COLUMNS,
            job.categories ?? DEFAULT_CATEGORIES,
          );
          onEvent({ type: "server_ready" });
        } catch (err) {
          if (signal?.aborted) {
            cancelled = true;
            break;
          }
          onEvent({
            type: "fatal_error",
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
      }

      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      try {
        const rows = await client!.extractRows(
          filePath,
          signal,
          (update) => {
            if (update.type === "log") {
              onEvent({ type: "file_log", filename, text: update.text });
            } else {
              onEvent({
                type: "stream_update",
                filename,
                page: update.page,
                totalPages: update.totalPages,
                tokens: update.tokens,
                tokPerSec: update.tokPerSec,
                preview: update.preview,
              });
            }
          },
          selectedPages,
        );
        exporter.appendCache(job.cachePath, cacheKey, rows);
        succeeded++;
        onEvent({
          type: "file_succeeded",
          filename,
          rows,
          fromCache: false,
        });
      } catch (err) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        failed++;
        onEvent({
          type: "file_failed",
          filename,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    if (ownedServer) {
      ownedServer.stop();
    }
  }

  onEvent({
    type: "batch_finished",
    totalFiles: total,
    succeeded,
    failed,
    cancelled,
  });
}
