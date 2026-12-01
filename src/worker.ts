import fs from "node:fs";
import path from "node:path";
import * as exporter from "./exporter.js";
import { encodeNormalizedJpegDataUrl, LlmClient, type LlmProgress } from "./llm.js";
import {
  extractPdfPagesText,
  isPdfFile,
  renderPdfPageToPng,
} from "./pdf.js";
import {
  type BudgetRow,
  type ColumnSpec,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
  type PromptProfileId,
} from "./schema.js";
import { LlamaServer, type ServerConfig } from "./server.js";

const MIN_DIGITAL_PDF_CHARS = 40;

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
  | { type: "server_starting"; passLabel: string; model: string }
  | { type: "server_log"; line: string }
  | { type: "server_ready"; passLabel: string; model: string }
  | { type: "processing_file"; index: number; total: number; filename: string }
  | { type: "file_log"; filename: string; text: string }
  | {
      type: "stream_update";
      filename: string;
      passLabel: string;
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
  outputCsv?: string;
  useCache: boolean;
  serverConfig: ServerConfig;
  /** Whether to run Pass 2 Refine/Enrich during the batch. */
  enableRefine?: boolean;
  /** Pass 2 text-only refine model (e.g. `ggml-org/Qwen3.5-4B-GGUF:Q4_K_M`). */
  refineModel?: string;
  columns?: ColumnSpec[];
  categories?: string[];
  categoryHints?: Record<string, string>;
  promptProfile?: PromptProfileId;
  personalRules?: string[];
  customPromptNote?: string;
  /** Optional 1-based page selection per PDF file (keyed by full path or basename). */
  pdfPages?: Record<string, number[]>;
}

export interface RefineJob {
  rows: BudgetRow[];
  outputCsv?: string;
  serverConfig: ServerConfig;
  refineModel: string;
  columns?: ColumnSpec[];
  categories?: string[];
  categoryHints?: Record<string, string>;
  personalRules?: string[];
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

interface PendingPage {
  pageNumber: number;
  text?: string;
  imageDataUrl?: string;
}

interface PendingFileWork {
  index: number;
  filePath: string;
  filename: string;
  cacheKey: string;
  isPdf: boolean;
  pages: PendingPage[];
  error?: string;
}

/**
 * Memory-flat sequential 2-pass batch processor:
 *  - Phase 1 (Vision OCR): runs ONLY on photos & scanned PDFs (digital PDFs extract text via MuPDF in ~5ms).
 *    Then stops Pass 1 `llama-server` and waits for exit so VRAM/port are freed.
 *  - Phase 2 (Refine / Structure, e.g. Qwen3.5 4B Q4_K_M): launches text-only `llama-server`,
 *    converts all raw page text into clean structured JSON rows, then stops `llama-server`.
 */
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

  const cache = job.useCache
    ? exporter.loadCache(job.cachePath)
    : new Map<string, BudgetRow[]>();

  const refineModelRaw = (job.refineModel ?? "").trim();
  const useTwoPass =
    job.enableRefine !== false &&
    refineModelRaw.length > 0 &&
    refineModelRaw.toLowerCase() !== "none";

  const clientOpts = {
    columns: job.columns ?? DEFAULT_COLUMNS,
    categories: job.categories ?? DEFAULT_CATEGORIES,
    categoryHints: job.categoryHints,
    examplesProvider: job.outputCsv
      ? (rawText: string) => exporter.loadCsvExamples(job.outputCsv!, rawText, 8)
      : undefined,
    promptProfile: job.promptProfile,
    personalRules: job.personalRules,
    customPromptNote: job.customPromptNote,
  };

  let succeeded = 0;
  let failed = 0;
  let cancelled = false;

  const pendingWork: PendingFileWork[] = [];

  // Step 0: Check cache & inspect PDFs for embedded selectable text (0 MB VRAM)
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

    const cachedRows = cache.get(cacheKey);
    if (cachedRows) {
      onEvent({ type: "processing_file", index: idx, total, filename });
      succeeded++;
      onEvent({
        type: "file_succeeded",
        filename,
        rows: cachedRows,
        fromCache: true,
      });
      continue;
    }

