import { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { renderTerminalPreview } from "../preview.js";
import {
  activeColumns,
  type BudgetRow,
  type ColumnSpec,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
  todayIso,
  TRANSACTION_TYPES,
  validateRowInputs,
} from "../schema.js";
import { THEME } from "./theme.js";

export type InsertPrefill = Record<string, string | undefined>;

interface InsertModalProps {
  outputCsv: string;
  columns?: ColumnSpec[];
  categories?: string[];
  prefill?: InsertPrefill;
  mode?: "manual" | "edit";
  sourceFile?: string;
  rawOcr?: string;
  photoPath?: string;
  onViewPhoto?: () => void;
  onCancel: () => void;
  onSubmit: (row: BudgetRow) => void;
}

function placeholderFor(col: ColumnSpec): string {
  switch (col.type) {
    case "date":
      return "YYYY-MM-DD";
    case "number":
      return "e.g. 24.50";
    case "category":
      return "←/→ to cycle";
    default:
      if (col.key === "type") return "Expenses / Income / Savings (←/→)";
      if (col.key === "details") return "e.g. Shell Petrol - Fuel";
      return `enter ${col.label.toLowerCase()}`;
  }
}

export function InsertModal({
  outputCsv,
  columns = DEFAULT_COLUMNS,
  categories = DEFAULT_CATEGORIES,
  prefill,
  mode = "manual",
  sourceFile = "manual",
  rawOcr,
  photoPath,
  onViewPhoto,
  onCancel,
  onSubmit,
}: InsertModalProps) {
  const fields = useMemo(() => activeColumns(columns), [columns]);
  const safeCategories = categories.length > 0 ? categories : DEFAULT_CATEGORIES;

  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const col of fields) {
      if (prefill?.[col.key] !== undefined) {
        init[col.key] = prefill[col.key] ?? "";
      } else if (col.type === "date" && mode === "manual") {
        init[col.key] = todayIso();
      } else if (col.key === "type" && mode === "manual") {
        init[col.key] = "Expenses";
      } else {
        init[col.key] = "";
      }
    }
    return init;
  });

  const [activeIdx, setActiveIdx] = useState<number>(() => {
    if (mode === "edit") return 0;
    const firstEmpty = fields.findIndex((f) => !(values[f.key] ?? "").trim());
    return firstEmpty >= 0 ? firstEmpty : 0;
  });
  const [error, setError] = useState<string | null>(null);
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
        if (!cancelled) setPreviewLines(lines);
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

  const currentField = fields[activeIdx] ?? fields[0];

  const cycleCategory = (colKey: string, delta: number) => {
    const current = (values[colKey] ?? "").trim().toLowerCase();
    const idx = safeCategories.findIndex((c) => c.toLowerCase() === current);
    const nextIdx =
      idx === -1
        ? 0
        : (idx + delta + safeCategories.length) % safeCategories.length;
    setValues((prev) => ({ ...prev, [colKey]: safeCategories[nextIdx] }));
    setError(null);
  };

  const validateAndSubmit = () => {
    try {
      const row = validateRowInputs(values, fields, sourceFile, {
        allowEmptyDate: mode === "edit",
      });
      if (rawOcr) {
        row._raw_ocr = rawOcr;
      }
      onSubmit(row);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (key.tab || key.downArrow) {
      setActiveIdx((prev) =>
        key.shift
          ? (prev - 1 + fields.length) % fields.length
          : (prev + 1) % fields.length,
      );
      setError(null);
      return;
    }

    if (key.upArrow) {
      setActiveIdx((prev) => (prev - 1 + fields.length) % fields.length);
      setError(null);
      return;
    }

    if (
      currentField?.type === "category" &&
      (key.leftArrow || key.rightArrow)
    ) {
      cycleCategory(currentField.key, key.rightArrow ? 1 : -1);
      return;
    }

    if (
      currentField?.key === "type" &&
      (key.leftArrow || key.rightArrow)
    ) {
      const current = (values.type ?? "").trim().toLowerCase();
      const idx = TRANSACTION_TYPES.findIndex((t) => t.toLowerCase() === current);
      const nextIdx =
        idx === -1
          ? 0
          : (idx + (key.rightArrow ? 1 : -1) + TRANSACTION_TYPES.length) %
            TRANSACTION_TYPES.length;
      setValues((prev) => ({ ...prev, type: TRANSACTION_TYPES[nextIdx] }));
      setError(null);
      return;
    }

    if (key.ctrl && input === "o" && onViewPhoto) {
      onViewPhoto();
      return;
    }

    if ((key.ctrl && input === "s") || key.return) {
      const lastKey = fields[fields.length - 1]?.key;
      if (
        mode === "manual" &&
        activeIdx < fields.length - 1 &&
        lastKey &&
        !(values[lastKey] ?? "").trim() &&
        !key.ctrl
      ) {
        setActiveIdx((prev) => prev + 1);
        setError(null);
        return;
      }
      validateAndSubmit();
      return;
    }

    if (!currentField) return;

    if (key.backspace || key.delete) {
      setValues((prev) => ({
        ...prev,
        [currentField.key]: (prev[currentField.key] ?? "").slice(0, -1),
      }));
      setError(null);
      return;
    }

    if (key.ctrl && input === "u") {
      setValues((prev) => ({ ...prev, [currentField.key]: "" }));
      setError(null);
      return;
    }

    if (input && !key.ctrl && !key.meta) {
      setValues((prev) => ({
        ...prev,
        [currentField.key]: (prev[currentField.key] ?? "") + input,
      }));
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
        borderColor={THEME.cyan}
        paddingX={2}
        paddingY={1}
        flexGrow={1}
      >
        <Text bold color={THEME.cyan}>
          ◈ {heading}
        </Text>
        {rawOcr && (
          <Text color={THEME.muted}>
            OCR ref: <Text color={THEME.amber}>{rawOcr}</Text>
          </Text>
        )}
        <Box height={1} />

        {fields.map((field, idx) => {
          const isActive = idx === activeIdx;
          const val = values[field.key] ?? "";
          const suffix =
            field.type === "category" || field.key === "type" ? " (←/→)" : "";
          return (
            <Box key={field.key} flexDirection="row">
              <Box width={22}>
                <Text color={isActive ? THEME.cyan : THEME.muted} bold={isActive}>
                  {isActive ? "▸ " : "  "}
                  {field.label}
                  {suffix}:
                </Text>
              </Box>
              <Box>
                {val ? (
                  <Text color={THEME.text}>{val}</Text>
                ) : (
                  <Text color={THEME.muted}>{placeholderFor(field)}</Text>
                )}
                {isActive && <Text color={THEME.cyan}>█</Text>}
              </Box>
            </Box>
          );
        })}

        <Box height={1} />
        {error ? (
          <Text color={THEME.coral}>{error}</Text>
        ) : (
          <Text color={THEME.muted}>
            Tab/↑↓ Switch • ←/→ Category • {onViewPhoto ? "Ctrl+O Full Photo • " : ""}Ctrl+U Clear • Enter{" "}
            {mode === "edit" ? "Update Row" : "Save to CSV"} • Esc Cancel
          </Text>
        )}
      </Box>

      {showPreview && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={THEME.border}
          paddingX={1}
        >
          <Text bold color={THEME.muted}>
            ◈ Receipt Preview ({sourceFile})
          </Text>
          {previewError ? (
            <Text color={THEME.coral}>{previewError}</Text>
          ) : !previewLines ? (
            <Text color={THEME.muted}>Loading preview...</Text>
          ) : (
            <Box flexDirection="column">
              {previewLines.map((line, i) => (
                <Text key={i}>{line}</Text>
              ))}
            </Box>
          )}
          <Text color={THEME.muted}>Ctrl+O to zoom in Windows Photos</Text>
        </Box>
      )}
    </Box>
  );
}
