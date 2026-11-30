import { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { renderTerminalPreview } from "../preview.js";
import {
  type BudgetRow,
  CATEGORIES,
  cleanText,
  isValidIsoDate,
  normalizeAmount,
  todayIso,
} from "../schema.js";

export interface InsertPrefill {
  date?: string;
  merchant?: string;
  category?: string;
  amount?: string;
}

interface InsertModalProps {
  outputCsv: string;
  prefill?: InsertPrefill;
  mode?: "manual" | "edit";
  sourceFile?: string;
  photoPath?: string;
  onViewPhoto?: () => void;
  onCancel: () => void;
  onSubmit: (row: BudgetRow) => void;
}

const FIELDS = [
  { key: "date", label: "Date (YYYY-MM-DD)", placeholder: "YYYY-MM-DD" },
  { key: "merchant", label: "Merchant", placeholder: "e.g. Trader Joe's" },
  { key: "category", label: "Category (←/→)", placeholder: "e.g. Food" },
  { key: "amount", label: "Amount", placeholder: "e.g. 24.50" },
] as const;

export function InsertModal({
  outputCsv,
  prefill,
  mode = "manual",
  sourceFile = "manual",
  photoPath,
  onViewPhoto,
  onCancel,
  onSubmit,
}: InsertModalProps) {
  const [values, setValues] = useState<[string, string, string, string]>([
    prefill?.date !== undefined ? prefill.date : todayIso(),
    prefill?.merchant ?? "",
    prefill?.category ?? "",
    prefill?.amount ?? "",
  ]);
  const [previewLines, setPreviewLines] = useState<string[] | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    if (mode !== "edit" || !photoPath) {
      setPreviewLines(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLines(null);
    setPreviewError(null);

    void renderTerminalPreview(photoPath, 38, 16)
      .then((lines) => {
        if (!cancelled) {
          setPreviewLines(lines);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mode, photoPath]);

  const initialFocus =
    mode === "edit"
      ? 0
      : !prefill?.merchant
        ? 1
        : !prefill?.category
          ? 2
          : !prefill?.amount
            ? 3
            : 0;

  const [activeIdx, setActiveIdx] = useState<number>(initialFocus);
  const [error, setError] = useState<string | null>(null);

  const cycleCategory = (delta: number) => {
    const current = values[2].trim().toLowerCase();
    const idx = CATEGORIES.findIndex((c) => c.toLowerCase() === current);
    const nextIdx =
      idx === -1
        ? 0
        : (idx + delta + CATEGORIES.length) % CATEGORIES.length;
    setValues((prev) => {
      const next = [...prev] as [string, string, string, string];
      next[2] = CATEGORIES[nextIdx];
      return next;
    });
    setError(null);
  };

  const validateAndSubmit = () => {
    const date = values[0].trim();
    if (mode === "manual" && !isValidIsoDate(date)) {
      setError("Date must be in YYYY-MM-DD format.");
      return;
    }
    if (mode === "edit" && date !== "" && !isValidIsoDate(date)) {
      setError('Date must be YYYY-MM-DD (or leave blank "").');
      return;
    }

    const merchant = cleanText(values[1]);
    if (!merchant) {
      setError("Merchant is required.");
      return;
    }

    const category = cleanText(values[2]);
    if (!category) {
      setError("Category is required.");
      return;
    }

    const trimmedAmount = values[3].trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmedAmount)) {
      setError(
        "Amount must be a plain decimal number (e.g. 12.50), with no currency symbols.",
      );
      return;
    }
    const amount = Number(trimmedAmount);
    if (!Number.isFinite(amount)) {
      setError("Amount must be a finite number.");
      return;
    }

    onSubmit({
      date,
      merchant,
      category,
      amount: normalizeAmount(amount),
      source_file: sourceFile,
    });
  };

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (key.tab || key.downArrow) {
      setActiveIdx((prev) => (key.shift ? (prev + 3) % 4 : (prev + 1) % 4));
      setError(null);
      return;
    }

    if (key.upArrow) {
      setActiveIdx((prev) => (prev + 3) % 4);
      setError(null);
      return;
    }

    if (activeIdx === 2 && (key.leftArrow || key.rightArrow)) {
      cycleCategory(key.rightArrow ? 1 : -1);
      return;
    }

    if (key.ctrl && input === "o" && onViewPhoto) {
      onViewPhoto();
      return;
    }

    if ((key.ctrl && input === "s") || key.return) {
      if (mode === "manual" && activeIdx < 3 && values[3].trim() === "" && !key.ctrl) {
        setActiveIdx((prev) => prev + 1);
        setError(null);
        return;
      }
      validateAndSubmit();
      return;
    }

    if (key.backspace || key.delete) {
      setValues((prev) => {
        const next = [...prev] as [string, string, string, string];
        next[activeIdx] = next[activeIdx].slice(0, -1);
        return next;
      });
      setError(null);
      return;
    }

    if (key.ctrl && input === "u") {
      setValues((prev) => {
        const next = [...prev] as [string, string, string, string];
        next[activeIdx] = "";
        return next;
      });
      setError(null);
      return;
    }

    if (input && !key.ctrl && !key.meta) {
      setValues((prev) => {
        const next = [...prev] as [string, string, string, string];
        next[activeIdx] += input;
        return next;
      });
      setError(null);
    }
  });

  const heading =
    mode === "edit"
      ? `Edit Extracted Row (source: ${sourceFile})`
      : `Manual Entry (writes directly to ${outputCsv}, no LLM)`;

  const showPreview = mode === "edit" && Boolean(photoPath);

  return (
    <Box flexDirection="row" gap={1}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="blue"
        paddingX={2}
        paddingY={1}
        flexGrow={1}
      >
        <Text bold color="blue">
          {heading}
        </Text>
        <Box height={1} />

        {FIELDS.map((field, idx) => {
          const isActive = idx === activeIdx;
          const val = values[idx];
          return (
            <Box key={field.key} flexDirection="row" marginBottom={0}>
              <Box width={22}>
                <Text color={isActive ? "blue" : "gray"} bold={isActive}>
                  {isActive ? "▸ " : "  "}
                  {field.label}:
                </Text>
              </Box>
              <Box>
                {val ? (
                  <Text color="white">{val}</Text>
                ) : (
                  <Text color="gray">{field.placeholder}</Text>
                )}
                {isActive && <Text color="blue">█</Text>}
              </Box>
            </Box>
          );
        })}

        <Box height={1} />
        {error ? (
          <Text color="red">{error}</Text>
        ) : (
          <Text color="gray">
            Tab/↑↓ Switch • ←/→ Category • {onViewPhoto ? "Ctrl+O Full Photo • " : ""}Ctrl+U Clear • Enter{" "}
            {mode === "edit" ? "Update Row" : "Save to CSV"} • Esc Cancel
          </Text>
        )}
      </Box>

      {showPreview && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
        >
          <Text bold color="gray">
            Receipt Preview ({sourceFile})
          </Text>
          {previewError ? (
            <Text color="red">{previewError}</Text>
          ) : !previewLines ? (
            <Text color="gray">Loading preview...</Text>
          ) : (
            <Box flexDirection="column">
              {previewLines.map((line, i) => (
                <Text key={i}>{line}</Text>
              ))}
            </Box>
          )}
          <Text color="gray">Ctrl+O to zoom in Windows Photos</Text>
        </Box>
      )}
    </Box>
  );
}
