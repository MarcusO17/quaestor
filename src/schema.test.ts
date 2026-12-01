import assert from "node:assert/strict";
import test from "node:test";
import { parseCompletionBody } from "./llm.js";
import { parsePageSpec } from "./pdf.js";
import {
  buildExtractionPrompt,
  buildJsonSchema,
  buildPass1OcrPrompt,
  buildRefineRowsPrompt,
  DEFAULT_COLUMNS,
  isValidIsoDate,
  newManualRow,
  toBudgetRow,
} from "./schema.js";

test("validates ISO dates", () => {
  assert.equal(isValidIsoDate("2026-11-30"), true);
  assert.equal(isValidIsoDate("2026-02-30"), false);
  assert.equal(isValidIsoDate("30/11/2026"), false);
});

test("rejects currency symbols in manual entry", () => {
  assert.throws(
    () => newManualRow("2026-11-30", "Cafe", "Dining", "$12.50"),
    /plain decimal/,
  );
});

test("normalizes extracted rows", () => {
  const row = toBudgetRow(
    {
      date: " 2026-11-30 ",
      type: "Expenses",
      category: " Groceries ",
      amount: 42.199,
      details: "  Trader\nJoe's - Groceries ",
    },
    "receipt_01.jpg",
  );
  assert.deepEqual(row, {
    date: "2026-11-30",
    type: "Expenses",
    category: "Groceries",
    amount: 42.2,
    details: "Trader Joe's - Groceries",
    source_file: "receipt_01.jpg",
  });
});

test("parses completion JSON wrapped in markdown code fences", () => {
  const body = JSON.stringify({
    choices: [
      {
        message: {
          content:
            '```json\n{"rows":[{"date":"","type":"Expenses","category":"Food","amount":6.75,"details":"Blue Bottle - Coffee"}]}\n```',
        },
      },
    ],
  });
  const rows = parseCompletionBody(body, "coffee.jpg");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, "");
  assert.equal(rows[0].type, "Expenses");
  assert.equal(rows[0].category, "Food");
  assert.equal(rows[0].amount, 6.75);
  assert.equal(rows[0].details, "Blue Bottle - Coffee");
});

test("dynamic columns, categories, and personal rules alter prompt and JSON schema", () => {
  const customCategories = ["Coffee", "Rent"];
  const customColumns = [
    ...DEFAULT_COLUMNS.filter((c) => c.enabled),
    {
      key: "fund",
      label: "Fund",
      type: "string" as const,
      description: "Wallet or card used",
      enabled: true,
    },
  ];

  const prompt = buildExtractionPrompt(customColumns, customCategories, {
    profile: "credit_card",
    inputMode: "text",
    personalRules: ["Default currency is MYR."],
  });
  assert.match(prompt, /credit card statement/i);
  assert.match(prompt, /\[Coffee, Rent\]/);
  assert.match(prompt, /`fund`: Wallet or card used/);
  assert.match(prompt, /Default currency is MYR\./);

  const schema = buildJsonSchema(customColumns, customCategories) as {
    properties: {
      rows: { items: { properties: Record<string, any>; required: string[] } };
    };
  };
  assert.equal(
    schema.properties.rows.items.properties.category.enum,
    customCategories,
  );
  assert.ok(schema.properties.rows.items.required.includes("fund"));

  // Verify LLM generation order puts details before type and category
  const keysOrder = Object.keys(schema.properties.rows.items.properties);
  assert.ok(keysOrder.indexOf("details") < keysOrder.indexOf("type"));
  assert.ok(keysOrder.indexOf("type") < keysOrder.indexOf("category"));

  // Verify category hints and explicit Type rules appear in prompt
  const hintedPrompt = buildExtractionPrompt(customColumns, customCategories, {
    profile: "bank_account",
    inputMode: "text",
    categoryHints: { Coffee: "cafes, espresso, kopitiam" },
    examples: [
      {
        details: "Blue Bottle - Latte",
        amount: 14.5,
        type: "Expenses",
        category: "Coffee",
      },
    ],
  });
  assert.match(hintedPrompt, /Coffee: cafes, espresso, kopitiam/);
  assert.match(hintedPrompt, /Debit\/Withdrawal\/QR\/FPX spend -> `Expenses`/);
  assert.match(hintedPrompt, /Blue Bottle - Latte/);

  assert.equal(buildPass1OcrPrompt({ paddlePrefix: true }), "OCR:");
  assert.match(buildPass1OcrPrompt(), /Transcribe ALL visible text/i);

  const refinePrompt = buildRefineRowsPrompt(customColumns, customCategories, [
    "Default currency is MYR.",
  ]);
  assert.match(refinePrompt, /Clean and enrich/i);
  assert.match(refinePrompt, /\[Coffee, Rent\]/);
});

test("coerces bad dates gracefully instead of failing extraction", () => {
  const rowBad = toBudgetRow(
    {
      date: "1611-20-20",
      type: "Expenses",
      category: "Food",
      amount: 12.5,
      details: "Shop - Snack",
    },
    "stmt.pdf",
  );
  assert.equal(rowBad.date, "");
  assert.equal(rowBad.amount, 12.5);

  const rowDmy = toBudgetRow(
    {
      date: "16/11/2026",
      type: "Expenses",
      category: "Food",
      amount: 12.5,
      details: "Shop - Snack",
    },
    "stmt.pdf",
  );
  assert.equal(rowDmy.date, "2026-11-16");
});

test("parses PDF page specs with ranges and bounds", () => {
  assert.deepEqual(parsePageSpec("1, 3-5, 99", 6), [1, 3, 4, 5]);
  assert.deepEqual(parsePageSpec("2-2, 4", 5), [2, 4]);
});

test("filters out statement balance boilerplate and keeps _raw_ocr for reference", () => {
  const body = JSON.stringify({
    choices: [
      {
        message: {
          content: JSON.stringify({
            rows: [
              {
                raw_ocr: "YOUR PREVIOUS BALANCE",
                date: "",
                type: "Expenses",
                category: "Bills",
                amount: 185.66,
                details: "YOUR PREVIOUS BALANCE",
              },
              {
                raw_ocr: "SHELL-RADZI SAN BAYAN LEPAS",
                date: "2026-10-18",
                type: "Expenses",
                category: "Transport",
                amount: 41.41,
                details: "Shell Petrol - Fuel",
              },
              {
                raw_ocr: "YOUR NEW BALANCE",
                date: "",
                type: "Expenses",
                category: "Bills",
                amount: 877.13,
                details: "YOUR NEW BALANCE",
              },
            ],
          }),
        },
      },
    ],
  });

  const rows = parseCompletionBody(
    body,
    "stmt.pdf",
    undefined,
    undefined,
    "statement",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details, "Shell Petrol - Fuel");
  assert.equal(rows[0]._raw_ocr, "SHELL-RADZI SAN BAYAN LEPAS");
});
