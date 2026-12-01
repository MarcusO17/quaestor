import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CACHE_PATH, DEFAULT_CSV_PATH } from "./exporter.js";
import {
  type ColumnSpec,
  type ColumnType,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
  PROMPT_PROFILES,
  type PromptProfileId,
} from "./schema.js";
import {
  DEFAULT_MODEL,
  DEFAULT_PORT,
  DEFAULT_REFINE_MODEL,
  resolveDefaultBinary,
} from "./server.js";

export const DEFAULT_SETTINGS_PATH = ".quaestor_settings.json";

export interface ModelChoice {
  id: string;
  label: string;
  source: "hf" | "local";
  sizeLabel?: string;
}

export const VISION_MODEL_PRESETS: ReadonlyArray<ModelChoice> = [
  { id: "Qwen/Qwen3-VL-2B-Instruct-GGUF:Q8_0", label: "Qwen3-VL 2B Instruct (Q8_0)", source: "hf" },
  { id: "Qwen/Qwen3-VL-2B-Instruct-GGUF:Q4_K_M", label: "Qwen3-VL 2B Instruct (Q4_K_M)", source: "hf" },
  { id: "PaddlePaddle/PaddleOCR-VL-1.6-GGUF", label: "PaddleOCR-VL 1.6 (0.9B)", source: "hf" },
  { id: "ggml-org/GLM-OCR-GGUF:Q8_0", label: "GLM-OCR (Q8_0)", source: "hf" },
  { id: "Abiray/OvisOCR2-GGUF:Q8_0", label: "OvisOCR2 (0.8B Q8_0)", source: "hf" },
];

export const REFINE_MODEL_PRESETS: ReadonlyArray<ModelChoice> = [
  { id: "ggml-org/Qwen3.5-4B-GGUF:Q4_K_M", label: "Qwen3.5 4B (Q4_K_M)", source: "hf" },
  { id: "AtomicChat/Qwen3.5-4B-GGUF:Q4_K_M", label: "Qwen3.5 4B AtomicChat (Q4_K_M)", source: "hf" },
];

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function discoverLocalGgufModels(): ModelChoice[] {
  const seen = new Set<string>();
  const results: ModelChoice[] = [];
  const searchDirs = [
    process.env.LLAMA_MODEL_PATH,
    "E:\\003Resources\\003Model",
    path.resolve(process.cwd(), "models"),
  ].filter((d): d is string => Boolean(d));

  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) continue;
      const entries = fs.readdirSync(dir, { recursive: true });
      for (const entry of entries) {
        if (typeof entry !== "string" || !entry.toLowerCase().endsWith(".gguf")) {
          continue;
        }
        const base = path.basename(entry);
        if (base.toLowerCase().includes("mmproj")) {
          continue;
        }
        const fullPath = path.join(dir, entry);
        if (seen.has(fullPath)) continue;
        seen.add(fullPath);

        let sizeLabel: string | undefined;
        try {
          sizeLabel = formatBytes(fs.statSync(fullPath).size);
        } catch {
          // ignore
        }

        results.push({
          id: fullPath,
          label: base.replace(/\.gguf$/i, ""),
          source: "local",
          sizeLabel,
        });
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  return results;
}

export function listVisionModelChoices(): ModelChoice[] {
  return [...VISION_MODEL_PRESETS, ...discoverLocalGgufModels()];
}

export function listRefineModelChoices(): ModelChoice[] {
  return [...REFINE_MODEL_PRESETS, ...discoverLocalGgufModels()];
}

export interface UserSettings {
  /** Pass 1 Vision/OCR model (photos & scanned PDFs). */
  model: string;
  /** Whether to automatically run Pass 2 Refine/Enrich during batch extraction. */
  enableRefine: boolean;
  /** Pass 2 Text-only refine/enrich model (e.g. Qwen3.5 4B Q4_K_M). */
  refineModel: string;
  /** Default folder used for scanning & Windows Explorer dialogs. */
  defaultDir: string;
  port: number;
  serverBin: string;
  outputCsv: string;
  cachePath: string;
  useCache: boolean;
  categories: string[];
  categoryHints: Record<string, string>;
  columns: ColumnSpec[];
  promptProfile: PromptProfileId;
  personalRules: string[];
  customPromptNote: string;
}

export function defaultSettings(): UserSettings {
  return {
    model: DEFAULT_MODEL,
    enableRefine: true,
    refineModel: DEFAULT_REFINE_MODEL,
    defaultDir: "",
    port: DEFAULT_PORT,
    serverBin: resolveDefaultBinary(),
    outputCsv: DEFAULT_CSV_PATH,
    cachePath: DEFAULT_CACHE_PATH,
    useCache: true,
    categories: [...DEFAULT_CATEGORIES],
    categoryHints: {},
    columns: DEFAULT_COLUMNS.map((c) => ({ ...c })),
    promptProfile: "auto",
    personalRules: ["Default currency is MYR (strip RM prefix)."],
    customPromptNote: "",
  };
}

