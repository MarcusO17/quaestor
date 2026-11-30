import fs from "node:fs";
import { DEFAULT_CACHE_PATH, DEFAULT_CSV_PATH } from "./exporter.js";
import { DEFAULT_MODEL, DEFAULT_PORT, resolveDefaultBinary } from "./server.js";

export const DEFAULT_SETTINGS_PATH = ".photo2xl_settings.json";

export const MODEL_PRESETS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "Qwen/Qwen3-VL-2B-Instruct-GGUF:Q8_0", label: "Qwen3-VL 2B Instruct (Q8_0)" },
  { id: "Qwen/Qwen3-VL-2B-Instruct-GGUF:Q4_K_M", label: "Qwen3-VL 2B Instruct (Q4_K_M)" },
  { id: "PaddlePaddle/PaddleOCR-VL-1.6-GGUF", label: "PaddleOCR-VL 1.6 (0.9B)" },
  { id: "ggml-org/GLM-OCR-GGUF:Q8_0", label: "GLM-OCR (Q8_0)" },
  { id: "Abiray/OvisOCR2-GGUF:Q8_0", label: "OvisOCR2 (0.8B Q8_0)" },
];

export interface UserSettings {
  model: string;
  port: number;
  serverBin: string;
  outputCsv: string;
  cachePath: string;
  useCache: boolean;
}

export function defaultSettings(): UserSettings {
  return {
    model: DEFAULT_MODEL,
    port: DEFAULT_PORT,
    serverBin: resolveDefaultBinary(),
    outputCsv: DEFAULT_CSV_PATH,
    cachePath: DEFAULT_CACHE_PATH,
    useCache: true,
  };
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
    return {
      model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : defaults.model,
      port:
        typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535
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
      useCache: typeof raw.useCache === "boolean" ? raw.useCache : defaults.useCache,
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(
  settings: UserSettings,
  settingsPath = DEFAULT_SETTINGS_PATH,
): void {
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}
