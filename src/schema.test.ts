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
      merchant: "  Trader\nJoe's ",
      category: " Groceries ",
      amount: 42.199,
    },
    "receipt_01.jpg",
  );
  assert.deepEqual(row, {
    date: "2026-11-30",
    merchant: "Trader Joe's",
    category: "Groceries",
    amount: 42.2,
    source_file: "receipt_01.jpg",
  });
});

test("parses completion JSON wrapped in markdown code fences", () => {
  const body = JSON.stringify({
    choices: [
      {
        message: {
          content:
            '```json\n{"rows":[{"date":"","merchant":"Blue Bottle","category":"Food","amount":6.75}]}\n```',
        },
      },
    ],
  });
  const rows = parseCompletionBody(body, "coffee.jpg");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, "");
  assert.equal(rows[0].merchant, "Blue Bottle");
  assert.equal(rows[0].category, "Food");
  assert.equal(rows[0].amount, 6.75);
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
  assert.deepEqual(
    schema.properties.rows.items.properties.category.enum,
    customCategories,
  );
  assert.ok(schema.properties.rows.items.required.includes("fund"));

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
    { date: "1611-20-20", merchant: "Shop", category: "Food", amount: 12.5 },
    "stmt.pdf",
  );
  assert.equal(rowBad.date, "");
  assert.equal(rowBad.amount, 12.5);

  const rowDmy = toBudgetRow(
    { date: "16/11/2026", merchant: "Shop", category: "Food", amount: 12.5 },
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
                merchant: "YOUR PREVIOUS BALANCE",
                category: "Bills",
                amount: 185.66,
              },
              {
                raw_ocr: "SHELL-RADZI SAN BAYAN LEPAS",
                date: "2026-10-18",
                merchant: "Shell Petrol",
                category: "Transport",
                amount: 41.41,
              },
              {
                raw_ocr: "YOUR NEW BALANCE",
                date: "",
                merchant: "YOUR NEW BALANCE",
                category: "Bills",
                amount: 877.13,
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
  assert.equal(rows[0].merchant, "Shell Petrol");
  assert.equal(rows[0]._raw_ocr, "SHELL-RADZI SAN BAYAN LEPAS");
});
