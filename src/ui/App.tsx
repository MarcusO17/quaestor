import path from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import { openImageViewer, pickFolderDialog, pickImagesDialog } from "../dialog.js";
import * as exporter from "../exporter.js";
import type { BudgetRow } from "../schema.js";
import { LlamaServer, type ServerConfig } from "../server.js";
import { saveSettings, type UserSettings } from "../settings.js";
import { runBatch, scanImages, type WorkerEvent } from "../worker.js";
import { type HomeAction, HomeScreen } from "./HomeScreen.js";
import { InsertModal, type InsertPrefill } from "./InsertModal.js";
import { PathModal } from "./PathModal.js";
import { SettingsScreen } from "./SettingsScreen.js";

export interface AppConfig {
  dir: string;
  preselectFile?: string;
  settings: UserSettings;
  startScreen: "home" | "picker" | "insert";
  prefillInsert?: InsertPrefill;
}

type Screen =
  | { name: "home" }
  | { name: "settings" }
  | { name: "picker" }
  | { name: "running" }
  | { name: "review" }
  | { name: "edit_row"; rowIndex: number }
  | { name: "insert"; returnTo: "home" | "picker" | "review" }
  | { name: "path" };

interface SelectableImage {
  path: string;
  filename: string;
  selected: boolean;
  cached: boolean;
}

interface Notice {
  kind: "info" | "success" | "warning" | "error";
  text: string;
}

interface LogEntry {
  time: string;
  kind: Notice["kind"];
  text: string;
}

