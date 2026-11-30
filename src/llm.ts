import fs from "node:fs";
import path from "node:path";
import {
  BUDGET_ROWS_JSON_SCHEMA,
  type BudgetRow,
  type ExtractionResponse,
  toBudgetRow,
} from "./schema.js";

const MAX_ATTEMPTS = 2; // initial request + 1 retry

export const OCR_EXTRACTION_PROMPT = [
  "You are a strict financial data extractor. Convert the provided receipt or table image into JSON matching the required schema.",
  "",
  "Rules:",
  "1. Extract one entry per transaction (or per line item if it is a multi-row table). For a single receipt, extract only the final grand total paid (after tax, service charge, and rounding)—do not list individual sub-items unless the input is a multi-transaction statement.",
  '2. `date`: Format strictly as YYYY-MM-DD. If the year is missing, assume the current year. If no date is found, return "".',
  "3. `merchant`: Clean, concise store or payee name (strip branch codes, Sdn Bhd / LLC suffixes, and addresses).",
  "4. `category`: Pick the closest match from this list ONLY: [Food, Groceries, Transport, Utilities, Shopping, Health, Entertainment, Bills, Other].",
  "5. `amount`: Plain positive decimal number (e.g. 14.50). Strip all currency symbols (RM, $, etc.) and commas. Never invent or guess numbers—use 0.0 if unreadable.",
  "6. Return valid JSON only. No explanations or markdown fences.",
].join("\n");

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

export function encodeImageDataUrl(imagePath: string): string {
  const bytes = fs.readFileSync(imagePath);
  const mime = mimeTypeForPath(imagePath);
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/);
  return match ? match[1].trim() : trimmed;
}

export function parseCompletionBody(
  bodyText: string,
  sourceFile: string,
): BudgetRow[] {
  const completion = JSON.parse(bodyText) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };

  const content = completion.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("model returned an empty response");
  }

  const cleaned = stripCodeFences(content);
  const extracted = JSON.parse(cleaned) as ExtractionResponse;
  if (!extracted || !Array.isArray(extracted.rows)) {
    throw new Error("model JSON is missing 'rows' array");
  }

  return extracted.rows.map((item) => toBudgetRow(item, sourceFile));
}

export class LlmClient {
  private readonly endpoint: string;
  private readonly model: string;

  constructor(baseUrl: string, model: string) {
    this.endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
    this.model = model;
  }

  async extractRows(
    imagePath: string,
    signal?: AbortSignal,
  ): Promise<BudgetRow[]> {
    const dataUrl = encodeImageDataUrl(imagePath);
    const sourceFile = path.basename(imagePath);

    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) {
        throw new Error("cancelled");
      }
      try {
        return await this.requestOnce(dataUrl, sourceFile, signal);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < MAX_ATTEMPTS && !signal?.aborted) {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    }

    throw lastError ?? new Error("extraction failed");
  }

  private async requestOnce(
    dataUrl: string,
    sourceFile: string,
    signal?: AbortSignal,
  ): Promise<BudgetRow[]> {
    const promptText = this.model.toLowerCase().includes("paddleocr")
      ? `OCR:${OCR_EXTRACTION_PROMPT}`
      : OCR_EXTRACTION_PROMPT;

    const payload = {
      model: this.model,
      temperature: 0.0,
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
          schema: BUDGET_ROWS_JSON_SCHEMA,
        },
      },
    };

    const timeoutSignal = AbortSignal.timeout(120_000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });

    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(
        `llama-server returned HTTP ${response.status}: ${bodyText.slice(0, 240)}`,
      );
    }

    return parseCompletionBody(bodyText, sourceFile);
  }
}
