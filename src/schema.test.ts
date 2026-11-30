import assert from "node:assert/strict";
import test from "node:test";
import { parseCompletionBody } from "./llm.js";
import { isValidIsoDate, newManualRow, toBudgetRow } from "./schema.js";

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
