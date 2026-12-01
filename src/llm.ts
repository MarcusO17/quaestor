import path from "node:path";
import sharp from "sharp";
import {
  type BudgetRow,
  buildExtractionPrompt,
  buildJsonSchema,
  buildPass1OcrPrompt,
  buildRefineRowsPrompt,
  type ColumnSpec,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
  type DocumentKind,
  type FewShotExample,
  isStatementNoiseRow,
  type PromptProfileId,
  resolvePromptProfile,
  toBudgetRow,
} from "./schema.js";

const MAX_ATTEMPTS = 2; // initial request + 1 retry
const MAX_IMAGE_DIM = 1600;

export type LlmProgress =
  | { type: "log"; text: string }
  | {
      type: "stream";
      passLabel: string;
      page: number;
      totalPages: number;
      tokens: number;
      tokPerSec: number;
      preview: string;
    };

export interface LlmClientOptions {
  columns?: ColumnSpec[];
  categories?: string[];
  categoryHints?: Record<string, string>;
  examplesProvider?: (rawText: string) => FewShotExample[];
  promptProfile?: PromptProfileId;
  personalRules?: string[];
  customPromptNote?: string;
}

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

  let rows = extracted.rows.map((item) =>
    toBudgetRow(
      (item ?? {}) as Record<string, unknown>,
      sourceFile,
      columns,
      categories,
    ),
  );

  if (documentKind === "statement") {
    rows = rows.filter((r) => !isStatementNoiseRow(r));
  }

  return rows;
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
  private readonly categoryHints: Record<string, string>;
  private readonly examplesProvider?: (rawText: string) => FewShotExample[];
  private readonly promptProfile: PromptProfileId;
  private readonly personalRules: string[];
  private readonly customPromptNote: string;

  constructor(baseUrl: string, model: string, options: LlmClientOptions = {}) {
    this.endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
    this.model = model;
    this.columns = options.columns ?? DEFAULT_COLUMNS;
    this.categories = options.categories ?? DEFAULT_CATEGORIES;
    this.categoryHints = options.categoryHints ?? {};
    this.examplesProvider = options.examplesProvider;
    this.promptProfile = options.promptProfile ?? "auto";
    this.personalRules = options.personalRules ?? [];
    this.customPromptNote = options.customPromptNote ?? "";
  }

  /**
   * Pass 1 (Vision OCR): transcribes an image or scanned PDF page into verbatim plain text/Markdown.
   */
  async transcribeImage(
    dataUrl: string,
    page: number,
    totalPages: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ text: string; tokens: number }> {
    const ocrPrompt = buildPass1OcrPrompt({
      paddlePrefix: this.model.toLowerCase().includes("paddleocr"),
    });

    return this.runWithRetry(
      () =>
        this.streamChatCompletion(
          {
            model: this.model,
            temperature: 0.0,
            stream: true,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              {
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: dataUrl } },
                  { type: "text", text: ocrPrompt },
                ],
              },
            ],
          },
          "Pass 1 OCR",
          page,
          totalPages,
          signal,
          onProgress,
        ),
      signal,
      onProgress,
    );
  }

  /**
   * Pass 2 (Text-Only Interpreter / Fixup, e.g. Qwen3.5 4B Q4_K_M):
   * converts raw PDF text or Pass 1 OCR transcription into strict structured JSON rows.
   */
  async structureFromText(
    rawText: string,
    sourceFile: string,
    isPdf: boolean,
    page: number,
    totalPages: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ rows: BudgetRow[]; tokens: number }> {
    const profile = resolvePromptProfile(this.promptProfile, isPdf, rawText);
    const documentKind: DocumentKind =
      profile === "credit_card" || profile === "bank_account"
        ? "statement"
        : "receipt";

    const examples = this.examplesProvider?.(rawText) ?? [];
    const promptText = buildExtractionPrompt(this.columns, this.categories, {
      profile,
      inputMode: "text",
      personalRules: this.personalRules,
      categoryHints: this.categoryHints,
      examples,
      customNote: this.customPromptNote,
    });
    const schema = buildJsonSchema(this.columns, this.categories);

    return this.runWithRetry(
      async () => {
        const { text, tokens } = await this.streamChatCompletion(
          {
            model: this.model,
            temperature: 0.0,
            stream: true,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              {
                role: "user",
                content: `${promptText}\n\n--- DOCUMENT PAGE ${page} TEXT ---\n${rawText}`,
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
          },
          "Pass 2 Refine",
          page,
          totalPages,
          signal,
          onProgress,
        );

        return {
          rows: parseExtractedContent(
            text,
            sourceFile,
            this.columns,
            this.categories,
            documentKind,
          ),
          tokens,
        };
      },
      signal,
      onProgress,
    );
  }

  /**
   * Single-pass fallback (when Pass 2 refine model is set to "none"):
   * extracts structured JSON directly from an image.
   */
  async structureFromImage(
    dataUrl: string,
    sourceFile: string,
    isPdf: boolean,
    page: number,
    totalPages: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ rows: BudgetRow[]; tokens: number }> {
    const profile = resolvePromptProfile(this.promptProfile, isPdf);
    const documentKind: DocumentKind =
      profile === "credit_card" || profile === "bank_account"
        ? "statement"
        : "receipt";

    const examples = this.examplesProvider?.("") ?? [];
    const promptText = buildExtractionPrompt(this.columns, this.categories, {
      paddlePrefix: this.model.toLowerCase().includes("paddleocr"),
      profile,
      inputMode: "image",
      personalRules: this.personalRules,
      categoryHints: this.categoryHints,
      examples,
      customNote: this.customPromptNote,
    });
    const schema = buildJsonSchema(this.columns, this.categories);

    return this.runWithRetry(
      async () => {
        const { text, tokens } = await this.streamChatCompletion(
          {
            model: this.model,
            temperature: 0.0,
            stream: true,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              {
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: dataUrl } },
                  { type: "text", text: promptText },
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
          },
          "Single-Pass OCR",
          page,
          totalPages,
          signal,
          onProgress,
        );

        return {
          rows: parseExtractedContent(
            text,
            sourceFile,
            this.columns,
            this.categories,
            documentKind,
          ),
          tokens,
        };
      },
      signal,
      onProgress,
    );
  }

  /**
   * On-demand Refine / Enrich: cleans merchant names, improves categories, enriches
   * optional columns, and strips boilerplate from existing Review rows.
   */
  async refineExtractedRows(
    rows: BudgetRow[],
    sourceFile: string,
    chunkIndex: number,
    totalChunks: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ rows: BudgetRow[]; tokens: number }> {
    const examples =
      this.examplesProvider?.(
        rows.map((r) => String(r._raw_ocr ?? r.details ?? "")).join(" "),
      ) ?? [];
    const promptText = buildRefineRowsPrompt(
      this.columns,
      this.categories,
      this.personalRules,
      this.categoryHints,
      examples,
    );
    const schema = buildJsonSchema(this.columns, this.categories);

    const inputPayload = rows.map((r) => {
      const copy: Record<string, unknown> = {
        raw_ocr: r._raw_ocr ?? String(r.merchant ?? ""),
      };
      for (const [k, v] of Object.entries(r)) {
        if (k === "source_file" || k === "_raw_ocr") continue;
        copy[k] = v;
      }
      return copy;
    });

    return this.runWithRetry(
      async () => {
        const { text, tokens } = await this.streamChatCompletion(
          {
            model: this.model,
            temperature: 0.0,
            stream: true,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              {
                role: "user",
                content: `${promptText}\n\n--- EXTRACTED ROWS TO REFINE ---\n${JSON.stringify({ rows: inputPayload })}`,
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
          },
          "Refine/Enrich",
          chunkIndex,
          totalChunks,
          signal,
          onProgress,
        );

        return {
          rows: parseExtractedContent(
            text,
            sourceFile,
            this.columns,
            this.categories,
            "statement",
          ),
          tokens,
        };
      },
      signal,
      onProgress,
    );
  }

  private async runWithRetry<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<T> {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) {
        throw new Error("cancelled");
      }
      try {
        return await fn();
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
    throw lastError ?? new Error("request failed");
  }

  private async streamChatCompletion(
    payload: Record<string, unknown>,
    passLabel: string,
    page: number,
    totalPages: number,
    signal?: AbortSignal,
    onProgress?: (update: LlmProgress) => void,
  ): Promise<{ text: string; tokens: number }> {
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
      const parsed = JSON.parse(bodyText) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const content = parsed.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error("model returned an empty response");
      }
      return { text: content, tokens: 0 };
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
              onProgress({
                type: "stream",
                passLabel,
                page,
                totalPages,
                tokens,
                tokPerSec: tokens / secs,
                preview: fullContent.replace(/\s+/g, " ").slice(-90),
              });
            }
          }
        } catch {
          // Ignore non-JSON SSE lines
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
        passLabel,
        page,
        totalPages,
        tokens,
        tokPerSec: tokens / secs,
        preview: fullContent.replace(/\s+/g, " ").slice(-90),
      });
    }

    return { text: fullContent, tokens };
  }
}
