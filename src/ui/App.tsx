import path from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import { openImageViewer, pickFolderDialog, pickImagesDialog } from "../dialog.js";
import * as exporter from "../exporter.js";
import { isPdfFile } from "../pdf.js";
import { activeColumns, type BudgetRow } from "../schema.js";
import { LlamaServer, type ServerConfig } from "../server.js";
import { saveSettings, type UserSettings } from "../settings.js";
import { runBatch, scanImages, type WorkerEvent } from "../worker.js";
import { type HomeAction, HomeScreen } from "./HomeScreen.js";
import { InsertModal, type InsertPrefill } from "./InsertModal.js";
import { PathModal } from "./PathModal.js";
import { PdfPagesModal } from "./PdfPagesModal.js";
import { SettingsScreen } from "./SettingsScreen.js";
import { THEME } from "./theme.js";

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
  | { name: "pdf_pages"; filePath: string }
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
  const [pdfPagesMap, setPdfPagesMap] = useState<Record<string, number[]>>({});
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
  const [streamMeta, setStreamMeta] = useState<string>("");
  const [streamTail, setStreamTail] = useState<string>("");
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
    setStreamMeta("");
    setStreamTail("");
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
        columns: settings.columns,
        categories: settings.categories,
        pdfPages: pdfPagesMap,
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
            setStreamMeta("");
            setStreamTail("");
            pushLog(
              "info",
              `[${ev.index + 1}/${ev.total}] Processing ${ev.filename}...`,
            );
            break;
          case "file_log":
            pushLog("info", ev.text);
            break;
          case "stream_update":
            setStreamMeta(
              `Page ${ev.page}/${ev.totalPages} • ${ev.tokens} tok • ${ev.tokPerSec.toFixed(1)} tok/s`,
            );
            setStreamTail(ev.preview);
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
  }, [images, settings, pdfPagesMap, ensureBackgroundServer, refreshImages, pushLog]);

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
        } else if (input === "g") {
          const img = images[pickerIdx];
          if (img && isPdfFile(img.path)) {
            setScreen({ name: "pdf_pages", filePath: img.path });
          } else {
            setNotice({
              kind: "info",
              text: "Page selection is only available for .pdf files.",
            });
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
            const count = exporter.appendRows(
              settings.outputCsv,
              rows,
              settings.columns,
            );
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
        screen.name !== "pdf_pages" &&
        screen.name !== "edit_row" &&
        screen.name !== "insert" &&
        screen.name !== "path",
    },
  );

  const selectedCount = useMemo(
    () => images.filter((i) => i.selected).length,
    [images],
  );
  const enabledCols = useMemo(
    () => activeColumns(settings.columns),
    [settings.columns],
  );
  const totalAmount = useMemo(
    () =>
      rows.reduce((sum, r) => {
        const val = Number(r.amount ?? 0);
        return sum + (Number.isFinite(val) ? val : 0);
      }, 0),
    [rows],
  );

  const noticeColor =
    notice?.kind === "success"
      ? THEME.emerald
      : notice?.kind === "warning"
        ? THEME.amber
        : notice?.kind === "error"
          ? THEME.coral
          : THEME.muted;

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
        borderColor={THEME.border}
        paddingX={1}
        justifyContent="space-between"
      >
        <Box>
          <Text bold color={THEME.cyan}>
            ◈ Quaestor
          </Text>
          <Text color={THEME.muted}> │ </Text>
          <Text bold color={THEME.text}>
            {screen.name.toUpperCase()}
          </Text>
          <Text color={THEME.muted}> → {settings.outputCsv}</Text>
          {llmStatus !== "idle" && (
            <>
              <Text color={THEME.muted}> │ </Text>
              <Text
                color={
                  llmStatus === "ready"
                    ? THEME.emerald
                    : llmStatus === "error"
                      ? THEME.coral
                      : THEME.amber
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
            llmStatus={llmStatus}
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
                  No supported files found (.jpg, .jpeg, .png, .webp, .gif, .bmp, .pdf).
                </Text>
                <Text color="blue">
                  Press [o] to pick images, [f] to pick a folder, [p] to paste a path, or [i] for manual entry.
                </Text>
              </Box>
            ) : (
              images.map((img, idx) => {
                const active = idx === pickerIdx;
                const pdfPages = pdfPagesMap[img.path];
                const pageBadge = isPdfFile(img.path)
                  ? pdfPages && pdfPages.length > 0
                    ? ` [p:${pdfPages.join(",")}]`
                    : " [all pages]"
                  : "";
                return (
                  <Box key={img.path} justifyContent="space-between">
                    <Text
                      color={active ? THEME.cyan : img.selected ? THEME.text : THEME.muted}
                      bold={active}
                    >
                      {active ? "▸ " : "  "}
                      {img.selected ? "[x] " : "[ ] "}
                      {img.filename}
                      {pageBadge && <Text color={THEME.amber}>{pageBadge}</Text>}
                    </Text>
                    <Text color={img.cached ? THEME.cyan : THEME.muted}>
                      {img.cached ? "cached" : "pending"}
                    </Text>
                  </Box>
                );
              })
            )}
          </Box>
        )}

        {screen.name === "pdf_pages" && (
          <PdfPagesModal
            filePath={screen.filePath}
            initialPages={pdfPagesMap[screen.filePath]}
            onViewPdf={() =>
              viewPhotoByFilename(path.basename(screen.filePath), screen.filePath)
            }
            onCancel={() => setScreen({ name: "picker" })}
            onConfirm={(pages) => {
              setPdfPagesMap((prev) => ({ ...prev, [screen.filePath]: pages }));
              pushLog(
                "info",
                `Selected PDF pages for ${path.basename(screen.filePath)}: ${pages.join(", ")}`,
              );
              setNotice({
                kind: "success",
                text: `Selected ${pages.length} page(s) (${pages.join(",")}) for ${path.basename(screen.filePath)}.`,
              });
              setScreen({ name: "picker" });
            }}
          />
        )}

        {screen.name === "running" && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={THEME.cyan}
            paddingX={1}
          >
            <Text color={cancelling ? THEME.amber : THEME.cyan} bold>
              {cancelling ? "Cancelling batch..." : runStatus}
            </Text>
            <Box marginTop={1}>
              <ProgressBar done={runDone} total={runTotal} />
              <Text color={THEME.text}>
                {" "}
                {runDone}/{runTotal} files • {rows.length} rows
              </Text>
            </Box>
            {streamMeta && (
              <Box flexDirection="column" marginTop={1}>
                <Text color={THEME.emerald} bold>
                  ◈ Streaming LLM Output ({streamMeta})
                </Text>
                <Text color={THEME.muted}>{streamTail || "..."}</Text>
              </Box>
            )}
          </Box>
        )}

        {screen.name === "review" && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={THEME.border}
            paddingX={1}
          >
            <Text bold color={THEME.text}>
              ◈ Review Extracted Rows ({rows.length} rows • Total:{" "}
              <Text color={THEME.emerald}>{totalAmount.toFixed(2)}</Text> • Failed:{" "}
              <Text color={runFailed > 0 ? THEME.coral : THEME.muted}>
                {runFailed}
              </Text>
              )
            </Text>
            {rows.length === 0 ? (
              <Text color={THEME.muted}>
                No rows queued. Press [i] for manual entry or [Esc] to go back.
              </Text>
            ) : (
              <>
                <Text bold color={THEME.cyan}>
                  {"  "}
                  {enabledCols
                    .map((col) => {
                      if (col.type === "number") return col.label.padStart(8);
                      if (col.type === "date") return col.label.padEnd(10);
                      const width = col.key === "merchant" ? 22 : 14;
                      return col.label.slice(0, width).padEnd(width);
                    })
                    .join(" │ ")}{" "}
                  │ Source
                </Text>
                <Text color={THEME.border}>
                  {"  "}
                  {enabledCols
                    .map((col) => {
                      if (col.type === "number") return "────────";
                      if (col.type === "date") return "──────────";
                      const width = col.key === "merchant" ? 22 : 14;
                      return "─".repeat(width);
                    })
                    .join("─┼─")}
                  ─┼─{"─".repeat(18)}
                </Text>
                {rows.map((r, idx) => {
                  const active = idx === reviewIdx;
                  const cells = enabledCols.map((col) => {
                    const val = r[col.key];
                    if (col.type === "number") {
                      const num = Number(val ?? 0);
                      return (Number.isFinite(num) ? num.toFixed(2) : "0.00").padStart(8);
                    }
                    if (col.type === "date") {
                      return String(val || "----").padEnd(10);
                    }
                    const width = col.key === "merchant" ? 22 : 14;
                    return String(val ?? "").slice(0, width).padEnd(width);
                  });
                  return (
                    <Text
                      key={`${r.source_file}-${idx}`}
                      color={active ? THEME.cyan : THEME.text}
                      bold={active}
                    >
                      {active ? "▸ " : "  "}
                      {cells.join(" │ ")} │ {r.source_file}
                    </Text>
                  );
                })}
                {rows[reviewIdx]?._raw_ocr && (
                  <Box marginTop={1}>
                    <Text color={THEME.muted}>
                      ◈ Raw OCR (reference only, not exported):{" "}
                      <Text color={THEME.amber}>{rows[reviewIdx]._raw_ocr}</Text>
                    </Text>
                  </Box>
                )}
              </>
            )}
          </Box>
        )}

        {screen.name === "edit_row" && rows[screen.rowIndex] && (
          <InsertModal
            mode="edit"
            outputCsv={settings.outputCsv}
            columns={settings.columns}
            categories={settings.categories}
            sourceFile={rows[screen.rowIndex].source_file}
            rawOcr={rows[screen.rowIndex]._raw_ocr}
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
            prefill={Object.fromEntries(
              enabledCols.map((col) => {
                const raw = rows[screen.rowIndex][col.key];
                const str =
                  col.type === "number" && typeof raw === "number"
                    ? raw.toFixed(2)
                    : String(raw ?? "");
                return [col.key, str];
              }),
            )}
            onCancel={() => setScreen({ name: "review" })}
            onSubmit={(updated) => {
              const targetIdx = screen.rowIndex;
              setRows((prev) =>
                prev.map((r, i) => (i === targetIdx ? updated : r)),
              );
              pushLog(
                "info",
                `Edited row #${targetIdx + 1}: ${enabledCols.map((c) => updated[c.key]).join(" | ")}`,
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
            columns={settings.columns}
            categories={settings.categories}
            prefill={config.prefillInsert}
            onCancel={() => setScreen(returnScreen(screen.returnTo))}
            onSubmit={(row) => {
              try {
                exporter.appendRows(settings.outputCsv, [row], settings.columns);
                pushLog(
                  "success",
                  `Manual entry saved: ${enabledCols.map((c) => row[c.key]).join(" | ")} → ${settings.outputCsv}`,
                );
                setNotice({
                  kind: "success",
                  text: `Saved manual entry to ${settings.outputCsv}.`,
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
        borderColor={THEME.border}
        paddingX={1}
        marginBottom={1}
      >
        <Text bold color={THEME.muted}>
          ◈ Activity Log ({activityLog.length}){logExpanded ? " [expanded]" : ""} — press [l] to {logExpanded ? "collapse" : "expand"}
        </Text>
        {activityLog.length === 0 ? (
          <Text color={THEME.muted}>No activity yet.</Text>
        ) : (
          activityLog.slice(-(logExpanded ? 14 : 5)).map((entry, idx) => (
            <Text
              key={`${entry.time}-${idx}`}
              color={
                entry.kind === "success"
                  ? THEME.emerald
                  : entry.kind === "error"
                    ? THEME.coral
                    : entry.kind === "warning"
                      ? THEME.amber
                      : THEME.muted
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
          <Text color={THEME.muted}>
            ↑/↓ Move • Space Toggle • g PDF Pages • v View • o Files • f Folder • Enter Run OCR • l Log • s Settings • Esc Home • q Quit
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
  return <Text color={THEME.cyan}>[{bar}]</Text>;
}
