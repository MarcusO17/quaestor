import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendCache, appendRows, loadCache } from "./exporter.js";
import type { BudgetRow } from "./schema.js";

test("writes CSV headers only when file is empty", () => {
  const csvPath = path.join(os.tmpdir(), `photo2xl_test_${Date.now()}.csv`);
  const row1: BudgetRow = {
    date: "2026-11-30",
    merchant: "Cafe A",
    category: "Dining",
    amount: 4.5,
    source_file: "r1.jpg",
  };
  const row2: BudgetRow = {
    date: "2026-11-30",
    merchant: "Market, B",
    category: "Groceries",
    amount: 19.25,
    source_file: "manual",
  };

  appendRows(csvPath, [row1]);
  appendRows(csvPath, [row2]);

  const lines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "date,merchant,category,amount,source_file");
  assert.equal(lines[1], "2026-11-30,Cafe A,Dining,4.5,r1.jpg");
  assert.equal(lines[2], '2026-11-30,"Market, B",Groceries,19.25,manual');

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
