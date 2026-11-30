import path from "node:path";
import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { UserSettings } from "../settings.js";
import { THEME } from "./theme.js";

export type HomeAction =
  | "pick_images"
  | "pick_folder"
  | "browse_current"
  | "manual_entry"
  | "settings"
  | "toggle_log"
  | "quit";

interface HomeScreenProps {
  dir: string;
  settings: UserSettings;
  llmStatus: "idle" | "starting" | "ready" | "error";
  disabled: boolean;
  onAction: (action: HomeAction) => void;
}

const BANNER = [
  "   .g8\"\"8q.                                         mm                    ",
  " .dP'    `YM.                                       MM                    ",
  " dM'      `MM `7MM  `7MM   ,6\"Yb.  .gP\"Ya  ,pP\"Ybd mmMMmm  ,pW\"Wq.`7Mb,od8",
  " MM        MM   MM    MM  8)   MM ,M'   Yb 8I   `\"   MM   6W'   `Wb MM' \"'",
  " MM.      ,MP   MM    MM   ,pm9MM 8M\"\"\"\"\"\" `YMMMa.   MM   8M     M8 MM    ",
  " `Mb.    ,dP'   MM    MM  8M   MM YM.    , L.   I8   MM   YA.   ,A9 MM    ",
  "   `\"bmmd\"'     `Mbod\"YML.`Moo9^Yo.`Mbmmd' M9mmmP'   `Mbmo `Ybmd9'.JMML.  ",
  "       MMb                                                                ",
  "        `bood'                                                            ",
];

const MENU_ITEMS: ReadonlyArray<{
  action: HomeAction;
  key: string;
  label: string;
  desc: string;
}> = [
  {
    action: "pick_images",
    key: "o",
    label: "Pick Images (Windows Explorer)",
    desc: "Select one or more receipt/table photos",
  },
  {
    action: "pick_folder",
    key: "f",
    label: "Pick Folder (Windows Explorer)",
    desc: "Scan an entire folder of photos",
  },
  {
    action: "browse_current",
    key: "b",
    label: "Scan Current Folder",
    desc: "Browse images in the active directory",
  },
  {
    action: "manual_entry",
    key: "i",
    label: "Manual Entry (Zero-LLM)",
    desc: "Add a row straight to CSV without starting llama-server",
  },
  {
    action: "settings",
    key: "s",
    label: "Settings & Models",
    desc: "Pick HF or local GGUF model, port, server binary, CSV path",
  },
  {
    action: "quit",
    key: "q",
    label: "Quit",
    desc: "Stop background server and exit",
  },
];

export function HomeScreen({
  dir,
  settings,
  llmStatus,
  disabled,
  onAction,
}: HomeScreenProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);

  useInput(
    (input, key) => {
      if (key.downArrow || input === "j") {
        setSelectedIdx((i) => (i + 1) % MENU_ITEMS.length);
      } else if (key.upArrow || input === "k") {
        setSelectedIdx((i) => (i - 1 + MENU_ITEMS.length) % MENU_ITEMS.length);
      } else if (key.return) {
        onAction(MENU_ITEMS[selectedIdx].action);
      } else if (input === "o") {
        onAction("pick_images");
      } else if (input === "f") {
        onAction("pick_folder");
      } else if (input === "b") {
        onAction("browse_current");
      } else if (input === "i") {
        onAction("manual_entry");
      } else if (input === "s") {
        onAction("settings");
      } else if (input === "l") {
        onAction("toggle_log");
      } else if (input === "q" || key.escape) {
        onAction("quit");
      }
    },
    { isActive: !disabled },
  );

  const modelDisplay = settings.model.toLowerCase().endsWith(".gguf")
    ? path.basename(settings.model)
    : settings.model;
  const refineDisplay = settings.refineModel.toLowerCase().endsWith(".gguf")
    ? path.basename(settings.refineModel)
    : settings.refineModel;

  const llmBadgeColor =
    llmStatus === "ready"
      ? THEME.emerald
      : llmStatus === "error"
        ? THEME.coral
        : llmStatus === "starting"
          ? THEME.amber
          : THEME.muted;

  const llmBadgeText =
    llmStatus === "ready"
      ? "[Ready]"
      : llmStatus === "starting"
        ? "[Starting]"
        : llmStatus === "error"
          ? "[Error]"
          : "[Idle]";

  return (
    <Box flexDirection="column" gap={1}>
      {/* Monathena-style sleek banner + metadata */}
      <Box flexDirection="column" paddingX={1}>
        {BANNER.map((line, i) => (
          <Text key={i} color={THEME.cyan}>
            {line}
          </Text>
        ))}

        <Box marginTop={1} flexDirection="column">
          <Text color={THEME.border}>
            ──────────────────────────────────────────────────────────────────────────
          </Text>
          <Text>
            <Text color={THEME.cyan}>◈ Output </Text>
            <Text color={THEME.text} bold>
              {settings.outputCsv}
            </Text>
            <Text color={THEME.muted}>  •  Folder: </Text>
            <Text color={THEME.text}>{dir}</Text>
            <Text color={THEME.muted}>  •  Cache: </Text>
            <Text color={settings.useCache ? THEME.emerald : THEME.amber}>
              {settings.useCache ? "[ON]" : "[OFF]"}
            </Text>
          </Text>
          <Text>
            <Text color={THEME.cyan}>◈ Pass 1 </Text>
            <Text color={THEME.amber}>{modelDisplay}</Text>
            <Text color={THEME.muted}> (Vision/OCR)</Text>
            <Text> </Text>
            <Text color={llmBadgeColor}>{llmBadgeText}</Text>
          </Text>
          <Text>
            <Text color={THEME.cyan}>◈ Pass 2 </Text>
            <Text color={settings.enableRefine ? THEME.emerald : THEME.muted}>
              {refineDisplay}
            </Text>
            <Text> </Text>
            <Text color={settings.enableRefine ? THEME.emerald : THEME.amber}>
              {settings.enableRefine ? "[Auto ON]" : "[Manual/OFF]"}
            </Text>
          </Text>
          <Text>
            <Text color={THEME.cyan}>◈ Server </Text>
            <Text color={THEME.muted}>
              {settings.serverBin} (port {settings.port})
            </Text>
          </Text>
          <Text color={THEME.border}>
            ──────────────────────────────────────────────────────────────────────────
          </Text>
        </Box>
      </Box>

      {/* Navigation menu */}
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={THEME.border}
        paddingX={2}
        paddingY={1}
      >
        {MENU_ITEMS.map((item, idx) => {
          const active = idx === selectedIdx;
          return (
            <Box key={item.action} justifyContent="space-between">
              <Text color={active ? THEME.cyan : THEME.text} bold={active}>
                {active ? "▸ " : "  "}
                <Text color={active ? THEME.amber : THEME.muted}>[{item.key}]</Text>{" "}
                {item.label}
              </Text>
              <Text color={THEME.muted}>  {item.desc}</Text>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
