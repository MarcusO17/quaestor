import fs from "node:fs";
import path from "node:path";
import { useState } from "react";
import { Box, Text, useInput } from "ink";
import { isSupportedImage } from "../worker.js";

interface PathModalProps {
  initialPath: string;
  onCancel: () => void;
  onSelectDir: (dir: string) => void;
  onSelectFile: (dir: string, file: string) => void;
}

export function PathModal({
  initialPath,
  onCancel,
  onSelectDir,
  onSelectFile,
}: PathModalProps) {
  const [value, setValue] = useState(initialPath);
  const [error, setError] = useState<string | null>(null);

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (key.ctrl && input === "u") {
      setValue("");
      setError(null);
      return;
    }

    if (key.backspace || key.delete) {
      setValue((prev) => prev.slice(0, -1));
      setError(null);
      return;
    }

    if (key.return) {
      const cleaned = value.trim().replace(/^["']|["']$/g, "");
      if (!cleaned) {
        setError("Enter a folder or image path.");
        return;
      }

      try {
        if (fs.existsSync(cleaned) && fs.statSync(cleaned).isDirectory()) {
          onSelectDir(cleaned);
          return;
        }
        if (isSupportedImage(cleaned)) {
          const parent = path.dirname(cleaned) || ".";
          onSelectFile(parent, cleaned);
          return;
        }
      } catch {
        // Fall through to error message
      }

      setError(
        "Path must be an existing folder or supported file (.jpg, .png, .webp, .gif, .bmp, .pdf).",
      );
      return;
    }

    if (input && !key.ctrl && !key.meta) {
      setValue((prev) => prev + input);
      setError(null);
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="blue"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="blue">
        Target Folder or Image
      </Text>
      <Box marginTop={1} borderStyle="single" borderColor="gray" paddingX={1}>
        <Text color="white">{value}</Text>
        <Text color="blue">█</Text>
      </Box>
      <Box marginTop={1}>
        {error ? (
          <Text color="red">{error}</Text>
        ) : (
          <Text color="gray">
            Paste or type a folder/image path • Enter: Load • Ctrl+U: Clear • Esc: Cancel
          </Text>
        )}
      </Box>
    </Box>
  );
}
