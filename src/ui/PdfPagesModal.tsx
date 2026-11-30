import path from "node:path";
import { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { getPdfPageCount } from "../pdf.js";
import { renderTerminalPreview } from "../preview.js";
import { THEME } from "./theme.js";

interface PdfPagesModalProps {
  filePath: string;
  initialPages?: number[];
  onViewPdf: () => void;
  onCancel: () => void;
  onConfirm: (selectedPages: number[]) => void;
}

export function PdfPagesModal({
  filePath,
  initialPages,
  onViewPdf,
  onCancel,
  onConfirm,
}: PdfPagesModalProps) {
  const filename = path.basename(filePath);
  const [totalPages, setTotalPages] = useState<number>(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [cursor, setCursor] = useState<number>(1);
  const [previewLines, setPreviewLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const count = getPdfPageCount(filePath);
      setTotalPages(count);
      const init =
        initialPages && initialPages.length > 0
          ? initialPages.filter((p) => p >= 1 && p <= count)
          : Array.from({ length: count }, (_, i) => i + 1);
      setSelected(new Set(init));
      setCursor(init[0] ?? 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [filePath, initialPages]);

  useEffect(() => {
    if (totalPages === 0) return;
    let cancelled = false;
    setPreviewLines(null);

    void renderTerminalPreview(filePath, 40, 18, cursor)
      .then((lines) => {
        if (!cancelled) setPreviewLines(lines);
      })
      .catch(() => {
        if (!cancelled) setPreviewLines([]);
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, cursor, totalPages]);

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (key.ctrl && input === "o") {
      onViewPdf();
      return;
    }

    if (totalPages === 0) return;

    if (key.downArrow || input === "j") {
      setCursor((c) => (c >= totalPages ? 1 : c + 1));
    } else if (key.upArrow || input === "k") {
      setCursor((c) => (c <= 1 ? totalPages : c - 1));
    } else if (input === " ") {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(cursor)) next.delete(cursor);
        else next.add(cursor);
        return next;
      });
      setError(null);
    } else if (input === "a") {
      setSelected(new Set(Array.from({ length: totalPages }, (_, i) => i + 1)));
      setError(null);
    } else if (input === "n") {
      setSelected(new Set());
      setError(null);
    } else if (key.return) {
      const sorted = Array.from(selected).sort((a, b) => a - b);
      if (sorted.length === 0) {
        setError("Select at least one page (Space to toggle).");
        return;
      }
      onConfirm(sorted);
    }
  });

  const pages = Array.from({ length: totalPages }, (_, i) => i + 1);

  return (
    <Box flexDirection="row" gap={1}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={THEME.cyan}
        paddingX={2}
        paddingY={1}
        flexGrow={1}
      >
        <Text bold color={THEME.cyan}>
          ◈ Select PDF Pages — {filename}
        </Text>
        <Text color={THEME.muted}>
          {selected.size}/{totalPages} page(s) selected for OCR
        </Text>
        <Box height={1} />

        {pages.map((p) => {
          const active = p === cursor;
          const isChecked = selected.has(p);
          return (
            <Text
              key={p}
              color={active ? THEME.cyan : isChecked ? THEME.text : THEME.muted}
              bold={active}
            >
              {active ? "▸ " : "  "}
              <Text color={isChecked ? THEME.emerald : THEME.muted}>
                {isChecked ? "[x]" : "[ ]"}
              </Text>{" "}
              Page {p}
            </Text>
          );
        })}

        <Box height={1} />
        {error ? (
          <Text color={THEME.coral}>{error}</Text>
        ) : (
          <Text color={THEME.muted}>
            ↑/↓ Preview Page • Space Toggle • a/n All/None • Ctrl+O Open PDF • Enter Confirm • Esc Cancel
          </Text>
        )}
      </Box>

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={THEME.border}
        paddingX={1}
      >
        <Text bold color={THEME.muted}>
          ◈ Page {cursor}/{totalPages || "?"} Preview
        </Text>
        {!previewLines ? (
          <Text color={THEME.muted}>Rendering page {cursor}...</Text>
        ) : previewLines.length === 0 ? (
          <Text color={THEME.muted}>Preview unavailable</Text>
        ) : (
          <Box flexDirection="column">
            {previewLines.map((line, i) => (
              <Text key={i}>{line}</Text>
            ))}
          </Box>
        )}
      </Box>
    </Box>
  );
}
