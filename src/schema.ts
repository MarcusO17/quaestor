export type ColumnType = "date" | "string" | "category" | "number";

export interface ColumnSpec {
  key: string;
  label: string;
  type: ColumnType;
  description: string;
  enabled: boolean;
}

export type BudgetRow = Record<string, string | number | undefined> & {
  source_file: string;
  _raw_ocr?: string;
};

export const DEFAULT_CATEGORIES: string[] = [
  "Food",
  "Groceries",
  "Transport",
  "Utilities",
  "Shopping",
  "Health",
  "Entertainment",
  "Bills",
  "Other",
];

export const DEFAULT_COLUMNS: ColumnSpec[] = [
  {
    key: "date",
    label: "Date",
    type: "date",
    description:
      'Format strictly as YYYY-MM-DD. If the year is missing, assume the current year. If no date is found, return "".',
    enabled: true,
  },
  {
    key: "merchant",
    label: "Merchant",
    type: "string",
    description:
      "Clean, concise store or payee name (strip branch codes, Sdn Bhd / LLC suffixes, and addresses).",
    enabled: true,
  },
  {
    key: "category",
    label: "Category",
    type: "category",
    description: "Pick the closest match from the allowed categories list ONLY.",
    enabled: true,
  },
  {
    key: "amount",
    label: "Amount",
    type: "number",
    description:
      "Plain positive decimal number (e.g. 14.50). Strip all currency symbols (RM, $, etc.) and commas. Never invent or guess numbers—use 0.0 if unreadable.",
    enabled: true,
  },
  {
    key: "type",
    label: "Type",
    type: "string",
    description: "Transaction type: Expenses, Income, Savings, or Transfer.",
    enabled: false,
  },
  {
    key: "fund",
    label: "Fund",
    type: "string",
    description:
      'Payment method, bank, wallet, or card used (e.g. Cash, GrabPay, Maybank, Visa) or "" if not shown.',
    enabled: false,
  },
  {
    key: "notes",
    label: "Notes",
    type: "string",
    description: "Short summary of items purchased or memo.",
    enabled: false,
  },
];

export function activeColumns(columns: ColumnSpec[]): ColumnSpec[] {
  const enabled = columns.filter((c) => c.enabled);
  return enabled.length > 0 ? enabled : DEFAULT_COLUMNS.filter((c) => c.enabled);
}

/**
 * Dynamically builds the strict JSON Schema enforced by `llama-server` based on
 * the user's enabled columns and categories.
 */
export function buildJsonSchema(
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
): Record<string, unknown> {
  const enabled = activeColumns(columns);
  const safeCategories = categories.length > 0 ? categories : DEFAULT_CATEGORIES;
  const properties: Record<string, unknown> = {
    raw_ocr: {
      type: "string",
      description:
        "Exact raw transaction text as printed on the receipt or statement (kept for reference only, not exported to CSV)",
    },
  };
  const required: string[] = ["raw_ocr"];

  for (const col of enabled) {
    required.push(col.key);
    switch (col.type) {
      case "date":
        properties[col.key] = {
          type: "string",
          pattern: "^([0-9]{4}-[0-9]{2}-[0-9]{2})?$",
          description: col.description,
        };
        break;
      case "category":
        properties[col.key] = {
          type: "string",
          enum: safeCategories,
          description: col.description,
        };
        break;
      case "number":
        properties[col.key] = {
          type: "number",
          minimum: 0,
          description: col.description,
        };
        break;
      default:
        properties[col.key] = {
          type: "string",
          description: col.description,
        };
        break;
    }
  }

  return {
    type: "object",
    properties: {
      rows: {
        type: "array",
        items: {
          type: "object",
          properties,
          required,
          additionalProperties: false,
        },
      },
    },
    required: ["rows"],
    additionalProperties: false,
  };
}

export type DocumentKind = "receipt" | "statement";

/**
 * Dynamically builds the extraction prompt from the user's enabled columns and categories.
 * Automatically adapts rules for single receipts/photos vs multi-row PDF bank statements.
 */
