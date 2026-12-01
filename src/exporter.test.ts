import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendCache, appendRows, loadCache, loadCsvExamples } from "./exporter.js";
import type { BudgetRow } from "./schema.js";

test("writes CSV headers only when file is empty", () => {
  const csvPath = path.join(os.tmpdir(), `photo2xl_test_${Date.now()}.csv`);
  const row1: BudgetRow = {
    date: "2026-11-30",
    type: "Expenses",
    category: "Food",
    amount: 4.5,
    details: "Cafe A - Coffee",
    source_file: "r1.jpg",
  };
  const row2: BudgetRow = {
    date: "2026-11-30",
    type: "Expenses",
    category: "Groceries",
    amount: 19.25,
    details: "Market, B - Groceries",
    source_file: "manual",
  };

  appendRows(csvPath, [row1]);
  appendRows(csvPath, [row2]);

  const lines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "date,type,category,amount,details,source_file");
  assert.equal(lines[1], "2026-11-30,Expenses,Food,4.5,Cafe A - Coffee,r1.jpg");
  assert.equal(
    lines[2],
    '2026-11-30,Expenses,Groceries,19.25,"Market, B - Groceries",manual',
  );

  fs.unlinkSync(csvPath);
});

test("jsonl cache roundtrip skips corrupt lines", () => {
  const cachePath = path.join(
    os.tmpdir(),
    `photo2xl_cache_${Date.now()}.jsonl`,
  );
  const rows: BudgetRow[] = [
    {
      date: "2026-11-30",
      merchant: "Bookstore",
      category: "Shopping",
      amount: 25,
      source_file: "img1.png",
    },
  ];

  appendCache(cachePath, "img1.png", rows);
  fs.appendFileSync(cachePath, '{"truncated": \n', "utf8");

  const loaded = loadCache(cachePath);
  assert.deepEqual(loaded.get("img1.png"), rows);

  fs.unlinkSync(cachePath);
});

test("loads relevant and diverse few-shot examples from inbox.csv", () => {
  const csvPath = path.join(os.tmpdir(), `quaestor_ex_${Date.now()}.csv`);
  appendRows(csvPath, [
    {
      date: "2026-11-28",
      type: "Expenses",
      category: "Transportation",
      amount: 41.41,
      details: "Shell Petrol - Fuel",
      source_file: "s.pdf",
    },
    {
      date: "2026-11-29",
      type: "Expenses",
      category: "Dining Out",
      amount: 18.0,
      details: "McDonald's - Meal",
      source_file: "r.jpg",
    },
  ]);

  const examples = loadCsvExamples(csvPath, "18/10 SHELL-RADZI SAN 41.41", 5);
  assert.equal(examples.length, 2);
  assert.equal(examples[0].details, "Shell Petrol - Fuel");
  assert.equal(examples[0].category, "Transportation");

  fs.unlinkSync(csvPath);
});