function nowTime(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function toServerConfig(settings: UserSettings): ServerConfig {
  return {
    binary: settings.serverBin,
    model: settings.model,
    port: settings.port,
    startupTimeoutMs: 180_000,
  };
}

function loadImages(
  dir: string,
  cachePath: string,
  useCache: boolean,
  preselectFile?: string,
): { images: SelectableImage[]; focusIdx: number; error?: string } {
  try {
    const cachedMap = useCache ? exporter.loadCache(cachePath) : new Map();
    const paths = scanImages(dir);
    const targetName = preselectFile ? path.basename(preselectFile) : null;
    let focusIdx = 0;

    const images = paths.map((imgPath, idx) => {
      const filename = path.basename(imgPath);
      const isMatch = targetName ? filename === targetName : true;
      if (targetName && isMatch) {
        focusIdx = idx;
      }
      return {
        path: imgPath,
        filename,
        selected: isMatch,
        cached: cachedMap.has(filename),
      };
    });

    return { images, focusIdx };
  } catch (err) {
    return {
      images: [],
      focusIdx: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function App({ config }: { config: AppConfig }) {
  const { exit } = useApp();

  const [settings, setSettings] = useState<UserSettings>(config.settings);
  const [dir, setDir] = useState(config.dir);
  const [preselectFile, setPreselectFile] = useState<string | undefined>(
    config.preselectFile,
  );
  const [screen, setScreen] = useState<Screen>(
    config.startScreen === "insert"
      ? { name: "insert", returnTo: "home" }
      : config.startScreen === "picker"
        ? { name: "picker" }
        : { name: "home" },
  );

  const [images, setImages] = useState<SelectableImage[]>([]);
  const [sourcePaths, setSourcePaths] = useState<Record<string, string>>({});
  const [pickerIdx, setPickerIdx] = useState(0);
  const [rows, setRows] = useState<BudgetRow[]>([]);
  const [reviewIdx, setReviewIdx] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [activityLog, setActivityLog] = useState<LogEntry[]>([]);
  const [logExpanded, setLogExpanded] = useState(false);

  const [llmStatus, setLlmStatus] = useState<
    "idle" | "starting" | "ready" | "error"
  >("idle");
  const [llmError, setLlmError] = useState<string | null>(null);

  const [runTotal, setRunTotal] = useState(0);
  const [runDone, setRunDone] = useState(0);
  const [runFailed, setRunFailed] = useState(0);
  const [runStatus, setRunStatus] = useState("");
  const [cancelling, setCancelling] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const serverAbortRef = useRef<AbortController | null>(null);
  const serverPromiseRef = useRef<Promise<LlamaServer> | null>(null);
  const serverInstanceRef = useRef<LlamaServer | null>(null);

  const pushLog = useCallback((kind: Notice["kind"], text: string) => {
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 120);
    if (!clean) return;
    setActivityLog((prev) => [
      ...prev.slice(-99),
      { time: nowTime(), kind, text: clean },
    ]);
  }, []);

  const stopBackgroundServer = useCallback(() => {
    if (serverInstanceRef.current || serverPromiseRef.current) {
      pushLog("info", "Stopping background llama-server.");
    }
    serverAbortRef.current?.abort();
    serverAbortRef.current = null;
    serverInstanceRef.current?.stop();
    serverInstanceRef.current = null;
    serverPromiseRef.current = null;
    setLlmStatus("idle");
    setLlmError(null);
  }, [pushLog]);

  const ensureBackgroundServer = useCallback(
    (activeSettings: UserSettings = settings) => {
      if (serverInstanceRef.current?.isRunning || serverPromiseRef.current) {
        return;
      }
      const controller = new AbortController();
      serverAbortRef.current = controller;
      setLlmStatus("starting");
      setLlmError(null);
      pushLog(
        "info",
        `Starting llama-server (-hf ${activeSettings.model} --port ${activeSettings.port} --temp 0)`,
      );

      const promise = LlamaServer.start(
        toServerConfig(activeSettings),
        controller.signal,
        (line) => {
          if (
            /error|failed|download|loading|listening|model|clip|mmproj|warming/i.test(
              line,
            )
          ) {
            pushLog("info", `[llama] ${line}`);
          }
        },
      );
      serverPromiseRef.current = promise;

      promise
        .then((srv) => {
          if (controller.signal.aborted) {
            srv.stop();
            return;
          }
          serverInstanceRef.current = srv;
          setLlmStatus("ready");
          pushLog("success", `llama-server ready on ${srv.baseUrl}`);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          serverPromiseRef.current = null;
          const msg = err instanceof Error ? err.message : String(err);
          setLlmStatus("error");
          setLlmError(msg);
          pushLog("error", `llama-server failed: ${msg}`);
        });
    },
    [settings, pushLog],
  );

  const refreshImages = useCallback(
    (
      targetDir = dir,
      targetFile = preselectFile,
      activeSettings = settings,
    ) => {
      const res = loadImages(
        targetDir,
        activeSettings.cachePath,
        activeSettings.useCache,
        targetFile,
      );
      setImages(res.images);
      setSourcePaths((prev) => {
        const next = { ...prev };
        for (const img of res.images) {
          next[img.filename] = img.path;
        }
        return next;
      });
      setPickerIdx(res.focusIdx);
      if (res.error) {
        setNotice({ kind: "error", text: `Scan failed: ${res.error}` });
      }
    },
    [dir, preselectFile, settings],
  );

  useEffect(() => {
    if (config.startScreen === "picker") {
      refreshImages(config.dir, config.preselectFile, config.settings);
      ensureBackgroundServer(config.settings);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      serverAbortRef.current?.abort();
      serverInstanceRef.current?.stop();
    };
  }, []);

  const quitApp = useCallback(() => {
    abortRef.current?.abort();
    stopBackgroundServer();
    exit();
  }, [exit, stopBackgroundServer]);

  const startBatch = useCallback(() => {
    const selected = images.filter((i) => i.selected).map((i) => i.path);
    if (selected.length === 0) {
      setNotice({ kind: "warning", text: "Select at least one image first." });
      return;
    }

    ensureBackgroundServer(settings);

    setRows([]);
    setReviewIdx(0);
    setRunTotal(selected.length);
    setRunDone(0);
    setRunFailed(0);
    setRunStatus("Preparing batch...");
    setCancelling(false);
    setNotice(null);
    setScreen({ name: "running" });
    pushLog("info", `Started batch OCR for ${selected.length} image(s).`);

    const controller = new AbortController();
    abortRef.current = controller;

    const sharedServer = serverInstanceRef.current?.isRunning
      ? Promise.resolve(serverInstanceRef.current)
      : (serverPromiseRef.current ?? undefined);

    void runBatch(
      {
        files: selected,
        cachePath: settings.cachePath,
        useCache: settings.useCache,
        serverConfig: toServerConfig(settings),
        sharedServer,
      },
      (ev: WorkerEvent) => {
        switch (ev.type) {
          case "server_starting":
            setRunStatus(
              `Starting llama-server (${settings.model}) on port ${settings.port}...`,
            );
            pushLog("info", "Waiting for llama-server /health...");
            break;
          case "server_log":
            if (/error|failed|download|loading|listening|model/i.test(ev.line)) {
              pushLog("info", `[llama] ${ev.line}`);
            }
            break;
          case "server_ready":
            setRunStatus("llama-server ready");
            pushLog("success", "llama-server passed /health check.");
            break;
          case "processing_file":
            setRunStatus(
              `Extracting [${ev.index + 1}/${ev.total}] ${ev.filename}...`,
            );
            pushLog(
              "info",
              `[${ev.index + 1}/${ev.total}] Processing ${ev.filename}...`,
            );
            break;
          case "file_succeeded":
            setRunDone((d) => d + 1);
            setRows((prev) => [...prev, ...ev.rows]);
            pushLog(
              "success",
              `[${ev.fromCache ? "cached" : "ocr"}] ${ev.filename} → ${ev.rows.length} row(s)`,
            );
            break;
          case "file_failed":
            setRunDone((d) => d + 1);
            setRunFailed((f) => f + 1);
            pushLog("error", `[err] ${ev.filename}: ${ev.error}`);
            break;
          case "fatal_error":
            abortRef.current = null;
            pushLog("error", `Fatal: ${ev.error}`);
            setNotice({ kind: "error", text: ev.error });
            setScreen({ name: "picker" });
            break;
          case "batch_finished":
            abortRef.current = null;
            refreshImages();
            if (ev.cancelled) {
              pushLog(
                "warning",
                `Batch cancelled (${ev.succeeded} ok, ${ev.failed} err).`,
              );
              setNotice({
                kind: "warning",
                text: `Cancelled (${ev.succeeded} ok, ${ev.failed} err).`,
              });
            } else if (ev.failed > 0) {
              pushLog(
                "warning",
                `Batch finished: ${ev.succeeded} ok, ${ev.failed} failed.`,
              );
              setNotice({
                kind: "warning",
                text: `Batch done: ${ev.succeeded} ok, ${ev.failed} failed. Press [e] to export.`,
              });
            } else {
              pushLog(
                "success",
                `Batch finished: ${ev.succeeded} file(s) extracted.`,
              );
              setNotice({
                kind: "success",
                text: `Batch complete (${ev.succeeded} file(s)). Press [e] to append to ${settings.outputCsv}.`,
              });
            }
            setScreen({ name: "review" });
            break;
        }
      },
      controller.signal,
    );
  }, [images, settings, ensureBackgroundServer, refreshImages, pushLog]);

  const viewPhotoByFilename = useCallback(
    (filename: string, explicitPath?: string) => {
      const targetPath =
        explicitPath ??
        sourcePaths[filename] ??
        path.join(dir, filename);
      try {
        openImageViewer(targetPath);
        pushLog("info", `Opened photo: ${filename}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushLog("error", msg);
        setNotice({ kind: "error", text: msg });
      }
    },
    [sourcePaths, dir, pushLog],
  );

  const openImagesPicker = useCallback(() => {
    setDialogOpen(true);
    setNotice({
      kind: "info",
      text: "Waiting for Windows Explorer image selection...",
    });
    void pickImagesDialog(dir)
      .then((selectedFiles) => {
        if (selectedFiles.length === 0) {
          setNotice({ kind: "info", text: "Explorer selection cancelled." });
          return;
        }
        const cachedMap = settings.useCache
          ? exporter.loadCache(settings.cachePath)
          : new Map();
        const firstParent = path.dirname(selectedFiles[0]) || dir;
        setDir(firstParent);
        setPreselectFile(undefined);
        setImages(
          selectedFiles.map((filePath) => {
            const filename = path.basename(filePath);
            return {
              path: filePath,
              filename,
              selected: true,
              cached: cachedMap.has(filename),
            };
          }),
        );
        setSourcePaths((prev) => {
          const next = { ...prev };
          for (const filePath of selectedFiles) {
            next[path.basename(filePath)] = filePath;
          }
          return next;
        });
        setPickerIdx(0);
        ensureBackgroundServer(settings);
        setScreen({ name: "picker" });
        pushLog("success", `Picked ${selectedFiles.length} image(s) via Explorer.`);
        setNotice({
          kind: "success",
          text: `Selected ${selectedFiles.length} image(s) from Explorer.`,
        });
      })
      .catch((err) => {
        setNotice({
          kind: "error",
          text: `Explorer failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        setDialogOpen(false);
      });
  }, [dir, settings, ensureBackgroundServer]);

  const openFolderPicker = useCallback(() => {
    setDialogOpen(true);
    setNotice({
      kind: "info",
      text: "Waiting for Windows Explorer folder selection...",
    });
    void pickFolderDialog(dir)
      .then((selectedFolder) => {
        if (!selectedFolder) {
          setNotice({ kind: "info", text: "Explorer selection cancelled." });
          return;
        }
        setDir(selectedFolder);
        setPreselectFile(undefined);
        refreshImages(selectedFolder, undefined, settings);
        ensureBackgroundServer(settings);
        setScreen({ name: "picker" });
        pushLog("success", `Loaded folder via Explorer: ${selectedFolder}`);
        setNotice({
          kind: "success",
          text: `Loaded folder ${selectedFolder}`,
        });
      })
      .catch((err) => {
        setNotice({
          kind: "error",
          text: `Explorer failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        setDialogOpen(false);
      });
  }, [dir, settings, refreshImages, ensureBackgroundServer]);

  const handleHomeAction = useCallback(
    (action: HomeAction) => {
      switch (action) {
        case "pick_images":
          openImagesPicker();
          break;
        case "pick_folder":
          openFolderPicker();
          break;
        case "browse_current":
          refreshImages(dir, undefined, settings);
          ensureBackgroundServer(settings);
          setScreen({ name: "picker" });
          break;
        case "manual_entry":
          setScreen({ name: "insert", returnTo: "home" });
          break;
        case "settings":
          setScreen({ name: "settings" });
          break;
        case "toggle_log":
          setLogExpanded((v) => !v);
          break;
        case "quit":
          quitApp();
          break;
      }
    },
    [
      openImagesPicker,
      openFolderPicker,
      refreshImages,
      dir,
      settings,
      ensureBackgroundServer,
      quitApp,
    ],
  );

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        quitApp();
        return;
      }

      if (screen.name === "picker") {
        if (input === "q") {
          quitApp();
        } else if (key.escape || input === "h") {
          setScreen({ name: "home" });
        } else if (key.downArrow || input === "j") {
          setPickerIdx((i) => (images.length ? (i + 1) % images.length : 0));
        } else if (key.upArrow || input === "k") {
          setPickerIdx((i) =>
            images.length ? (i - 1 + images.length) % images.length : 0,
          );
        } else if (input === " ") {
          setImages((prev) =>
            prev.map((img, idx) =>
              idx === pickerIdx ? { ...img, selected: !img.selected } : img,
            ),
          );
        } else if (input === "a") {
          setImages((prev) => prev.map((img) => ({ ...img, selected: true })));
        } else if (input === "n") {
          setImages((prev) => prev.map((img) => ({ ...img, selected: false })));
        } else if (input === "r") {
          refreshImages();
          setNotice({ kind: "info", text: "Rescanned folder." });
        } else if (input === "x") {
          exporter.clearCache(settings.cachePath);
          refreshImages();
          setNotice({ kind: "info", text: "Cleared checkpoint cache." });
        } else if (input === "o") {
          openImagesPicker();
        } else if (input === "f") {
          openFolderPicker();
        } else if (input === "p") {
          setScreen({ name: "path" });
        } else if (input === "i") {
          setScreen({ name: "insert", returnTo: "picker" });
        } else if (input === "v") {
          const img = images[pickerIdx];
          if (img) {
            viewPhotoByFilename(img.filename, img.path);
          }
        } else if (input === "s") {
          setScreen({ name: "settings" });
        } else if (input === "l") {
          setLogExpanded((v) => !v);
        } else if (key.return) {
          startBatch();
        }
      } else if (screen.name === "running") {
        if (key.escape || input === "c") {
          setCancelling(true);
          abortRef.current?.abort();
        } else if (input === "l") {
          setLogExpanded((v) => !v);
        }
      } else if (screen.name === "review") {
        if (input === "q") {
          quitApp();
        } else if (key.escape || input === "b") {
          setScreen({ name: "picker" });
        } else if (input === "l") {
          setLogExpanded((v) => !v);
        } else if (key.downArrow || input === "j") {
          setReviewIdx((i) => (rows.length ? (i + 1) % rows.length : 0));
        } else if (key.upArrow || input === "k") {
          setReviewIdx((i) =>
            rows.length ? (i - 1 + rows.length) % rows.length : 0,
          );
        } else if (input === "d" || key.delete) {
          setRows((prev) => {
            const next = prev.filter((_, idx) => idx !== reviewIdx);
            setReviewIdx((idx) => Math.min(idx, Math.max(0, next.length - 1)));
            return next;
          });
          setNotice({ kind: "info", text: "Removed selected row." });
        } else if (input === "v") {
          const row = rows[reviewIdx];
          if (row && row.source_file !== "manual") {
            viewPhotoByFilename(row.source_file);
          }
        } else if (key.return) {
          if (rows[reviewIdx]) {
            setScreen({ name: "edit_row", rowIndex: reviewIdx });
          }
        } else if (input === "i") {
          setScreen({ name: "insert", returnTo: "review" });
        } else if (input === "e") {
          if (rows.length === 0) {
            setNotice({ kind: "warning", text: "No rows to export." });
            return;
          }
          try {
            const count = exporter.appendRows(settings.outputCsv, rows);
            setRows([]);
            setReviewIdx(0);
            pushLog("success", `Appended ${count} row(s) to ${settings.outputCsv}.`);
            setNotice({
              kind: "success",
              text: `Appended ${count} row(s) to ${settings.outputCsv}.`,
            });
            setScreen({ name: "picker" });
          } catch (err) {
            setNotice({
              kind: "error",
              text: `CSV export failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }
    },
    {
      isActive:
        !dialogOpen &&
        screen.name !== "home" &&
        screen.name !== "settings" &&
        screen.name !== "edit_row" &&
        screen.name !== "insert" &&
        screen.name !== "path",
    },
  );

  const selectedCount = useMemo(
    () => images.filter((i) => i.selected).length,
    [images],
  );
  const totalAmount = useMemo(
    () => rows.reduce((sum, r) => sum + r.amount, 0),
    [rows],
  );

  const noticeColor =
    notice?.kind === "success"
      ? "green"
      : notice?.kind === "warning"
        ? "yellow"
        : notice?.kind === "error"
          ? "red"
          : "gray";

  const returnScreen = (
    target: "home" | "picker" | "review",
  ): Screen => {
    if (target === "home") return { name: "home" };
    if (target === "picker") return { name: "picker" };
    return { name: "review" };
  };

  return (
    <Box flexDirection="column" padding={1}>
      {/* Header */}
      <Box
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        justifyContent="space-between"
      >
        <Box>
          <Text bold color="blue">
            photo2xl
          </Text>
          <Text color="gray"> │ </Text>
          <Text bold>{screen.name.toUpperCase()}</Text>
          <Text color="gray"> → {settings.outputCsv}</Text>
          {llmStatus !== "idle" && (
            <>
              <Text color="gray"> │ </Text>
              <Text
                color={
                  llmStatus === "ready"
                    ? "green"
                    : llmStatus === "error"
                      ? "red"
                      : "yellow"
                }
              >
                {llmStatus === "ready"
                  ? "LLM: ready"
                  : llmStatus === "error"
                    ? `LLM: error${llmError ? ` (${llmError.slice(0, 32)})` : ""}`
                    : "LLM: starting..."}
              </Text>
            </>
          )}
        </Box>
        {notice && <Text color={noticeColor}>{notice.text}</Text>}
      </Box>

      {/* Body */}
      <Box flexDirection="column" marginY={1}>
        {screen.name === "home" && (
          <HomeScreen
            dir={dir}
            settings={settings}
            disabled={dialogOpen}
            onAction={handleHomeAction}
          />
        )}

        {screen.name === "settings" && (
          <SettingsScreen
            settings={settings}
            onCancel={() => setScreen({ name: "home" })}
            onSave={(next) => {
              const serverChanged =
                next.model !== settings.model ||
                next.port !== settings.port ||
                next.serverBin !== settings.serverBin;
              try {
                saveSettings(next);
              } catch {
                // Non-fatal if working dir is read-only
              }
              setSettings(next);
              if (serverChanged) {
                stopBackgroundServer();
              }
              setNotice({
                kind: "success",
                text: serverChanged
                  ? `Saved settings (model: ${next.model}).`
                  : "Saved settings.",
              });
              setScreen({ name: "home" });
            }}
          />
        )}

        {screen.name === "picker" && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="gray"
            paddingX={1}
          >
            <Text bold>
              Photos in {dir} ({selectedCount}/{images.length} selected)
            </Text>
            {images.length === 0 ? (
              <Box flexDirection="column" marginY={1}>
                <Text color="gray">
                  No supported images found (.jpg, .jpeg, .png, .webp, .gif, .bmp).
                </Text>
                <Text color="blue">
                  Press [o] to pick images, [f] to pick a folder, [p] to paste a path, or [i] for manual entry.
                </Text>
              </Box>
            ) : (
              images.map((img, idx) => {
                const active = idx === pickerIdx;
                return (
                  <Box key={img.path} justifyContent="space-between">
                    <Text
                      color={active ? "blue" : img.selected ? "white" : "gray"}
                      bold={active}
                    >
                      {active ? "▸ " : "  "}
                      {img.selected ? "[x] " : "[ ] "}
                      {img.filename}
                    </Text>
                    <Text color={img.cached ? "blue" : "gray"}>
                      {img.cached ? "cached" : "pending"}
                    </Text>
                  </Box>
                );
              })
            )}
          </Box>
        )}

        {screen.name === "running" && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="blue"
            paddingX={1}
          >
            <Text color={cancelling ? "yellow" : "blue"} bold>
              {cancelling ? "Cancelling batch..." : runStatus}
            </Text>
            <Box marginTop={1}>
              <ProgressBar done={runDone} total={runTotal} />
              <Text>
                {" "}
                {runDone}/{runTotal} files • {rows.length} rows
              </Text>
            </Box>
          </Box>
        )}

        {screen.name === "review" && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="gray"
            paddingX={1}
          >
            <Text bold>
              Review Extracted Rows ({rows.length} rows • Total:{" "}
              <Text color="green">{totalAmount.toFixed(2)}</Text> • Failed:{" "}
              <Text color={runFailed > 0 ? "red" : "gray"}>{runFailed}</Text>)
            </Text>
            {rows.length === 0 ? (
              <Text color="gray">
                No rows queued. Press [i] for manual entry or [Esc] to go back.
              </Text>
            ) : (
              rows.map((r, idx) => {
                const active = idx === reviewIdx;
                return (
                  <Text
                    key={`${r.source_file}-${idx}`}
                    color={active ? "blue" : "white"}
                    bold={active}
                  >
                    {active ? "▸ " : "  "}
                    {(r.date || "----").padEnd(10)} │{" "}
                    {r.merchant.slice(0, 24).padEnd(24)} │{" "}
                    {r.category.slice(0, 14).padEnd(14)} │{" "}
                    {r.amount.toFixed(2).padStart(8)} │ {r.source_file}
                  </Text>
                );
              })
            )}
          </Box>
        )}

        {screen.name === "edit_row" && rows[screen.rowIndex] && (
          <InsertModal
            mode="edit"
            outputCsv={settings.outputCsv}
            sourceFile={rows[screen.rowIndex].source_file}
            photoPath={
              rows[screen.rowIndex].source_file !== "manual"
                ? (sourcePaths[rows[screen.rowIndex].source_file] ??
                  path.join(dir, rows[screen.rowIndex].source_file))
                : undefined
            }
            onViewPhoto={
              rows[screen.rowIndex].source_file !== "manual"
                ? () => viewPhotoByFilename(rows[screen.rowIndex].source_file)
                : undefined
            }
            prefill={{
              date: rows[screen.rowIndex].date,
              merchant: rows[screen.rowIndex].merchant,
              category: rows[screen.rowIndex].category,
              amount: rows[screen.rowIndex].amount.toFixed(2),
            }}
            onCancel={() => setScreen({ name: "review" })}
            onSubmit={(updated) => {
              const targetIdx = screen.rowIndex;
              setRows((prev) =>
                prev.map((r, i) => (i === targetIdx ? updated : r)),
              );
              pushLog(
                "info",
                `Edited row #${targetIdx + 1}: ${updated.date || "(no date)"} | ${updated.merchant} | ${updated.category} | ${updated.amount.toFixed(2)}`,
              );
              setNotice({
                kind: "success",
                text: `Updated row #${targetIdx + 1}. Press [e] when ready to export.`,
              });
              setScreen({ name: "review" });
            }}
          />
        )}

        {screen.name === "insert" && (
          <InsertModal
            outputCsv={settings.outputCsv}
            prefill={config.prefillInsert}
            onCancel={() => setScreen(returnScreen(screen.returnTo))}
            onSubmit={(row) => {
              try {
                exporter.appendRows(settings.outputCsv, [row]);
                pushLog(
                  "success",
                  `Manual entry saved: ${row.merchant} (${row.amount.toFixed(2)}) → ${settings.outputCsv}`,
                );
                setNotice({
                  kind: "success",
                  text: `Saved manual entry (${row.merchant} ${row.amount.toFixed(2)}) to ${settings.outputCsv}.`,
                });
                setScreen(returnScreen(screen.returnTo));
              } catch (err) {
                setNotice({
                  kind: "error",
                  text: `Failed to save: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
            }}
          />
        )}

        {screen.name === "path" && (
          <PathModal
            initialPath={dir}
            onCancel={() => setScreen({ name: "picker" })}
            onSelectDir={(newDir) => {
              setDir(newDir);
              setPreselectFile(undefined);
              refreshImages(newDir, undefined, settings);
              ensureBackgroundServer(settings);
              setNotice({ kind: "info", text: `Loaded folder ${newDir}` });
              setScreen({ name: "picker" });
            }}
            onSelectFile={(newDir, file) => {
              setDir(newDir);
              setPreselectFile(file);
              refreshImages(newDir, file, settings);
              ensureBackgroundServer(settings);
              setNotice({ kind: "info", text: `Targeted image ${file}` });
              setScreen({ name: "picker" });
            }}
          />
        )}
      </Box>

      {/* Persistent Activity Log */}
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        marginBottom={1}
      >
        <Text bold color="gray">
          Activity Log ({activityLog.length}){logExpanded ? " [expanded]" : ""} — press [l] to {logExpanded ? "collapse" : "expand"}
        </Text>
        {activityLog.length === 0 ? (
          <Text color="gray">No activity yet.</Text>
        ) : (
          activityLog.slice(-(logExpanded ? 14 : 5)).map((entry, idx) => (
            <Text
              key={`${entry.time}-${idx}`}
              color={
                entry.kind === "success"
                  ? "green"
                  : entry.kind === "error"
                    ? "red"
                    : entry.kind === "warning"
                      ? "yellow"
                      : "gray"
              }
            >
              [{entry.time}] {entry.text}
            </Text>
          ))
        )}
      </Box>

      {/* Footer Keybind Bar */}
      <Box>
        {screen.name === "home" && (
          <Text color="gray">
            ↑/↓ Navigate • Enter Select • o Pick Images • f Pick Folder • i Manual • s Settings • q Quit
          </Text>
        )}
        {screen.name === "picker" && (
          <Text color="gray">
            ↑/↓ Move • Space Toggle • v View Photo • o Images • f Folder • p Path • Enter Run OCR • l Log • i Manual • s Settings • Esc Home • q Quit
          </Text>
        )}
        {screen.name === "running" && (
          <Text color="gray">Esc Cancel Batch • l Toggle Log • Ctrl+C Quit</Text>
        )}
        {screen.name === "review" && (
          <Text color="gray">
            ↑/↓ Move • v View Photo • Enter Edit Row • d Delete • e Export to CSV • l Log • i Manual • Esc Back • q Quit
          </Text>
        )}
      </Box>
    </Box>
  );
}

function ProgressBar({ done, total }: { done: number; total: number }) {
  const width = 24;
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * width);
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  return <Text color="blue">[{bar}]</Text>;
}
