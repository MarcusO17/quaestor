import path from "node:path";
import sharp from "sharp";
import { isPdfFile, renderPdfPagesToPng } from "./pdf.js";
import {
  type BudgetRow,
  buildExtractionPrompt,
  buildJsonSchema,
  type ColumnSpec,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
  type DocumentKind,
  isStatementNoiseRow,
  toBudgetRow,
} from "./schema.js";

const MAX_ATTEMPTS = 2; // initial request + 1 retry
const MAX_IMAGE_DIM = 1600;

export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".bmp":
      return "image/bmp";
    default:
      return "image/jpeg";
  }
}

/**
 * Normalizes any image file or rendered PDF page buffer into a clean, baseline
 * RGB JPEG data URL (white background, max 1600px) so `llama-server` (`stb_image`)
 * always decodes it reliably — including `.webp`, transparent PNGs, and PDFs.
 */
export async function encodeNormalizedJpegDataUrl(
  input: string | Buffer,
): Promise<string> {
  const jpegBuf = await sharp(input)
    .rotate()
    .resize({
      width: MAX_IMAGE_DIM,
      height: MAX_IMAGE_DIM,
      fit: "inside",
      withoutEnlargement: true,
    })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 88, progressive: false })
    .toBuffer();

  if (jpegBuf.length < 100) {
    throw new Error("Rendered image buffer is empty");
  }

  return `data:image/jpeg;base64,${jpegBuf.toString("base64")}`;
}

export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/);
  return match ? match[1].trim() : trimmed;
}

export type LlmProgress =
  | { type: "log"; text: string }
  | {
      type: "stream";
      page: number;
      totalPages: number;
      tokens: number;
      tokPerSec: number;
      preview: string;
    };

export function parseExtractedContent(
  content: string,
  sourceFile: string,
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
  documentKind: DocumentKind = "receipt",
): BudgetRow[] {
  const cleaned = stripCodeFences(content);
  const extracted = JSON.parse(cleaned) as { rows?: unknown };
  if (!extracted || !Array.isArray(extracted.rows)) {
    throw new Error("model JSON is missing 'rows' array");
  }

  const rows = extracted.rows.map((item) =>
    toBudgetRow(
      (item ?? {}) as Record<string, unknown>,
      sourceFile,
      columns,
      categories,
    ),
  );

  return documentKind === "statement"
    ? rows.filter((r) => !isStatementNoiseRow(r))
    : rows;
}

export function parseCompletionBody(
  bodyText: string,
  sourceFile: string,
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
  documentKind: DocumentKind = "receipt",
): BudgetRow[] {
  const completion = JSON.parse(bodyText) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };

  const content = completion.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("model returned an empty response");
  }

  return parseExtractedContent(
    content,
    sourceFile,
    columns,
    categories,
    documentKind,
  );
}

export class LlmClient {
  private readonly endpoint: string;
  private readonly model: string;
  private readonly columns: ColumnSpec[];
  private readonly categories: string[];

  constructor(
    baseUrl: string,
    model: string,
    columns: ColumnSpec[] = DEFAULT_COLUMNS,
    categories: string[] = DEFAULT_CATEGORIES,
  ) {
    this.endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
    this.model = model;
    this.columns = columns;
    this.categories = categories;
  }

  async extractRows(
    filePath: string,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
    selectedPages?: number[],
  ): Promise<BudgetRow[]> {
    const sourceFile = path.basename(filePath);
    const pdf = isPdfFile(filePath);
    const documentKind: DocumentKind = pdf ? "statement" : "receipt";
    const pagesToScan: Array<{ pageNumber: number; dataUrl: string }> = [];

    if (pdf) {
      const pageDesc =
        selectedPages && selectedPages.length > 0
          ? `pages [${selectedPages.join(",")}]`
          : "all pages";
      onProgress?.({
        type: "log",
        text: `Rendering PDF (${pageDesc}) for ${sourceFile}...`,
      });
      const rendered = renderPdfPagesToPng(filePath, 150, selectedPages);
      onProgress?.({
        type: "log",
        text: `${sourceFile}: ${rendered.length} page(s) rendered; normalizing to JPEG...`,
      });
      for (const item of rendered) {
        pagesToScan.push({
          pageNumber: item.pageNumber,
          dataUrl: await encodeNormalizedJpegDataUrl(item.buffer),
        });
      }
    } else {
      onProgress?.({
        type: "log",
        text: `Encoding ${sourceFile} to normalized JPEG...`,
      });
      pagesToScan.push({
        pageNumber: 1,
        dataUrl: await encodeNormalizedJpegDataUrl(filePath),
      });
    }

    const totalPages = pagesToScan.length;
    const allRows: BudgetRow[] = [];
    for (let i = 0; i < totalPages; i++) {
      const { pageNumber, dataUrl } = pagesToScan[i];
      const kb = Math.round((dataUrl.length * 3) / 4 / 1024);
      onProgress?.({
        type: "log",
        text: `Scanning ${sourceFile} (${pdf ? `page ${pageNumber} (${i + 1}/${totalPages}), ` : ""}${kb} KB, ${documentKind} mode)...`,
      });

      const pageStart = Date.now();
      const { rows, tokens } = await this.extractSingleDataUrl(
        dataUrl,
        sourceFile,
        documentKind,
        pageNumber,
        totalPages,
        signal,
        onProgress,
      );
      const secs = Math.max(0.1, (Date.now() - pageStart) / 1000);
      const tps = (tokens / secs).toFixed(1);
      onProgress?.({
        type: "log",
        text: `${sourceFile}${pdf ? ` p${pageNumber}` : ""}: ${rows.length} row(s) in ${secs.toFixed(1)}s (${tokens} tok, ${tps} tok/s)`,
      });
      allRows.push(...rows);
    }
    return allRows;
  }