    const pdf = isPdfFile(filePath);
    const pages: PendingPage[] = [];

    try {
      if (pdf) {
        const extracted = extractPdfPagesText(filePath, selectedPages);
        for (const item of extracted) {
          const nonWsLen = item.text.replace(/\s+/g, "").length;
          if (nonWsLen >= MIN_DIGITAL_PDF_CHARS) {
            onEvent({
              type: "file_log",
              filename,
              text: `${filename} p${item.pageNumber}: digital PDF text (${item.text.length} chars) — skipping Pass 1 Vision OCR`,
            });
            pages.push({ pageNumber: item.pageNumber, text: item.text });
          } else {
            onEvent({
              type: "file_log",
              filename,
              text: `${filename} p${item.pageNumber}: scanned PDF — queued for Pass 1 Vision OCR`,
            });
            const png = renderPdfPageToPng(filePath, item.pageNumber, 150);
            const imageDataUrl = await encodeNormalizedJpegDataUrl(png);
            pages.push({ pageNumber: item.pageNumber, imageDataUrl });
          }
        }
      } else {
        const imageDataUrl = await encodeNormalizedJpegDataUrl(filePath);
        pages.push({ pageNumber: 1, imageDataUrl });
      }
      pendingWork.push({
        index: idx,
        filePath,
        filename,
        cacheKey,
        isPdf: pdf,
        pages,
      });
    } catch (err) {
      failed++;
      onEvent({
        type: "file_failed",
        filename,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (cancelled || pendingWork.length === 0) {
    onEvent({
      type: "batch_finished",
      totalFiles: total,
      succeeded,
      failed,
      cancelled,
    });
    return;
  }

  const forwardProgress =
    (filename: string) => (update: LlmProgress) => {
      if (update.type === "log") {
        onEvent({ type: "file_log", filename, text: update.text });
      } else {
        onEvent({
          type: "stream_update",
          filename,
          passLabel: update.passLabel,
          page: update.page,
          totalPages: update.totalPages,
          tokens: update.tokens,
          tokPerSec: update.tokPerSec,
          preview: update.preview,
        });
      }
    };

  const needsVisionPass = pendingWork.some((w) =>
    w.pages.some((p) => Boolean(p.imageDataUrl)),
  );

  // =========================================================================
  // PASS 1: Vision OCR (ONLY if at least one photo or scanned PDF needs OCR)
  // =========================================================================
  if (needsVisionPass) {
    const passLabel = useTwoPass ? "Pass 1 (Vision OCR)" : "Single-Pass (Vision)";
    onEvent({
      type: "server_starting",
      passLabel,
      model: job.serverConfig.model,
    });

    let visionServer: LlamaServer | null = null;
    try {
      visionServer = await LlamaServer.start(
        job.serverConfig,
        signal,
        (line) => onEvent({ type: "server_log", line }),
      );
      onEvent({
        type: "server_ready",
        passLabel,
        model: job.serverConfig.model,
      });

      const visionClient = new LlmClient(
        visionServer.baseUrl,
        job.serverConfig.model,
        clientOpts,
      );

      for (const work of pendingWork) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        const imagePages = work.pages.filter((p) => Boolean(p.imageDataUrl));
        if (imagePages.length === 0) continue;

        onEvent({
          type: "processing_file",
          index: work.index,
          total,
          filename: work.filename,
        });

        try {
          if (useTwoPass) {
            for (const page of imagePages) {
              const start = Date.now();
              const { text, tokens } = await visionClient.transcribeImage(
                page.imageDataUrl!,
                page.pageNumber,
                work.pages.length,
                signal,
                forwardProgress(work.filename),
              );
              const secs = Math.max(0.1, (Date.now() - start) / 1000);
              onEvent({
                type: "file_log",
                filename: work.filename,
                text: `Pass 1 OCR ${work.filename}${work.isPdf ? ` p${page.pageNumber}` : ""}: ${text.length} chars in ${secs.toFixed(1)}s (${tokens} tok)`,
              });
              page.text = text;
              page.imageDataUrl = undefined;
            }
          } else {
            // Single-pass mode (Pass 2 disabled)
            const allRows: BudgetRow[] = [];
            for (const page of work.pages) {
              if (page.imageDataUrl) {
                const { rows } = await visionClient.structureFromImage(
                  page.imageDataUrl,
                  work.filename,
                  work.isPdf,
                  page.pageNumber,
                  work.pages.length,
                  signal,
                  forwardProgress(work.filename),
                );
                allRows.push(...rows);
              } else if (page.text) {
                const { rows } = await visionClient.structureFromText(
                  page.text,
                  work.filename,
                  work.isPdf,
                  page.pageNumber,
                  work.pages.length,
                  signal,
                  forwardProgress(work.filename),
                );
                allRows.push(...rows);
              }
            }
            exporter.appendCache(job.cachePath, work.cacheKey, allRows);
            succeeded++;
            onEvent({
              type: "file_succeeded",
              filename: work.filename,
              rows: allRows,
              fromCache: false,
            });
            work.pages = [];
          }
        } catch (err) {
          if (signal?.aborted) {
            cancelled = true;
            break;
          }
          work.error = err instanceof Error ? err.message : String(err);
          failed++;
          onEvent({
            type: "file_failed",
            filename: work.filename,
            error: work.error,
          });
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        cancelled = true;
      } else {
        onEvent({
          type: "fatal_error",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    } finally {
      if (visionServer) {
        onEvent({
          type: "file_log",
          filename: "server",
          text: "Stopping Pass 1 llama-server to free VRAM before Pass 2...",
        });
        await visionServer.stopAndWait();
      }
    }
  }

  if (cancelled) {
    onEvent({
      type: "batch_finished",
      totalFiles: total,
      succeeded,
      failed,
      cancelled: true,
    });
    return;
  }

  // =========================================================================
  // PASS 2: Text-Only Refine & Structure (e.g. Qwen3.5 4B Q4_K_M)
  // =========================================================================
  const readyForPass2 = pendingWork.filter(
    (w) => !w.error && w.pages.length > 0,
  );

  if (readyForPass2.length > 0) {
    const pass2Model = useTwoPass ? refineModelRaw : job.serverConfig.model;
    const pass2Config: ServerConfig = {
      ...job.serverConfig,
      model: pass2Model,
    };
    const passLabel = useTwoPass
      ? `Pass 2 (${path.basename(pass2Model)})`
      : "Text Structure";

    onEvent({
      type: "server_starting",
      passLabel,
      model: pass2Model,
    });

    let refineServer: LlamaServer | null = null;
    try {
      refineServer = await LlamaServer.start(
        pass2Config,
        signal,
        (line) => onEvent({ type: "server_log", line }),
      );
      onEvent({
        type: "server_ready",
        passLabel,
        model: pass2Model,
      });

      const refineClient = new LlmClient(
        refineServer.baseUrl,
        pass2Model,
        clientOpts,
      );

      for (const work of readyForPass2) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }

        onEvent({
          type: "processing_file",
          index: work.index,
          total,
          filename: work.filename,
        });

        try {
          const allRows: BudgetRow[] = [];
          for (const page of work.pages) {
            if (!page.text) continue;
            const start = Date.now();
            const { rows, tokens } = await refineClient.structureFromText(
              page.text,
              work.filename,
              work.isPdf,
              page.pageNumber,
              work.pages.length,
              signal,
              forwardProgress(work.filename),
            );
            const secs = Math.max(0.1, (Date.now() - start) / 1000);
            const tps = (tokens / secs).toFixed(1);
            onEvent({
              type: "file_log",
              filename: work.filename,
              text: `Pass 2 ${work.filename}${work.isPdf ? ` p${page.pageNumber}` : ""}: ${rows.length} row(s) in ${secs.toFixed(1)}s (${tokens} tok, ${tps} tok/s)`,
            });
            allRows.push(...rows);
          }

          exporter.appendCache(job.cachePath, work.cacheKey, allRows);
          succeeded++;
          onEvent({
            type: "file_succeeded",
            filename: work.filename,
            rows: allRows,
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
            filename: work.filename,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        cancelled = true;
      } else {
        onEvent({
          type: "fatal_error",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    } finally {
      if (refineServer) {
        await refineServer.stopAndWait();
      }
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

/**
 * On-demand Refine / Enrich pass over existing Review rows using the Pass 2 text model
 * (e.g. Qwen3.5 4B Q4_K_M), shutting down `llama-server` as soon as it finishes.
 */
export async function runRefineRows(
  job: RefineJob,
  onEvent: (ev: WorkerEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (job.rows.length === 0) {
    onEvent({
      type: "batch_finished",
      totalFiles: 0,
      succeeded: 0,
      failed: 0,
      cancelled: false,
    });
    return;
  }

  // Group rows by source_file and chunk into batches of up to 30 rows
  const grouped = new Map<string, BudgetRow[]>();
  for (const row of job.rows) {
    const list = grouped.get(row.source_file) ?? [];
    list.push(row);
    grouped.set(row.source_file, list);
  }

  const chunks: Array<{ sourceFile: string; rows: BudgetRow[] }> = [];
  for (const [sourceFile, list] of grouped.entries()) {
    for (let i = 0; i < list.length; i += 30) {
      chunks.push({ sourceFile, rows: list.slice(i, i + 30) });
    }
  }

  const passLabel = `Refine/Enrich (${path.basename(job.refineModel)})`;
  onEvent({
    type: "server_starting",
    passLabel,
    model: job.refineModel,
  });

  let server: LlamaServer | null = null;
  let succeeded = 0;
  let failed = 0;
  let cancelled = false;

  try {
    server = await LlamaServer.start(
      { ...job.serverConfig, model: job.refineModel },
      signal,
      (line) => onEvent({ type: "server_log", line }),
    );
    onEvent({
      type: "server_ready",
      passLabel,
      model: job.refineModel,
    });

    const client = new LlmClient(server.baseUrl, job.refineModel, {
      columns: job.columns ?? DEFAULT_COLUMNS,
      categories: job.categories ?? DEFAULT_CATEGORIES,
      categoryHints: job.categoryHints,
      examplesProvider: job.outputCsv
        ? (rawText: string) => exporter.loadCsvExamples(job.outputCsv!, rawText, 8)
        : undefined,
      personalRules: job.personalRules,
    });

    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      const chunk = chunks[i];
      onEvent({
        type: "processing_file",
        index: i,
        total: chunks.length,
        filename: chunk.sourceFile,
      });

      try {
        const start = Date.now();
        const { rows, tokens } = await client.refineExtractedRows(
          chunk.rows,
          chunk.sourceFile,
          i + 1,
          chunks.length,
          signal,
          (update) => {
            if (update.type === "log") {
              onEvent({
                type: "file_log",
                filename: chunk.sourceFile,
                text: update.text,
              });
            } else {
              onEvent({
                type: "stream_update",
                filename: chunk.sourceFile,
                passLabel: update.passLabel,
                page: update.page,
                totalPages: update.totalPages,
                tokens: update.tokens,
                tokPerSec: update.tokPerSec,
                preview: update.preview,
              });
            }
          },
        );
        const secs = Math.max(0.1, (Date.now() - start) / 1000);
        onEvent({
          type: "file_log",
          filename: chunk.sourceFile,
          text: `Refined ${chunk.rows.length} → ${rows.length} row(s) in ${secs.toFixed(1)}s (${tokens} tok, ${(tokens / secs).toFixed(1)} tok/s)`,
        });
        succeeded++;
        onEvent({
          type: "file_succeeded",
          filename: chunk.sourceFile,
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
          filename: chunk.sourceFile,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      cancelled = true;
    } else {
      onEvent({
        type: "fatal_error",
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
  } finally {
    if (server) {
      await server.stopAndWait();
    }
  }

  onEvent({
    type: "batch_finished",
    totalFiles: chunks.length,
    succeeded,
    failed,
    cancelled,
  });
}
