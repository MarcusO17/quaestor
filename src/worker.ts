import fs from "node:fs";
import path from "node:path";
import * as exporter from "./exporter.js";
import { LlmClient } from "./llm.js";
import type { BudgetRow } from "./schema.js";
import { LlamaServer, type ServerConfig } from "./server.js";

export const SUPPORTED_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
]);

export type WorkerEvent =
  | { type: "server_starting" }
  | { type: "server_log"; line: string }
  | { type: "server_ready" }
  | { type: "processing_file"; index: number; total: number; filename: string }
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

      onEvent({ type: "processing_file", index: idx, total, filename });

      const cachedRows = cache.get(filename);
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
          client = new LlmClient(activeServer.baseUrl, job.serverConfig.model);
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
        const rows = await client!.extractRows(filePath, signal);
        exporter.appendCache(job.cachePath, filename, rows);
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
