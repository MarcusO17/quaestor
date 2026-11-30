import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { UserSettings } from "../settings.js";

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
  disabled: boolean;
  onAction: (action: HomeAction) => void;
}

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
    label: "Settings",
    desc: "Change OCR model, port, llama-server path, CSV output",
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

  return (
    <Box flexDirection="column" gap={1}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="blue"
        paddingX={2}
        paddingY={1}
      >
        <Text bold color="blue">
          Welcome to photo2xl
        </Text>
        <Text color="gray">
          Receipt & table photo OCR to CSV for Excel Power Query
        </Text>

        <Box flexDirection="column" marginTop={1}>
          {MENU_ITEMS.map((item, idx) => {
            const active = idx === selectedIdx;
            return (
              <Box key={item.action} justifyContent="space-between">
                <Text color={active ? "blue" : "white"} bold={active}>
                  {active ? "▸ " : "  "}[{item.key}] {item.label}
                </Text>
                <Text color="gray">  {item.desc}</Text>
              </Box>
            );
          })}
        </Box>
      </Box>

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={2}
      >
        <Text bold color="gray">
          Active Configuration
        </Text>
        <Text>
          <Text color="gray">Model:   </Text>
          <Text color="green">{settings.model}</Text>
        </Text>
        <Text>
          <Text color="gray">Server:  </Text>
          <Text color="white">
            {settings.serverBin} (port {settings.port})
          </Text>
        </Text>
        <Text>
          <Text color="gray">Output:  </Text>
          <Text color="white">{settings.outputCsv}</Text>
          <Text color="gray">  •  Folder: </Text>
          <Text color="white">{dir}</Text>
          <Text color="gray">  •  Cache: </Text>
          <Text color={settings.useCache ? "blue" : "yellow"}>
            {settings.useCache ? "ON" : "OFF"}
          </Text>
        </Text>
      </Box>
    </Box>
  );
}