  private async extractSingleDataUrl(
    dataUrl: string,
    sourceFile: string,
    documentKind: DocumentKind,
    page: number,
    totalPages: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ rows: BudgetRow[]; tokens: number }> {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) {
        throw new Error("cancelled");
      }
      try {
        return await this.requestOnce(
          dataUrl,
          sourceFile,
          documentKind,
          page,
          totalPages,
          signal,
          onProgress,
        );
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < MAX_ATTEMPTS && !signal?.aborted) {
          onProgress?.({
            type: "log",
            text: `Attempt ${attempt} failed (${lastError.message.slice(0, 80)}); retrying...`,
          });
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    }

    throw lastError ?? new Error("extraction failed");
  }

  private async requestOnce(
    dataUrl: string,
    sourceFile: string,
    documentKind: DocumentKind,
    page: number,
    totalPages: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ rows: BudgetRow[]; tokens: number }> {
    const promptText = buildExtractionPrompt(this.columns, this.categories, {
      paddlePrefix: this.model.toLowerCase().includes("paddleocr"),
      documentKind,
    });
    const schema = buildJsonSchema(this.columns, this.categories);

    const payload = {
      model: this.model,
      temperature: 0.0,
      stream: true,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: dataUrl },
            },
            {
              type: "text",
              text: promptText,
            },
          ],
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "budget_rows",
          strict: true,
          schema,
        },
      },
    };

    const timeoutSignal = AbortSignal.timeout(180_000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });

    if (!response.ok) {
      const bodyText = await response.text();
      throw new Error(
        `llama-server returned HTTP ${response.status}: ${bodyText.slice(0, 500)}`,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream") || !response.body) {
      const bodyText = await response.text();
      return {
        rows: parseCompletionBody(
          bodyText,
          sourceFile,
          this.columns,
          this.categories,
          documentKind,
        ),
        tokens: 0,
      };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let sseBuffer = "";
    let fullContent = "";
    let tokens = 0;
    const streamStart = Date.now();
    let lastEmit = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });

      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") continue;

        try {
          const chunk = JSON.parse(dataStr) as {
            choices?: Array<{ delta?: { content?: string | null } }>;
          };
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) {
            fullContent += delta;
            tokens++;
            const now = Date.now();
            if (onProgress && now - lastEmit >= 120) {
              lastEmit = now;
              const secs = Math.max(0.05, (now - streamStart) / 1000);
              const compactTail = fullContent
                .replace(/\s+/g, " ")
                .slice(-90);
              onProgress({
                type: "stream",
                page,
                totalPages,
                tokens,
                tokPerSec: tokens / secs,
                preview: compactTail,
              });
            }
          }
        } catch {
          // Ignore non-JSON SSE keepalive lines
        }
      }
    }

    if (!fullContent.trim()) {
      throw new Error("model returned an empty streamed response");
    }

    if (onProgress) {
      const secs = Math.max(0.05, (Date.now() - streamStart) / 1000);
      onProgress({
        type: "stream",
        page,
        totalPages,
        tokens,
        tokPerSec: tokens / secs,
        preview: fullContent.replace(/\s+/g, " ").slice(-90),
      });
    }

    return {
      rows: parseExtractedContent(
        fullContent,
        sourceFile,
        this.columns,
        this.categories,
        documentKind,
      ),
      tokens,
    };
  }
}
