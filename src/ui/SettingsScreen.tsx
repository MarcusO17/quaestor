import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { MODEL_PRESETS, type UserSettings } from "../settings.js";

interface SettingsScreenProps {
  settings: UserSettings;
  onCancel: () => void;
  onSave: (next: UserSettings) => void;
}

const FIELDS = [
  { key: "model", label: "Model (-hf repo)" },
  { key: "port", label: "Server Port" },
  { key: "serverBin", label: "llama-server Binary" },
  { key: "outputCsv", label: "Output CSV" },
  { key: "useCache", label: "Checkpoint Cache" },
] as const;

export function SettingsScreen({
  settings,
  onCancel,
  onSave,
}: SettingsScreenProps) {
  const [model, setModel] = useState(settings.model);
  const [port, setPort] = useState(String(settings.port));
  const [serverBin, setServerBin] = useState(settings.serverBin);
  const [outputCsv, setOutputCsv] = useState(settings.outputCsv);
  const [useCache, setUseCache] = useState(settings.useCache);
  const [activeIdx, setActiveIdx] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const cyclePreset = (delta: number) => {
    const currentIdx = MODEL_PRESETS.findIndex((p) => p.id === model);
    const nextIdx =
      currentIdx === -1
        ? 0
        : (currentIdx + delta + MODEL_PRESETS.length) % MODEL_PRESETS.length;
    setModel(MODEL_PRESETS[nextIdx].id);
    setError(null);
  };

  const trySave = () => {
    const trimmedModel = model.trim();
    if (!trimmedModel) {
      setError("Model cannot be empty.");
      return;
    }
    const parsedPort = Number(port.trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("Port must be an integer between 1 and 65535.");
      return;
    }
    const trimmedBin = serverBin.trim();
    if (!trimmedBin) {
      setError("llama-server binary path cannot be empty.");
      return;
    }
    const trimmedCsv = outputCsv.trim();
    if (!trimmedCsv) {
      setError("Output CSV path cannot be empty.");
      return;
    }

    onSave({
      ...settings,
      model: trimmedModel,
      port: parsedPort,
      serverBin: trimmedBin,
      outputCsv: trimmedCsv,
      useCache,
    });
  };

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (key.tab || key.downArrow) {
      setActiveIdx((prev) =>
        key.shift
          ? (prev - 1 + FIELDS.length) % FIELDS.length
          : (prev + 1) % FIELDS.length,
      );
      setError(null);
      return;
    }

    if (key.upArrow) {
      setActiveIdx((prev) => (prev - 1 + FIELDS.length) % FIELDS.length);
      setError(null);
      return;
    }

    if ((key.ctrl && input === "s") || key.return) {
      trySave();
      return;
    }

    // Field 0: Model (left/right cycles presets, typing edits custom HF repo)
    if (activeIdx === 0) {
      if (key.leftArrow) {
        cyclePreset(-1);
        return;
      }
      if (key.rightArrow) {
        cyclePreset(1);
        return;
      }
    }

    // Field 4: Cache toggle
    if (activeIdx === 4) {
      if (input === " " || key.leftArrow || key.rightArrow) {
        setUseCache((v) => !v);
        setError(null);
      }
      return;
    }

    const setters = [setModel, setPort, setServerBin, setOutputCsv];
    const setCurrent = setters[activeIdx];
    if (!setCurrent) return;

    if (key.ctrl && input === "u") {
      setCurrent("");
      setError(null);
      return;
    }

    if (key.backspace || key.delete) {
      setCurrent((prev) => prev.slice(0, -1));
      setError(null);
      return;
    }

    if (input && !key.ctrl && !key.meta) {
      setCurrent((prev) => prev + input);
      setError(null);
    }
  });

  const matchedPreset = MODEL_PRESETS.find((p) => p.id === model);
  const values = [
    model,
    port,
    serverBin,
    outputCsv,
    useCache ? "ON (skip already-processed images)" : "OFF (always re-run OCR)",
  ];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="blue"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="blue">
        Settings
      </Text>
      <Text color="gray">
        Saved to .photo2xl_settings.json (restarts llama-server if model/port changes)
      </Text>
      <Box height={1} />

      {FIELDS.map((field, idx) => {
        const active = idx === activeIdx;
        return (
          <Box key={field.key} flexDirection="row">
            <Box width={23}>
              <Text color={active ? "blue" : "gray"} bold={active}>
                {active ? "▸ " : "  "}
                {field.label}:
              </Text>
            </Box>
            <Box>
              <Text color={idx === 4 ? (useCache ? "green" : "yellow") : "white"}>
                {values[idx]}
              </Text>
              {active && idx < 4 && <Text color="blue">█</Text>}
              {idx === 0 && matchedPreset && (
                <Text color="gray">  ({matchedPreset.label})</Text>
              )}
            </Box>
          </Box>
        );
      })}

      <Box marginTop={1} flexDirection="column">
        <Text color="gray">
          Model presets (←/→ on Model field):{" "}
          {MODEL_PRESETS.map((p) => p.label).join("  •  ")}
        </Text>
        {error ? (
          <Text color="red">{error}</Text>
        ) : (
          <Text color="gray">
            ↑/↓/Tab Move • ←/→ Cycle Model/Cache • Ctrl+U Clear • Enter Save • Esc Back
          </Text>
        )}
      </Box>
    </Box>
  );
}
