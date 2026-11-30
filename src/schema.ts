export interface BudgetRow {
  date: string;
  merchant: string;
  category: string;
  amount: number;
  source_file: string;
}

export interface ExtractedRow {
  date: string;
  merchant: string;
  category: string;
  amount: number;
}

export interface ExtractionResponse {
  rows: ExtractedRow[];
}

export const CATEGORIES = [
  "Food",
  "Groceries",
  "Transport",
  "Utilities",
  "Shopping",
  "Health",
  "Entertainment",
  "Bills",
  "Other",
] as const;

export const BUDGET_ROWS_JSON_SCHEMA = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          date: {
            type: "string",
            pattern: "^([0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            description:
              "Transaction date in ISO YYYY-MM-DD format, or empty string if no date is found",
          },
          merchant: {
            type: "string",
            minLength: 1,
            description:
              "Clean, concise store or payee name (strip branch codes, Sdn Bhd / LLC suffixes, and addresses)",
          },
          category: {
            type: "string",
            enum: CATEGORIES,
            description: "Closest matching category from the allowed list",
          },
          amount: {
            type: "number",
            minimum: 0,
            description:
              "Plain positive decimal amount with no currency symbols or commas (0.0 if unreadable)",
          },
        },
        required: ["date", "merchant", "category", "amount"],
        additionalProperties: false,
      },
    },
  },
  required: ["rows"],
  additionalProperties: false,
} as const;

export function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [yStr, mStr, dStr] = value.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function cleanText(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export function normalizeAmount(amount: number): number {
  const rounded = Math.round(amount * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export function toBudgetRow(
  extracted: ExtractedRow,
  sourceFile: string,
): BudgetRow {
  const date = String(extracted.date ?? "").trim();
  if (date !== "" && !isValidIsoDate(date)) {
    throw new Error(`invalid ISO date '${date}' (expected YYYY-MM-DD or "")`);
  }

  const merchant = cleanText(String(extracted.merchant ?? ""));
  if (!merchant) {
    throw new Error("merchant cannot be empty");
  }

  const rawCategory = cleanText(String(extracted.category ?? ""));
  const matchedCategory = CATEGORIES.find(
    (c) => c.toLowerCase() === rawCategory.toLowerCase(),
  );
  const category = matchedCategory ?? "Other";

  const amount = Number(extracted.amount);
  if (!Number.isFinite(amount)) {
    throw new Error("amount must be a finite number");
  }

  return {
    date,
    merchant,
    category,
    amount: normalizeAmount(Math.max(0, amount)),
    source_file: sourceFile,
  };
}

export function newManualRow(
  dateRaw: string,
  merchantRaw: string,
  categoryRaw: string,
  amountRaw: string,
): BudgetRow {
  const date = dateRaw.trim();
  if (!isValidIsoDate(date)) {
    throw new Error("Date must be in YYYY-MM-DD format.");
  }

  const merchant = cleanText(merchantRaw);
  if (!merchant) {
    throw new Error("Merchant is required.");
  }

  const category = cleanText(categoryRaw);
  if (!category) {
    throw new Error("Category is required.");
  }

  const trimmedAmount = amountRaw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmedAmount)) {
    throw new Error(
      "Amount must be a plain decimal number (e.g. 12.50), with no currency symbols.",
    );
  }
  const amount = Number(trimmedAmount);
  if (!Number.isFinite(amount)) {
    throw new Error("Amount must be a finite number.");
  }

  return {
    date,
    merchant,
    category,
    amount: normalizeAmount(amount),
    source_file: "manual",
  };
}