export function buildExtractionPrompt(
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
  options?: { paddlePrefix?: boolean; documentKind?: DocumentKind },
): string {
  const enabled = activeColumns(columns);
  const safeCategories = categories.length > 0 ? categories : DEFAULT_CATEGORIES;
  const isStatement = options?.documentKind === "statement";
  const prefix = options?.paddlePrefix ? "OCR:" : "";

  const lines: string[] = isStatement
    ? [
        `${prefix}You are a strict bank/credit card statement data extractor. Extract EVERY real posted transaction row from this statement page into JSON matching the required schema.`,
        "",
        "Rules:",
        "1. Extract one entry per posted transaction row in reading order. Merge multi-line wrapped descriptions into a single transaction.",
        '2. STRICTLY SKIP all non-transaction/summary lines: "YOUR PREVIOUS BALANCE", "YOUR NEW BALANCE", "PREVIOUS BALANCE", "NEW BALANCE", "OPENING BALANCE", "CLOSING BALANCE", "BALANCE B/F", "BALANCE C/F", "TOTAL DEBIT", "TOTAL CREDIT", "SUBTOTAL", "CREDIT LIMIT", "MINIMUM PAYMENT", "CASH REBATE", "PAYMENT THANK YOU", zero-amount (0.00) summary lines, headers, and footers. If a page has no real transactions, return {"rows": []}.',
        "3. NEVER extract the running Balance column as `amount`—extract ONLY the transaction's Debit/Spend amount.",
        "4. `raw_ocr`: Copy the exact raw transaction line text as printed on the statement (for human reference only; will NOT be exported to CSV).",
      ]
    : [
        `${prefix}You are a strict financial data extractor. Convert the provided receipt or table image into JSON matching the required schema.`,
        "",
        "Rules:",
        "1. Extract one entry per transaction (or per line item if it is a multi-row table). For a single receipt, extract only the final grand total paid (after tax, service charge, and rounding)—do not list individual sub-items unless the input is a multi-transaction statement.",
        "2. `raw_ocr`: Copy the exact raw store/item text as printed on the receipt (for human reference only; will NOT be exported to CSV).",
      ];

  let ruleNum = isStatement ? 5 : 3;
  for (const col of enabled) {
    if (col.type === "category") {
      lines.push(
        `${ruleNum}. \`${col.key}\`: Infer the BEST matching category from this list ONLY: [${safeCategories.join(", ")}]. Do NOT default everything to Bills—classify accurately (e.g. restaurants/cafes/McDonald's -> Food; supermarkets/mart -> Groceries; petrol/Shell/Petronas/Grab/parking/tolls -> Transport; TNB/water/internet/telco -> Utilities; retail/Adidas/mall shops -> Shopping; pharmacy/clinic -> Health; cinema/games -> Entertainment; insurance/subscriptions -> Bills).`,
      );
    } else if (isStatement && col.key === "date") {
      lines.push(
        `${ruleNum}. \`date\`: Format strictly as YYYY-MM-DD. Read the Statement Date/Period at the top of the page to get the year, then convert each row's DD/MM or DD MMM date into YYYY-MM-DD (return "" only if no date exists).`,
      );
    } else if (isStatement && col.key === "merchant") {
      lines.push(
        `${ruleNum}. \`merchant\`: Infer a clean, human-readable merchant/description from \`raw_ocr\` (e.g. "SHELL-RADZI SAN BAYAN" -> "Shell Petrol", "TNB-(RPS) 22041..." -> "TNB Electricity", "MCDONALDS-DESA U" -> "McDonald's", "GOOGLE*GOOGLE*ONE" -> "Google One"). Strip banking prefixes (DUITNOW QR, FPX, IBG, POS DEBIT, MYDEBIT, RPP), reference numbers, terminal IDs, city/state names, and Sdn Bhd / LLC suffixes.`,
      );
    } else if (isStatement && col.key === "amount") {
      lines.push(
        `${ruleNum}. \`amount\`: Plain positive decimal number from the Debit/Transaction column (NOT the running Balance column). Strip currency symbols (RM, $, etc.), commas, and DR/CR suffixes. Use 0.0 if unreadable.`,
      );
    } else {
      lines.push(`${ruleNum}. \`${col.key}\`: ${col.description}`);
    }
    ruleNum++;
  }

  lines.push(
    `${ruleNum}. Return valid JSON only with top-level key \`rows\`. No explanations, commentary, or markdown fences.`,
  );

  return lines.join("\n");
}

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