function sanitizeColumns(raw: unknown): ColumnSpec[] | null {
  if (!Array.isArray(raw)) return null;
  const validTypes = new Set<ColumnType>(["date", "string", "category", "number"]);
  const cleaned: ColumnSpec[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<ColumnSpec>;
    const key =
      typeof obj.key === "string"
        ? obj.key.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_")
        : "";
    if (!key || key === "source_file" || seen.has(key)) continue;
    seen.add(key);

    const type: ColumnType =
      typeof obj.type === "string" && validTypes.has(obj.type as ColumnType)
        ? (obj.type as ColumnType)
        : "string";
    const label =
      typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : key;
    const description =
      typeof obj.description === "string" && obj.description.trim()
        ? obj.description.trim()
        : `Extract ${label}.`;
    const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;

    cleaned.push({ key, label, type, description, enabled });
  }

  return cleaned.length > 0 ? cleaned : null;
}

export function loadSettings(
  settingsPath = DEFAULT_SETTINGS_PATH,
): UserSettings {
  const defaults = defaultSettings();
  if (!fs.existsSync(settingsPath)) {
    return defaults;
  }

  try {
    const raw = JSON.parse(
      fs.readFileSync(settingsPath, "utf8"),
    ) as Partial<UserSettings>;

    const categories = Array.isArray(raw.categories)
      ? raw.categories
          .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          .map((c) => c.trim())
      : defaults.categories;

    const categoryHints: Record<string, string> = {};
    if (raw.categoryHints && typeof raw.categoryHints === "object") {
      for (const [k, v] of Object.entries(raw.categoryHints)) {
        if (typeof v === "string" && v.trim()) {
          categoryHints[k.trim()] = v.trim();
        }
      }
    }

    const columns = sanitizeColumns(raw.columns) ?? defaults.columns;
    const validProfiles = new Set<string>(PROMPT_PROFILES.map((p) => p.id));
    const promptProfile: PromptProfileId =
      typeof raw.promptProfile === "string" && validProfiles.has(raw.promptProfile)
        ? (raw.promptProfile as PromptProfileId)
        : defaults.promptProfile;
    const personalRules = Array.isArray(raw.personalRules)
      ? raw.personalRules
          .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
          .map((r) => r.trim())
      : defaults.personalRules;
    const customPromptNote =
      typeof raw.customPromptNote === "string"
        ? raw.customPromptNote.trim()
        : defaults.customPromptNote;

    const parsedRefineModel =
      typeof raw.refineModel === "string" &&
      raw.refineModel.trim() &&
      raw.refineModel.trim().toLowerCase() !== "none"
        ? raw.refineModel.trim()
        : defaults.refineModel;
    const enableRefine =
      typeof raw.enableRefine === "boolean"
        ? raw.enableRefine
        : raw.refineModel?.trim().toLowerCase() === "none"
          ? false
          : defaults.enableRefine;

    return {
      model:
        typeof raw.model === "string" && raw.model.trim()
          ? raw.model.trim()
          : defaults.model,
      enableRefine,
      refineModel: parsedRefineModel,
      defaultDir:
        typeof raw.defaultDir === "string" ? raw.defaultDir.trim() : defaults.defaultDir,
      port:
        typeof raw.port === "number" &&
        Number.isInteger(raw.port) &&
        raw.port > 0 &&
        raw.port <= 65535
          ? raw.port
          : defaults.port,
      serverBin:
        typeof raw.serverBin === "string" && raw.serverBin.trim()
          ? raw.serverBin.trim()
          : defaults.serverBin,
      outputCsv:
        typeof raw.outputCsv === "string" && raw.outputCsv.trim()
          ? raw.outputCsv.trim()
          : defaults.outputCsv,
      cachePath:
        typeof raw.cachePath === "string" && raw.cachePath.trim()
          ? raw.cachePath.trim()
          : defaults.cachePath,
      useCache:
        typeof raw.useCache === "boolean" ? raw.useCache : defaults.useCache,
      categories: categories.length > 0 ? categories : defaults.categories,
      categoryHints,
      columns,
      promptProfile,
      personalRules,
      customPromptNote,
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(
  settings: UserSettings,
  settingsPath = DEFAULT_SETTINGS_PATH,
): void {
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify(settings, null, 2)}\n`,
    "utf8",
  );
}
