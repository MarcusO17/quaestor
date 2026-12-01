#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { render } from "ink";
import * as exporter from "./exporter.js";
import { getPdfPageCount, isPdfFile, parsePageSpec } from "./pdf.js";
import { type BudgetRow, newManualRow, todayIso } from "./schema.js";
import { loadSettings, type UserSettings } from "./settings.js";
import { App } from "./ui/App.js";
import { collectInputImages, runBatch } from "./worker.js";

const savedSettings = loadSettings();
const program = new Command();

program
  .name("quaestor")
  .description(
    "Quaestor — Batch-convert receipt & table photos into inbox.csv for Excel Power Query, with instant manual entry.",
  )
  .version("0.1.0")
  .argument("[target]", "Target folder or image file (skips Home straight to Picker)")
  .option("--dir <path>", "Directory to scan for photos")
  .option("-o, --output <path>", "Output CSV file path")
  .option("--cache <path>", "Checkpoint cache path")
  .option("--port <number>", "Port for on-demand llama-server")
  .option("--model <repo>", "Pass 1 Vision/OCR HuggingFace GGUF or local path")
  .option("--refine-model <repo>", "Pass 2 Text Refine/Enrich GGUF")
  .option("--no-refine", "Skip automatic Pass 2 Refine/Enrich (single-pass mode)")
  .option("--server-bin <path>", "Path to llama-server executable")
  .option("--fresh", "Ignore checkpoint cache and re-run OCR", false)
  .action((target: string | undefined, opts) => {
    const settings = mergeCliSettings(savedSettings, opts);
    const fallbackDir =
      typeof opts.dir === "string" && opts.dir.trim()
        ? opts.dir
        : settings.defaultDir || ".";
    const { resolvedDir, preselectFile } = resolveTarget(target, fallbackDir);

    render(
      <App
        config={{
          dir: resolvedDir,
          preselectFile,
          settings,
          startScreen: target ? "picker" : "home",
        }}
      />,
    );
  });

program
  .command("run [inputs...]")
  .description("Run headless batch OCR extraction and append directly to inbox.csv")
  .option("--pages <spec>", "1-based PDF pages to scan (e.g. 2-4 or 1,3)")
  .action(async (inputs: string[], cmdOpts: { pages?: string }) => {
    const opts = program.opts();
    const settings = mergeCliSettings(savedSettings, opts);

    const fallbackDir =
      typeof opts.dir === "string" && opts.dir.trim()
        ? opts.dir
        : settings.defaultDir || ".";
    const targets = inputs.length > 0 ? inputs : [fallbackDir];
    const files = collectInputImages(targets);
    if (files.length === 0) {
      console.error("No supported image files found.");
      process.exitCode = 0;
      return;
    }

    const pdfPages: Record<string, number[]> = {};
    if (cmdOpts.pages) {
      for (const f of files) {
        if (isPdfFile(f)) {
          const total = getPdfPageCount(f);
          const parsed = parsePageSpec(cmdOpts.pages, total);
          if (parsed.length > 0) {
            pdfPages[f] = parsed;
          }
        }
      }
    }

    console.error(`Processing ${files.length} image(s) with ${settings.model}...`);

    const controller = new AbortController();
    const onSigInt = () => controller.abort();
    process.once("SIGINT", onSigInt);

    const extractedRows: BudgetRow[] = [];
    let fatal = false;
    let hadFailures = false;

    await runBatch(
      {
        files,
        cachePath: settings.cachePath,
        outputCsv: settings.outputCsv,
        useCache: settings.useCache,
        columns: settings.columns,
        categories: settings.categories,
        categoryHints: settings.categoryHints,
        enableRefine: settings.enableRefine,
        refineModel: settings.refineModel,
        promptProfile: settings.promptProfile,
        personalRules: settings.personalRules,
        customPromptNote: settings.customPromptNote,
        pdfPages,
        serverConfig: {
          binary: settings.serverBin,
          model: settings.model,
          port: settings.port,
          startupTimeoutMs: 180_000,
        },
      },
      (ev) => {
        switch (ev.type) {
          case "server_starting":
            console.error(`Starting ${ev.passLabel} (${ev.model})...`);
            break;
          case "server_ready":
            console.error(`${ev.passLabel} is healthy and ready.`);
            break;
          case "processing_file":
            console.error(`[${ev.index + 1}/${ev.total}] Processing ${ev.filename}...`);
            break;
          case "file_log":
            console.error(`  ${ev.text}`);
            break;
          case "file_succeeded":
            console.error(
              `  [${ev.fromCache ? "cached" : "ocr"}] ${ev.filename} -> ${ev.rows.length} row(s)`,
            );
            extractedRows.push(...ev.rows);
            break;
          case "file_failed":
            hadFailures = true;
            console.error(`  [error] ${ev.filename}: ${ev.error}`);
            break;
          case "batch_finished":
            console.error(
              `Batch finished: ${ev.succeeded}/${ev.totalFiles} succeeded, ${ev.failed} failed${
                ev.cancelled ? " (cancelled)" : ""
              }`,
            );
            break;
          case "fatal_error":
            fatal = true;
            console.error(`Fatal error: ${ev.error}`);
            break;
        }
      },
      controller.signal,
    );

    process.removeListener("SIGINT", onSigInt);

    if (fatal) {
      process.exitCode = 1;
      return;
    }

    if (extractedRows.length === 0) {
      console.error(`No rows extracted; ${settings.outputCsv} was not modified.`);
    } else {
      const count = exporter.appendRows(
        settings.outputCsv,
        extractedRows,
        settings.columns,
      );
      console.log(`Appended ${count} row(s) to ${settings.outputCsv}.`);
    }

    if (hadFailures) {
      process.exitCode = 1;
    }
  });