function coerceIsoDate(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isValidIsoDate(trimmed)) return trimmed;

  // Salvage common DD/MM/YYYY or DD-MM-YYYY formats from bank statements
  const dmy = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const candidate = `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
    if (isValidIsoDate(candidate)) return candidate;
  }

  // Otherwise leave blank so the user can fix it in Review instead of failing the whole file
  return "";
}

const STATEMENT_NOISE_PATTERN =
  /^(your\s+)?(previous|new|opening|closing|beginning|ending|statement|current|total)\s+balance\b|^bal(ance)?\s*(b\/f|c\/f|brought\s+forward|carried\s+forward)\b|^total\s+(debit|credit|amount|due|spending|transactions?|new\s+balance)\b|^sub\s*total\b|^minimum\s+payment\b|^credit\s+limit\b|^statement\s+(total|summary)\b/i;

/**
 * Returns true if an extracted bank-statement row is boilerplate (e.g. Previous/New Balance).
 */
export function isStatementNoiseRow(row: BudgetRow): boolean {
  const merchant = String(row.merchant ?? "").trim();
  const rawOcr = String(row._raw_ocr ?? "").trim();
  if (STATEMENT_NOISE_PATTERN.test(merchant) || STATEMENT_NOISE_PATTERN.test(rawOcr)) {
    return true;
  }
  return false;
}

export function toBudgetRow(
  raw: Record<string, unknown>,
  sourceFile: string,
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
): BudgetRow {
  const enabled = activeColumns(columns);
  const safeCategories = categories.length > 0 ? categories : DEFAULT_CATEGORIES;
  const fallbackCategory =
    safeCategories.find((c) => c.toLowerCase() === "other") ??
    safeCategories[safeCategories.length - 1];

  const rawOcr = cleanText(String(raw.raw_ocr ?? ""));
  const row: BudgetRow = {
    source_file: sourceFile,
    ...(rawOcr ? { _raw_ocr: rawOcr } : {}),
  };

  for (const col of enabled) {
    const val = raw[col.key];
    switch (col.type) {
      case "date": {
        row[col.key] = coerceIsoDate(String(val ?? ""));
        break;
      }
      case "category": {
        const rawCat = cleanText(String(val ?? ""));
        const matched = safeCategories.find(
          (c) => c.toLowerCase() === rawCat.toLowerCase(),
        );
        row[col.key] = matched ?? fallbackCategory;
        break;
      }
      case "number": {
        const num = Number(val);
        row[col.key] = Number.isFinite(num)
          ? normalizeAmount(Math.max(0, num))
          : 0;
        break;
      }
      default: {
        const text = cleanText(String(val ?? ""));
        row[col.key] = col.key === "merchant" && !text ? "Unknown" : text;
        break;
      }
    }
  }

  return row;
}

export function validateRowInputs(
  values: Record<string, string>,
  columns: ColumnSpec[],
  sourceFile: string,
  options?: { allowEmptyDate?: boolean },
): BudgetRow {
  const enabled = activeColumns(columns);
  const row: BudgetRow = { source_file: sourceFile };

  for (const col of enabled) {
    const raw = (values[col.key] ?? "").trim();
    switch (col.type) {
      case "date": {
        if (raw === "" && options?.allowEmptyDate) {
          row[col.key] = "";
        } else if (!isValidIsoDate(raw)) {
          throw new Error(`${col.label} must be in YYYY-MM-DD format.`);
        } else {
          row[col.key] = raw;
        }
        break;
      }
      case "number": {
        if (!/^-?\d+(\.\d+)?$/.test(raw)) {
          throw new Error(
            `${col.label} must be a plain decimal number (e.g. 12.50), with no currency symbols.`,
          );
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          throw new Error(`${col.label} must be a finite number.`);
        }
        row[col.key] = normalizeAmount(num);
        break;
      }
      case "category": {
        const text = cleanText(raw);
        if (!text) {
          throw new Error(`${col.label} is required.`);
        }
        row[col.key] = text;
        break;
      }
      default: {
        const text = cleanText(raw);
        if (col.key === "merchant" && !text) {
          throw new Error(`${col.label} is required.`);
        }
        row[col.key] = text;
        break;
      }
    }
  }

  return row;
}

export function newManualRow(
  dateRaw: string,
  merchantRaw: string,
  categoryRaw: string,
  amountRaw: string,
): BudgetRow {
  return validateRowInputs(
    {
      date: dateRaw,
      merchant: merchantRaw,
      category: categoryRaw,
      amount: amountRaw,
    },
    DEFAULT_COLUMNS.filter((c) => c.enabled),
    "manual",
    { allowEmptyDate: false },
  );
}
