export type ColumnType = "date" | "string" | "category" | "number";
export type PromptProfileId =
  | "auto"
  | "receipt"
  | "credit_card"
  | "bank_account"
  | "custom";

export const PROMPT_PROFILES: ReadonlyArray<{
  id: PromptProfileId;
  label: string;
}> = [
  { id: "auto", label: "Auto-detect" },
  { id: "credit_card", label: "Credit Card Statement" },
  { id: "bank_account", label: "Bank / E-Wallet Statement" },
  { id: "receipt", label: "Single Receipt Photo" },
  { id: "custom", label: "Custom" },
];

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

export const TRANSACTION_TYPES = ["Expenses", "Income", "Savings"] as const;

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
    key: "type",
    label: "Type",
    type: "string",
    description: "Transaction type: Expenses, Income, or Savings.",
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
    key: "details",
    label: "Details",
    type: "string",
    description:
      'Format as "Merchant - Inferred Description" (e.g. "Shell Petrol - Fuel", "McDonald\'s - Meal", "TNB - Electricity Bill"). Strip branch codes, reference numbers, Sdn Bhd / LLC suffixes, and addresses.',
    enabled: true,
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
 *
 * Orders fields in LLM generation order (`raw_ocr` -> `date` -> `amount` -> `details`
 * -> `type` -> `category`) so the model decodes merchant/amount before classifying,
 * while CSV/Review still follow the user's configured column order.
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

  // Sort into optimal left-to-right LLM generation order without mutating `columns`
  const rank = (col: ColumnSpec): number => {
    if (col.type === "date") return 1;
    if (col.type === "number") return 2;
    if (col.key === "details" || col.key === "merchant") return 3;
    if (col.key === "type") return 4;
    if (col.type === "category") return 5;
    return 6;
  };
  const ordered = [...enabled].sort((a, b) => rank(a) - rank(b));

  for (const col of ordered) {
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
        properties[col.key] =
          col.key === "type"
            ? {
                type: "string",
                enum: TRANSACTION_TYPES,
                description: col.description,
              }
            : {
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

export function resolvePromptProfile(
  configured: PromptProfileId,
  isPdf: boolean,
  rawText?: string,
): Exclude<PromptProfileId, "auto"> {
  if (configured !== "auto") {
    return configured;
  }
  if (!isPdf) {
    return "receipt";
  }
  if (
    rawText &&
    /credit\s*card|previous\s+balance|new\s+balance|minimum\s+payment|credit\s+limit|cash\s+rebate|statement\s+date/i.test(
      rawText,
    )
  ) {
    return "credit_card";
  }
  return "bank_account";
}

export interface FewShotExample {
  details: string;
  amount: number;
  type: string;
  category: string;
}

export interface PromptBuildOptions {
  paddlePrefix?: boolean;
  documentKind?: DocumentKind;
  profile?: Exclude<PromptProfileId, "auto">;
  inputMode?: "image" | "text";
  personalRules?: string[];
  categoryHints?: Record<string, string>;
  examples?: FewShotExample[];
  customNote?: string;
}

function formatCategoryRule(
  colKey: string,
  categories: string[],
  hints?: Record<string, string>,
): string {
  const hintEntries = categories
    .map((cat) => {
      const h = hints?.[cat]?.trim();
      return h ? `  - ${cat}: ${h}` : null;
    })
    .filter((x): x is string => x !== null);

  if (hintEntries.length > 0) {
    return `\`${colKey}\`: Pick the BEST matching category from ONLY [${categories.join(", ")}]. Use these definitions:\n${hintEntries.join("\n")}`;
  }
  return `\`${colKey}\`: Infer the BEST matching category from this list ONLY: [${categories.join(", ")}]. Do NOT default everything to Bills—classify restaurants/cafes -> Food, petrol/parking/Grab/tolls -> Transport, TNB/water/telco -> Utilities, supermarkets -> Groceries, retail/malls -> Shopping, pharmacy/clinic -> Health, insurance/subscriptions -> Bills.`;
}

function formatTypeRule(profile: Exclude<PromptProfileId, "auto">): string {
  if (profile === "credit_card" || profile === "receipt") {
    return "`type`: Pick ONLY one of [Expenses, Income, Savings]. For credit card purchases and receipts, use `Expenses`.";
  }
  if (profile === "bank_account") {
    return "`type`: Pick ONLY one of [Expenses, Income, Savings]. Rules: Debit/Withdrawal/QR/FPX spend -> `Expenses` (EXCEPT transfers to savings/FD/ASB/EPF/investment/Sinking Fund -> `Savings`); Credit/Deposit/Salary/Dividend/Refund -> `Income`.";
  }
  return "`type`: Pick ONLY one of [Expenses, Income, Savings].";
}

/**
 * Pass 1 prompt: pure verbatim OCR transcription to plain Markdown/text (no JSON grammar).
 */
export function buildPass1OcrPrompt(options?: { paddlePrefix?: boolean }): string {
  if (options?.paddlePrefix) {
    return "OCR:";
  }
  return [
    "Transcribe ALL visible text from this receipt or statement page verbatim in natural reading order as clean plain text / Markdown.",
    "Include statement headers/dates, every transaction row (date, full merchant description, debit/credit amounts), totals, and currency symbols.",
    "Do NOT summarize, do NOT categorize, and do NOT omit any rows or numbers.",
  ].join("\n");
}

/**
 * On-demand Refine / Enrich prompt: takes already-extracted rows (with raw_ocr)
 * and cleans merchant names, improves categories, enriches optional columns, and drops boilerplate.
 */
export function buildRefineRowsPrompt(
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
  personalRules: string[] = [],
  categoryHints?: Record<string, string>,
  examples?: FewShotExample[],
): string {
  const enabled = activeColumns(columns);
  const safeCategories = categories.length > 0 ? categories : DEFAULT_CATEGORIES;

  const lines: string[] = [
    "You are a financial data cleaner and enricher. Clean, normalize, and enrich the provided extracted transaction rows into JSON matching the required schema.",
    "",
    "Rules:",
    '1. DROP any non-transaction/boilerplate rows: "YOUR PREVIOUS BALANCE", "YOUR NEW BALANCE", opening/closing balances, Balance B/F or C/F, Cash Rebate, card repayment/RPP credit lines, totals, subtotals, or 0.00 summary lines.',
    "2. NEVER invent or alter real transaction amounts—preserve exact amounts.",
    "3. Preserve each row's `raw_ocr` text verbatim for human reference.",
  ];

  let ruleNum = 4;
  for (const col of enabled) {
    if (col.type === "category") {
      lines.push(
        `${ruleNum}. ${formatCategoryRule(col.key, safeCategories, categoryHints)}`,
      );
    } else if (col.key === "details" || col.key === "merchant") {
      lines.push(
        `${ruleNum}. \`${col.key}\`: Clean and enrich into "Merchant - Inferred Description" using \`raw_ocr\` (e.g. "SHELL-RADZI SAN BAYAN" -> "Shell Petrol - Fuel", "TNB-(RPS) 22041..." -> "TNB - Electricity Bill", "MCDONALDS-DESA U" -> "McDonald's - Meal", "MTRUSTEE BERHAD - QUEE" -> "Queensbay Mall - Parking"). Strip reference numbers, terminal IDs, city/state codes, and Sdn Bhd / LLC suffixes.`,
      );
    } else if (col.key === "type") {
      lines.push(`${ruleNum}. ${formatTypeRule("bank_account")}`);
    } else {
      lines.push(`${ruleNum}. \`${col.key}\`: ${col.description}`);
    }
    ruleNum++;
  }

  const cleanedRules = personalRules.map((r) => r.trim()).filter(Boolean);
  if (cleanedRules.length > 0) {
    lines.push("", "Personal Rules:");
    for (const rule of cleanedRules) {
      lines.push(`- ${rule}`);
    }
  }

  if (examples && examples.length > 0) {
    lines.push("", "Past Verified Examples from inbox.csv (match this style):");
    for (const ex of examples) {
      lines.push(
        `- "${ex.details}" (${ex.amount.toFixed(2)}) -> ${ex.type} | ${ex.category}`,
      );
    }
  }

  lines.push(
    "",
    "Return valid JSON only with top-level key `rows`. No explanations or markdown fences.",
  );
  return lines.join("\n");
}

/**
 * Dynamically builds the structured extraction prompt from the user's enabled columns,
 * categories, prompt profile, and personal rules.
 */
export function buildExtractionPrompt(
  columns: ColumnSpec[] = DEFAULT_COLUMNS,
  categories: string[] = DEFAULT_CATEGORIES,
  options?: PromptBuildOptions,
): string {
  const enabled = activeColumns(columns);
  const safeCategories = categories.length > 0 ? categories : DEFAULT_CATEGORIES;
  const profile: Exclude<PromptProfileId, "auto"> =
    options?.profile ??
    (options?.documentKind === "statement" ? "credit_card" : "receipt");
  const isStatement = profile === "credit_card" || profile === "bank_account";
  const isText = options?.inputMode === "text";
  const prefix = options?.paddlePrefix && !isText ? "OCR:" : "";
  const sourceNoun = isText ? "extracted text" : "image";

  let intro: string;
  const lines: string[] = [];

  if (profile === "credit_card") {
    intro = `${prefix}You are a strict credit card statement extractor. Extract EVERY real posted spending transaction from this statement page ${sourceNoun} into JSON matching the required schema.`;
    lines.push(
      intro,
      "",
      "Rules:",
      "1. Extract one entry per posted transaction row in reading order. Merge multi-line wrapped descriptions into a single transaction.",
      '2. STRICTLY SKIP all non-spend/summary lines: "YOUR PREVIOUS BALANCE", "YOUR NEW BALANCE", "PREVIOUS BALANCE", "NEW BALANCE", "OPENING BALANCE", "CLOSING BALANCE", "BALANCE B/F", "BALANCE C/F", "TOTAL", "SUBTOTAL", "CREDIT LIMIT", "MINIMUM PAYMENT", "CASH REBATE", "PAYMENT THANK YOU", card repayment/RPP credit lines, zero-amount (0.00) summary lines, headers, and footers. If a page has no real transactions, return {"rows": []}.',
      "3. NEVER extract the running Balance column as `amount`—extract ONLY the transaction's spend/debit amount.",
      "4. `raw_ocr`: Copy the exact raw transaction description text as printed on the statement (kept for reference only; NOT exported to CSV).",
    );
  } else if (profile === "bank_account") {
    intro = `${prefix}You are a strict bank/e-wallet statement extractor. Extract EVERY real posted transaction row from this statement page ${sourceNoun} into JSON matching the required schema.`;
    lines.push(
      intro,
      "",
      "Rules:",
      "1. Extract one entry per posted transaction row in reading order. Merge multi-line DuitNow QR / FPX / IBG / POS Debit descriptions + payee names into one transaction.",
      '2. STRICTLY SKIP non-transaction lines: Opening/Closing Balance, Balance B/F or C/F, Total Debit/Credit summaries, zero-amount summary rows, headers, and footers. If a page has no transactions, return {"rows": []}.',
      "3. NEVER extract the running Balance column as `amount`—extract ONLY the transaction's Debit/Withdrawal or Credit amount.",
      "4. `raw_ocr`: Copy the exact raw transaction line text as printed (kept for reference only; NOT exported to CSV).",
    );
  } else if (profile === "custom") {
    intro = `${prefix}You are a strict financial data extractor. Convert the provided document ${sourceNoun} into JSON matching the required schema.`;
    lines.push(
      intro,
      "",
      "Rules:",
      "1. Extract every valid transaction row accurately without inventing values. If no transactions exist, return {\"rows\": []}.",
      "2. `raw_ocr`: Copy the exact raw text for each transaction as printed (kept for reference only; NOT exported to CSV).",
    );
  } else {
    intro = `${prefix}You are a strict financial data extractor. Convert the provided receipt or table ${sourceNoun} into JSON matching the required schema.`;
    lines.push(
      intro,
      "",
      "Rules:",
      "1. Extract one entry per transaction (or per line item if it is a multi-row table). For a single receipt, extract only the final grand total paid (after tax, service charge, and rounding)—do not list individual sub-items unless the input is a multi-transaction statement.",
      "2. `raw_ocr`: Copy the exact raw store/item text as printed on the receipt (kept for reference only; NOT exported to CSV).",
    );
  }

  let ruleNum = isStatement ? 5 : 3;
  for (const col of enabled) {
    if (col.type === "category") {
      lines.push(
        `${ruleNum}. ${formatCategoryRule(col.key, safeCategories, options?.categoryHints)}`,
      );
    } else if (isStatement && col.key === "date") {
      lines.push(
        `${ruleNum}. \`date\`: Format strictly as YYYY-MM-DD. Read the Statement Date/Period at the top of the page to get the year, then convert each row's DD/MM or DD MMM date into YYYY-MM-DD (return "" only if no date exists).`,
      );
    } else if (isStatement && (col.key === "details" || col.key === "merchant")) {
      lines.push(
        `${ruleNum}. \`${col.key}\`: Infer "Merchant - Inferred Description" from \`raw_ocr\` (e.g. "SHELL-RADZI SAN BAYAN" -> "Shell Petrol - Fuel", "TNB-(RPS) 22041..." -> "TNB - Electricity Bill", "MCDONALDS-DESA U" -> "McDonald's - Meal", "GOOGLE*GOOGLE*ONE" -> "Google One - Cloud Storage"). Strip banking prefixes (DUITNOW QR, FPX, IBG, POS DEBIT, MYDEBIT, RPP), reference numbers, terminal IDs, city/state names, and Sdn Bhd / LLC suffixes.`,
      );
    } else if (col.key === "type") {
      lines.push(`${ruleNum}. ${formatTypeRule(profile)}`);
    } else if (isStatement && col.key === "amount") {
      lines.push(
        `${ruleNum}. \`amount\`: Plain positive decimal number from the Debit/Transaction column (NOT the running Balance column). Strip currency symbols (RM, $, etc.), commas, and DR/CR suffixes. Use 0.0 if unreadable.`,
      );
    } else {
      lines.push(`${ruleNum}. \`${col.key}\`: ${col.description}`);
    }
    ruleNum++;
  }

  if (options?.customNote && options.customNote.trim()) {
    lines.push(`${ruleNum}. Custom instruction: ${options.customNote.trim()}`);
    ruleNum++;
  }

  const personalRules = (options?.personalRules ?? [])
    .map((r) => r.trim())
    .filter(Boolean);
  if (personalRules.length > 0) {
    lines.push("", "Personal Rules:");
    for (const rule of personalRules) {
      lines.push(`- ${rule}`);
    }
  }

  const examples = options?.examples ?? [];
  if (examples.length > 0) {
    lines.push("", "Past Verified Examples from inbox.csv (match this style):");
    for (const ex of examples) {
      lines.push(
        `- "${ex.details}" (${ex.amount.toFixed(2)}) -> ${ex.type} | ${ex.category}`,
      );
    }
  }

  lines.push(
    "",
    "Return valid JSON only with top-level key `rows`. No explanations, commentary, or markdown fences.",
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
  const detailsOrMerchant = String(row.details ?? row.merchant ?? "").trim();
  const rawOcr = String(row._raw_ocr ?? "").trim();
  if (
    STATEMENT_NOISE_PATTERN.test(detailsOrMerchant) ||
    STATEMENT_NOISE_PATTERN.test(rawOcr)
  ) {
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
        if (col.key === "type") {
          const matchedType = TRANSACTION_TYPES.find(
            (t) => t.toLowerCase() === text.toLowerCase(),
          );
          row[col.key] = matchedType ?? "Expenses";
        } else if ((col.key === "details" || col.key === "merchant") && !text) {
          row[col.key] = "Unknown";
        } else {
          row[col.key] = text;
        }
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
        if ((col.key === "details" || col.key === "merchant") && !text) {
          throw new Error(`${col.label} is required.`);
        }
        if (col.key === "type") {
          const matchedType = TRANSACTION_TYPES.find(
            (t) => t.toLowerCase() === text.toLowerCase(),
          );
          if (!matchedType) {
            throw new Error("Type must be Expenses, Income, or Savings.");
          }
          row[col.key] = matchedType;
        } else {
          row[col.key] = text;
        }
        break;
      }
    }
  }

  return row;
}

export function newManualRow(
  dateRaw: string,
  detailsRaw: string,
  categoryRaw: string,
  amountRaw: string,
  typeRaw = "Expenses",
): BudgetRow {
  return validateRowInputs(
    {
      date: dateRaw,
      type: typeRaw,
      category: categoryRaw,
      amount: amountRaw,
      details: detailsRaw,
    },
    DEFAULT_COLUMNS.filter((c) => c.enabled),
    "manual",
    { allowEmptyDate: false },
  );
}