program
  .command("add")
  .description("Instant manual entry (never spawns llama-server)")
  .option("-d, --date <YYYY-MM-DD>", "Transaction date (defaults to today)")
  .option("-t, --type <type>", "Transaction type (Expenses, Income, Savings)", "Expenses")
  .option("-m, --merchant <text>", "Details / Merchant - Inferred Description")
  .option("--details <text>", "Details / Merchant - Inferred Description")
  .option("-c, --category <name>", "Expense category")
  .option("-a, --amount <number>", "Plain decimal amount")
  .action((cmdOpts) => {
    const opts = program.opts();
    const settings = mergeCliSettings(savedSettings, opts);
    const detailsText = cmdOpts.details ?? cmdOpts.merchant;

    if (detailsText && cmdOpts.category && cmdOpts.amount) {
      try {
        const row = newManualRow(
          cmdOpts.date ?? todayIso(),
          detailsText,
          cmdOpts.category,
          cmdOpts.amount,
          cmdOpts.type,
        );
        exporter.appendRows(settings.outputCsv, [row], settings.columns);
        console.log(
          `Appended manual entry: ${row.date} | ${row.type} | ${row.category} | ${Number(row.amount).toFixed(2)} | ${row.details} -> ${settings.outputCsv}`,
        );
      } catch (err) {
        console.error(
          `Validation error: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exitCode = 1;
      }
      return;
    }

    const fallbackDir =
      typeof opts.dir === "string" && opts.dir.trim()
        ? opts.dir
        : settings.defaultDir || ".";

    render(
      <App
        config={{
          dir: fallbackDir,
          settings,
          startScreen: "insert",
          prefillInsert: {
            date: cmdOpts.date,
            type: cmdOpts.type,
            details: detailsText,
            category: cmdOpts.category,
            amount: cmdOpts.amount,
          },
        }}
      />,
    );
  });

function mergeCliSettings(
  base: UserSettings,
  opts: Record<string, unknown>,
): UserSettings {
  return {
    ...base,
    model: typeof opts.model === "string" ? opts.model : base.model,
    enableRefine: opts.refine === false ? false : base.enableRefine,
    refineModel:
      typeof opts.refineModel === "string"
        ? opts.refineModel
        : base.refineModel,
    port:
      typeof opts.port === "string" && Number.isInteger(Number(opts.port))
        ? Number(opts.port)
        : base.port,
    serverBin:
      typeof opts.serverBin === "string" ? opts.serverBin : base.serverBin,
    outputCsv: typeof opts.output === "string" ? opts.output : base.outputCsv,
    cachePath: typeof opts.cache === "string" ? opts.cache : base.cachePath,
    useCache: opts.fresh ? false : base.useCache,
  };
}

function resolveTarget(
  target: string | undefined,
  fallbackDir: string,
): { resolvedDir: string; preselectFile?: string } {
  if (!target) {
    return { resolvedDir: fallbackDir };
  }
  try {
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      return {
        resolvedDir: path.dirname(target) || ".",
        preselectFile: target,
      };
    }
  } catch {
    // Fall through
  }
  return { resolvedDir: target };
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
