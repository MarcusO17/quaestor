import { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { pickFolderDialog } from "../dialog.js";
import {
  buildExtractionPrompt,
  type ColumnSpec,
  type ColumnType,
  DEFAULT_CATEGORIES,
  DEFAULT_COLUMNS,
  PROMPT_PROFILES,
  type PromptProfileId,
} from "../schema.js";
import {
  listRefineModelChoices,
  listVisionModelChoices,
  type ModelChoice,
  type UserSettings,
} from "../settings.js";
import { THEME } from "./theme.js";

interface SettingsScreenProps {
  settings: UserSettings;
  onCancel: () => void;
  onSave: (next: UserSettings) => void;
}

type SettingsTab = "general" | "categories" | "columns" | "prompts";
const TABS: ReadonlyArray<{ id: SettingsTab; num: string; label: string }> = [
  { id: "general", num: "1", label: "General & Models" },
  { id: "categories", num: "2", label: "Categories" },
  { id: "columns", num: "3", label: "Columns" },
  { id: "prompts", num: "4", label: "Prompts" },
];

const GENERAL_FIELDS = [
  { key: "model", label: "Pass 1 Vision (←/→)" },
  { key: "enableRefine", label: "Auto Refine/Enrich" },
  { key: "refineModel", label: "Pass 2 Model (←/→)" },
  { key: "defaultDir", label: "Default Folder (Ctrl+O)" },
  { key: "port", label: "Server Port" },
  { key: "serverBin", label: "llama-server Binary" },
  { key: "outputCsv", label: "Output CSV" },
  { key: "useCache", label: "Checkpoint Cache" },
] as const;

const COLUMN_TYPES: ReadonlyArray<ColumnType> = [
  "string",
  "number",
  "date",
  "category",
];

export function SettingsScreen({
  settings,
  onCancel,
  onSave,
}: SettingsScreenProps) {
  const visionChoices: ModelChoice[] = useMemo(
    () => listVisionModelChoices(),
    [],
  );
  const refineChoices: ModelChoice[] = useMemo(
    () => listRefineModelChoices(),
    [],
  );

  const [tab, setTab] = useState<SettingsTab>("general");

  // General state
  const [model, setModel] = useState(settings.model);
  const [enableRefine, setEnableRefine] = useState(settings.enableRefine);
  const [refineModel, setRefineModel] = useState(settings.refineModel);
  const [defaultDir, setDefaultDir] = useState(settings.defaultDir);
  const [port, setPort] = useState(String(settings.port));
  const [serverBin, setServerBin] = useState(settings.serverBin);
  const [outputCsv, setOutputCsv] = useState(settings.outputCsv);
  const [useCache, setUseCache] = useState(settings.useCache);
  const [generalIdx, setGeneralIdx] = useState(0);
  const [pickingFor, setPickingFor] = useState<null | "vision" | "refine">(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [modelPickerIdx, setModelPickerIdx] = useState(0);

  // Categories state
  const [categories, setCategories] = useState<string[]>([
    ...settings.categories,
  ]);
  const [categoryHints, setCategoryHints] = useState<Record<string, string>>(
    () => ({ ...settings.categoryHints }),
  );
  const [catIdx, setCatIdx] = useState(0);
  const [addingCat, setAddingCat] = useState(false);
  const [newCatInput, setNewCatInput] = useState("");
  const [editingHint, setEditingHint] = useState(false);
  const [hintInput, setHintInput] = useState("");

  // Columns state
  const [columns, setColumns] = useState<ColumnSpec[]>(() =>
    settings.columns.map((c) => ({ ...c })),
  );
  const [colIdx, setColIdx] = useState(0);
  const [showPromptPreview, setShowPromptPreview] = useState(false);
  const [addingCol, setAddingCol] = useState(false);
  const [newColField, setNewColField] = useState<0 | 1 | 2>(0);
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState<ColumnType>("string");
  const [newColDesc, setNewColDesc] = useState("");

  // Prompts state
  const [promptProfile, setPromptProfile] = useState<PromptProfileId>(
    settings.promptProfile,
  );
  const [personalRules, setPersonalRules] = useState<string[]>([
    ...settings.personalRules,
  ]);
  const [promptCursor, setPromptCursor] = useState(0);
  const [addingRule, setAddingRule] = useState(false);
  const [newRuleInput, setNewRuleInput] = useState("");

  const [error, setError] = useState<string | null>(null);

  const cycleChoice = (
    list: ModelChoice[],
    current: string,
    setter: (v: string) => void,
    delta: number,
  ) => {
    if (list.length === 0) return;
    const currentIdx = list.findIndex((c) => c.id === current);
    const nextIdx =
      currentIdx === -1 ? 0 : (currentIdx + delta + list.length) % list.length;
    setter(list[nextIdx].id);
    setError(null);
  };

  const trySave = () => {
    const trimmedModel = model.trim();
    if (!trimmedModel) {
      setTab("general");
      setError("Pass 1 model cannot be empty.");
      return;
    }
    const trimmedRefine = refineModel.trim() || "none";
    const parsedPort = Number(port.trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setTab("general");
      setError("Port must be an integer between 1 and 65535.");
      return;
    }
    const trimmedBin = serverBin.trim();
    if (!trimmedBin) {
      setTab("general");
      setError("llama-server binary path cannot be empty.");
      return;
    }
    const trimmedCsv = outputCsv.trim();
    if (!trimmedCsv) {
      setTab("general");
      setError("Output CSV path cannot be empty.");
      return;
    }
    if (categories.length === 0) {
      setTab("categories");
      setError("At least one category is required.");
      return;
    }
    if (!columns.some((c) => c.enabled)) {
      setTab("columns");
      setError("At least one column must be enabled.");
      return;
    }

    onSave({
      ...settings,
      model: trimmedModel,
      enableRefine,
      refineModel: trimmedRefine,
      defaultDir: defaultDir.trim().replace(/^["']|["']$/g, ""),
      port: parsedPort,
      serverBin: trimmedBin,
      outputCsv: trimmedCsv,
      useCache,
      categories,
      categoryHints,
      columns,
      promptProfile,
      personalRules,
    });
  };

  useInput(
    (input, key) => {
    // Sub-modal: Model Picker
    if (pickingFor) {
      const list = pickingFor === "vision" ? visionChoices : refineChoices;
      if (key.escape) {
        setPickingFor(null);
      } else if (key.downArrow || input === "j") {
        setModelPickerIdx((i) => (list.length ? (i + 1) % list.length : 0));
      } else if (key.upArrow || input === "k") {
        setModelPickerIdx((i) =>
          list.length ? (i - 1 + list.length) % list.length : 0,
        );
      } else if (key.return) {
        const chosen = list[modelPickerIdx];
        if (chosen) {
          if (pickingFor === "vision") setModel(chosen.id);
          else setRefineModel(chosen.id);
        }
        setPickingFor(null);
      }
      return;
    }

    // Sub-modal: Edit Category Hint
    if (editingHint) {
      const targetCat = categories[catIdx];
      if (key.escape) {
        setEditingHint(false);
        setHintInput("");
        setError(null);
      } else if (key.return) {
        if (targetCat) {
          setCategoryHints((prev) => {
            const next = { ...prev };
            const cleaned = hintInput.trim();
            if (cleaned) next[targetCat] = cleaned;
            else delete next[targetCat];
            return next;
          });
        }
        setEditingHint(false);
        setHintInput("");
        setError(null);
      } else if (key.ctrl && input === "u") {
        setHintInput("");
      } else if (key.backspace || key.delete) {
        setHintInput((s) => s.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setHintInput((s) => s + input);
      }
      return;
    }

    // Sub-modal: Add Category
    if (addingCat) {
      if (key.escape) {
        setAddingCat(false);
        setNewCatInput("");
        setError(null);
      } else if (key.return) {
        const cleaned = newCatInput.trim();
        if (!cleaned) {
          setError("Category name cannot be empty.");
          return;
        }
        if (categories.some((c) => c.toLowerCase() === cleaned.toLowerCase())) {
          setError(`Category '${cleaned}' already exists.`);
          return;
        }
        setCategories((prev) => [...prev, cleaned]);
        setCatIdx(categories.length);
        setAddingCat(false);
        setNewCatInput("");
        setError(null);
      } else if (key.backspace || key.delete) {
        setNewCatInput((s) => s.slice(0, -1));
        setError(null);
      } else if (input && !key.ctrl && !key.meta) {
        setNewCatInput((s) => s + input);
        setError(null);
      }
      return;
    }

    // Sub-modal: Add Custom Column
    if (addingCol) {
      if (key.escape) {
        setAddingCol(false);
        setNewColName("");
        setNewColDesc("");
        setNewColType("string");
        setNewColField(0);
        setError(null);
        return;
      }
      if (key.tab || key.downArrow) {
        setNewColField((f) => ((f + 1) % 3) as 0 | 1 | 2);
        setError(null);
        return;
      }
      if (key.upArrow) {
        setNewColField((f) => ((f + 2) % 3) as 0 | 1 | 2);
        setError(null);
        return;
      }
      if (newColField === 1 && (key.leftArrow || key.rightArrow)) {
        const idx = COLUMN_TYPES.indexOf(newColType);
        const next =
          (idx + (key.rightArrow ? 1 : -1) + COLUMN_TYPES.length) %
          COLUMN_TYPES.length;
        setNewColType(COLUMN_TYPES[next]);
        return;
      }
      if (key.return) {
        if (
          newColField < 2 &&
          newColDesc.trim() === "" &&
          newColName.trim() !== ""
        ) {
          setNewColField((f) => (f + 1) as 0 | 1 | 2);
          return;
        }
        const label = newColName.trim();
        const colKey = label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_|_$/g, "");
        if (!colKey || colKey === "source_file") {
          setError(
            "Enter a valid column name (letters/numbers, not 'source_file').",
          );
          return;
        }
        if (columns.some((c) => c.key === colKey)) {
          setError(`Column '${colKey}' already exists.`);
          return;
        }
        const description =
          newColDesc.trim() || `Extract ${label} from the receipt or table.`;
        setColumns((prev) => [
          ...prev,
          { key: colKey, label, type: newColType, description, enabled: true },
        ]);
        setColIdx(columns.length);
        setAddingCol(false);
        setNewColName("");
        setNewColDesc("");
        setNewColType("string");
        setNewColField(0);
        setError(null);
        return;
      }
      if (key.backspace || key.delete) {
        if (newColField === 0) setNewColName((s) => s.slice(0, -1));
        if (newColField === 2) setNewColDesc((s) => s.slice(0, -1));
        setError(null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        if (newColField === 0) setNewColName((s) => s + input);
        if (newColField === 2) setNewColDesc((s) => s + input);
        setError(null);
      }
      return;
    }

    // Sub-modal: Add Personal Rule
    if (addingRule) {
      if (key.escape) {
        setAddingRule(false);
        setNewRuleInput("");
        setError(null);
      } else if (key.return) {
        const cleaned = newRuleInput.trim();
        if (!cleaned) {
          setError("Rule cannot be empty.");
          return;
        }
        setPersonalRules((prev) => [...prev, cleaned]);
        setAddingRule(false);
        setNewRuleInput("");
        setError(null);
      } else if (key.backspace || key.delete) {
        setNewRuleInput((s) => s.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setNewRuleInput((s) => s + input);
      }
      return;
    }

    // Global Settings controls
    if (key.escape) {
      onCancel();
      return;
    }
    if (key.ctrl && input === "s") {
      trySave();
      return;
    }

    if (key.ctrl && input === "1") {
      setTab("general");
      setError(null);
      return;
    }
    if (key.ctrl && input === "2") {
      setTab("categories");
      setError(null);
      return;
    }
    if (key.ctrl && input === "3") {
      setTab("columns");
      setError(null);
      return;
    }
    if (key.ctrl && input === "4") {
      setTab("prompts");
      setError(null);
      return;
    }
    if (tab !== "general") {
      if (input === "1") {
        setTab("general");
        setError(null);
        return;
      }
      if (input === "2") {
        setTab("categories");
        setError(null);
        return;
      }
      if (input === "3") {
        setTab("columns");
        setError(null);
        return;
      }
      if (input === "4") {
        setTab("prompts");
        setError(null);
        return;
      }
    }

    // Tab 1: General & Models
    if (tab === "general") {
      if (key.tab) {
        setTab("categories");
        setError(null);
        return;
      }
      if (key.downArrow) {
        setGeneralIdx((i) => (i + 1) % GENERAL_FIELDS.length);
        setError(null);
        return;
      }
      if (key.upArrow) {
        setGeneralIdx(
          (i) => (i - 1 + GENERAL_FIELDS.length) % GENERAL_FIELDS.length,
        );
        setError(null);
        return;
      }
      if (key.return) {
        trySave();
        return;
      }
      if (generalIdx === 0) {
        if (key.leftArrow) {
          cycleChoice(visionChoices, model, setModel, -1);
          return;
        }
        if (key.rightArrow) {
          cycleChoice(visionChoices, model, setModel, 1);
          return;
        }
        if (key.ctrl && input === "l") {
          const idx = visionChoices.findIndex((c) => c.id === model);
          setModelPickerIdx(idx >= 0 ? idx : 0);
          setPickingFor("vision");
          return;
        }
      }
      if (generalIdx === 1) {
        if (input === " " || key.leftArrow || key.rightArrow) {
          setEnableRefine((v) => !v);
          setError(null);
        }
        return;
      }
      if (generalIdx === 2) {
        if (key.leftArrow) {
          cycleChoice(refineChoices, refineModel, setRefineModel, -1);
          return;
        }
        if (key.rightArrow) {
          cycleChoice(refineChoices, refineModel, setRefineModel, 1);
          return;
        }
        if (key.ctrl && input === "l") {
          const idx = refineChoices.findIndex((c) => c.id === refineModel);
          setModelPickerIdx(idx >= 0 ? idx : 0);
          setPickingFor("refine");
          return;
        }
      }
      if (generalIdx === 3 && key.ctrl && input === "o") {
        setDialogOpen(true);
        void pickFolderDialog(defaultDir || undefined)
          .then((selected) => {
            if (selected) {
              setDefaultDir(selected);
              setError(null);
            }
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            setDialogOpen(false);
          });
        return;
      }
      if (generalIdx === 7) {
        if (input === " " || key.leftArrow || key.rightArrow) {
          setUseCache((v) => !v);
          setError(null);
        }
        return;
      }

      const setters = [
        setModel,
        null,
        setRefineModel,
        setDefaultDir,
        setPort,
        setServerBin,
        setOutputCsv,
      ];
      const setCurrent = setters[generalIdx];
      if (!setCurrent) return;

      if (key.ctrl && input === "u") {
        setCurrent("");
        setError(null);
      } else if (key.backspace || key.delete) {
        setCurrent((prev) => prev.slice(0, -1));
        setError(null);
      } else if (input && !key.ctrl && !key.meta) {
        setCurrent((prev) => prev + input);
        setError(null);
      }
      return;
    }

    // Tab 2: Categories
    if (tab === "categories") {
      if (key.tab) {
        setTab("columns");
        setError(null);
      } else if (key.downArrow || input === "j") {
        setCatIdx((i) => (categories.length ? (i + 1) % categories.length : 0));
      } else if (key.upArrow || input === "k") {
        setCatIdx((i) =>
          categories.length ? (i - 1 + categories.length) % categories.length : 0,
        );
      } else if (input === "a") {
        setAddingCat(true);
        setNewCatInput("");
        setError(null);
      } else if (input === "h") {
        const targetCat = categories[catIdx];
        if (targetCat) {
          setHintInput(categoryHints[targetCat] ?? "");
          setEditingHint(true);
          setError(null);
        }
      } else if (input === "d" || key.delete || key.backspace) {
        if (categories.length <= 1) {
          setError("Must keep at least 1 category.");
          return;
        }
        setCategories((prev) => {
          const next = prev.filter((_, idx) => idx !== catIdx);
          setCatIdx((i) => Math.min(i, Math.max(0, next.length - 1)));
          return next;
        });
        setError(null);
      } else if (input === "r") {
        setCategories([...DEFAULT_CATEGORIES]);
        setCatIdx(0);
        setError(null);
      } else if (key.return) {
        trySave();
      }
      return;
    }

    // Tab 3: Columns
    if (tab === "columns") {
      if (key.tab) {
        setTab("prompts");
        setError(null);
      } else if (key.downArrow || input === "j") {
        setColIdx((i) => (columns.length ? (i + 1) % columns.length : 0));
      } else if (key.upArrow || input === "k") {
        setColIdx((i) =>
          columns.length ? (i - 1 + columns.length) % columns.length : 0,
        );
      } else if (input === " ") {
        setColumns((prev) =>
          prev.map((c, idx) =>
            idx === colIdx ? { ...c, enabled: !c.enabled } : c,
          ),
        );
        setError(null);
      } else if (input === "[" && colIdx > 0) {
        setColumns((prev) => {
          const next = [...prev];
          [next[colIdx - 1], next[colIdx]] = [next[colIdx], next[colIdx - 1]];
          return next;
        });
        setColIdx((i) => i - 1);
      } else if (input === "]" && colIdx < columns.length - 1) {
        setColumns((prev) => {
          const next = [...prev];
          [next[colIdx + 1], next[colIdx]] = [next[colIdx], next[colIdx + 1]];
          return next;
        });
        setColIdx((i) => i + 1);
      } else if (input === "a") {
        setAddingCol(true);
        setNewColField(0);
        setNewColName("");
        setNewColDesc("");
        setNewColType("string");
        setError(null);
      } else if (input === "d" || key.delete) {
        if (columns.length <= 1) {
          setError("Must keep at least 1 column.");
          return;
        }
        setColumns((prev) => {
          const next = prev.filter((_, idx) => idx !== colIdx);
          setColIdx((i) => Math.min(i, Math.max(0, next.length - 1)));
          return next;
        });
        setError(null);
      } else if (input === "p") {
        setShowPromptPreview((v) => !v);
      } else if (input === "r") {
        setColumns(DEFAULT_COLUMNS.map((c) => ({ ...c })));
        setColIdx(0);
        setError(null);
      } else if (key.return) {
        trySave();
      }
      return;
    }

    // Tab 4: Prompts
    if (tab === "prompts") {
      const totalItems = 1 + personalRules.length;
      if (key.tab) {
        setTab("general");
        setError(null);
      } else if (key.downArrow || input === "j") {
        setPromptCursor((i) => (i + 1) % totalItems);
      } else if (key.upArrow || input === "k") {
        setPromptCursor((i) => (i - 1 + totalItems) % totalItems);
      } else if (
        promptCursor === 0 &&
        (key.leftArrow || key.rightArrow || input === " ")
      ) {
        const idx = PROMPT_PROFILES.findIndex((p) => p.id === promptProfile);
        const next =
          (idx + (key.leftArrow ? -1 : 1) + PROMPT_PROFILES.length) %
          PROMPT_PROFILES.length;
        setPromptProfile(PROMPT_PROFILES[next].id);
      } else if (input === "r" || input === "a") {
        setAddingRule(true);
        setNewRuleInput("");
        setError(null);
      } else if (input === "d" || key.delete) {
        if (promptCursor >= 1 && promptCursor <= personalRules.length) {
          const rIdx = promptCursor - 1;
          setPersonalRules((prev) => prev.filter((_, i) => i !== rIdx));
          setPromptCursor((c) => Math.max(0, c - 1));
        }
      } else if (key.return) {
        trySave();
      }
    }
  }, { isActive: !dialogOpen });

  if (pickingFor) {
    const list = pickingFor === "vision" ? visionChoices : refineChoices;
    const localCount = list.filter((c) => c.source === "local").length;
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={THEME.cyan}
        paddingX={2}
        paddingY={1}
      >
        <Text bold color={THEME.cyan}>
          ◈ Select {pickingFor === "vision" ? "Pass 1 (Vision/OCR)" : "Pass 2 (Text Refine)"} Model ({list.length} available — {localCount} local GGUF)
        </Text>
        <Text color={THEME.muted}>
          Auto-discovered from Hugging Face presets & E:\003Resources\003Model
        </Text>
        <Box height={1} />
        {list.slice(0, 14).map((choice, idx) => {
          const active = idx === modelPickerIdx;
          return (
            <Box key={choice.id} justifyContent="space-between">
              <Text color={active ? THEME.cyan : THEME.text} bold={active}>
                {active ? "▸ " : "  "}
                <Text
                  color={choice.source === "local" ? THEME.emerald : THEME.amber}
                >
                  [{choice.source === "local" ? "LOCAL" : "HF"}]
                </Text>{" "}
                {choice.label}
              </Text>
              <Text color={THEME.muted}>
                {"  "}
                {choice.sizeLabel ?? choice.id}
              </Text>
            </Box>
          );
        })}
        <Box height={1} />
        <Text color={THEME.muted}>↑/↓ Select • Enter Confirm • Esc Back</Text>
      </Box>
    );
  }

  const matchedVision = visionChoices.find((c) => c.id === model);
  const matchedRefine = refineChoices.find((c) => c.id === refineModel);
  const generalValues = [
    model,
    enableRefine
      ? "ON (run Pass 2 automatically after extraction)"
      : "OFF (single-pass; still available via [r] in Review)",
    refineModel,
    defaultDir || "(auto: Downloads / Pictures)",
    port,
    serverBin,
    outputCsv,
    useCache ? "ON (skip already-processed images)" : "OFF (always re-run OCR)",
  ];

  const livePrompt = showPromptPreview
    ? buildExtractionPrompt(columns, categories, {
        profile: promptProfile === "auto" ? "credit_card" : promptProfile,
        inputMode: "text",
        personalRules,
        categoryHints,
      })
    : "";

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={THEME.cyan}
      paddingX={2}
      paddingY={1}
    >
      {/* Tab Header */}
      <Box justifyContent="space-between">
        <Box gap={2}>
          {TABS.map((t) => {
            const active = t.id === tab;
            return (
              <Text
                key={t.id}
                bold={active}
                color={active ? THEME.cyan : THEME.muted}
              >
                {active ? `◈ [${t.num}] ${t.label}` : `  [${t.num}] ${t.label}`}
              </Text>
            );
          })}
        </Box>
        <Text color={THEME.muted}>Tab: Next Tab • Ctrl+S: Save</Text>
      </Box>
      <Text color={THEME.border}>
        ──────────────────────────────────────────────────────────────────────────
      </Text>

      {/* Tab 1: General & Models */}
      {tab === "general" && (
        <Box flexDirection="column" marginTop={1}>
          {GENERAL_FIELDS.map((field, idx) => {
            const active = idx === generalIdx;
            return (
              <Box key={field.key} flexDirection="row">
                <Box width={24}>
                  <Text color={active ? THEME.cyan : THEME.muted} bold={active}>
                    {active ? "▸ " : "  "}
                    {field.label}:
                  </Text>
                </Box>
                <Box>
                  <Text
                    color={
                      idx === 1
                        ? enableRefine
                          ? THEME.emerald
                          : THEME.amber
                        : idx === 7
                          ? useCache
                            ? THEME.emerald
                            : THEME.amber
                          : idx === 0
                            ? THEME.amber
                            : idx === 2
                              ? THEME.emerald
                              : idx === 3 && !defaultDir
                                ? THEME.muted
                                : THEME.text
                    }
                  >
                    {generalValues[idx]}
                  </Text>
                  {active && idx !== 1 && idx !== 7 && (
                    <Text color={THEME.cyan}>█</Text>
                  )}
                  {idx === 0 && matchedVision && (
                    <Text color={THEME.muted}>
                      {"  "}[{matchedVision.source === "local" ? "LOCAL" : "HF"}]{" "}
                      {matchedVision.label}
                    </Text>
                  )}
                  {idx === 2 && matchedRefine && (
                    <Text color={THEME.muted}>
                      {"  "}[{matchedRefine.source === "local" ? "LOCAL" : "HF"}]{" "}
                      {matchedRefine.label}
                    </Text>
                  )}
                </Box>
              </Box>
            );
          })}
          <Box marginTop={1}>
            <Text color={THEME.muted}>
              ↑/↓ Field • ←/→ Cycle • Ctrl+L Model Picker • Tab Next Tab • Enter/Ctrl+S Save • Esc Back
            </Text>
          </Box>
        </Box>
      )}

      {/* Tab 2: Categories */}
      {tab === "categories" && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={THEME.muted}>
            Allowed categories injected into Pass 2 prompt & JSON schema ({categories.length}):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {categories.map((cat, idx) => {
              const active = idx === catIdx && !addingCat && !editingHint;
              const hint = categoryHints[cat];
              return (
                <Box key={cat} justifyContent="space-between">
                  <Text
                    color={active ? THEME.cyan : THEME.text}
                    bold={active}
                  >
                    {active ? "▸ " : "  "}
                    {cat}
                  </Text>
                  {hint && (
                    <Text color={THEME.muted}>
                      {"  "}
                      {hint.slice(0, 42)}
                      {hint.length > 42 ? "…" : ""}
                    </Text>
                  )}
                </Box>
              );
            })}
          </Box>

          {editingHint && (
            <Box marginTop={1}>
              <Text color={THEME.amber} bold>
                Hint for {categories[catIdx]}:{" "}
              </Text>
              <Text color={THEME.text}>{hintInput}</Text>
              <Text color={THEME.cyan}>█</Text>
            </Box>
          )}

          {addingCat && (
            <Box marginTop={1}>
              <Text color={THEME.amber} bold>
                New Category:{" "}
              </Text>
              <Text color={THEME.text}>{newCatInput}</Text>
              <Text color={THEME.cyan}>█</Text>
            </Box>
          )}

          <Box marginTop={1}>
            <Text color={THEME.muted}>
              {addingCat || editingHint
                ? "Enter Save • Ctrl+U Clear • Esc Cancel"
                : "↑/↓ Move • h Edit Hint • a Add • d Delete • r Reset Defaults • Tab Next Tab • Enter/Ctrl+S Save • Esc Back"}
            </Text>
          </Box>
        </Box>
      )}

      {/* Tab 3: Columns */}
      {tab === "columns" && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={THEME.muted}>
            Active CSV & extraction columns (source_file is always appended last):
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {columns.map((col, idx) => {
              const active = idx === colIdx && !addingCol;
              return (
                <Box key={col.key} justifyContent="space-between">
                  <Text
                    color={
                      active
                        ? THEME.cyan
                        : col.enabled
                          ? THEME.text
                          : THEME.muted
                    }
                    bold={active}
                  >
                    {active ? "▸ " : "  "}
                    <Text color={col.enabled ? THEME.emerald : THEME.muted}>
                      {col.enabled ? "[x]" : "[ ]"}
                    </Text>{" "}
                    {col.key.padEnd(12)}{" "}
                    <Text color={THEME.amber}>[{col.type.padEnd(8)}]</Text>{" "}
                    {col.description.slice(0, 44)}
                    {col.description.length > 44 ? "…" : ""}
                  </Text>
                </Box>
              );
            })}
          </Box>

          {addingCol && (
            <Box
              flexDirection="column"
              marginTop={1}
              borderStyle="single"
              borderColor={THEME.amber}
              paddingX={1}
            >
              <Text bold color={THEME.amber}>
                Add Custom Column
              </Text>
              <Text>
                <Text color={newColField === 0 ? THEME.cyan : THEME.muted}>
                  {newColField === 0 ? "▸ " : "  "}Name:{" "}
                </Text>
                <Text color={THEME.text}>{newColName}</Text>
                {newColField === 0 && <Text color={THEME.cyan}>█</Text>}
              </Text>
              <Text>
                <Text color={newColField === 1 ? THEME.cyan : THEME.muted}>
                  {newColField === 1 ? "▸ " : "  "}Type (←/→):{" "}
                </Text>
                <Text color={THEME.amber}>{newColType}</Text>
              </Text>
              <Text>
                <Text color={newColField === 2 ? THEME.cyan : THEME.muted}>
                  {newColField === 2 ? "▸ " : "  "}Prompt Hint:{" "}
                </Text>
                <Text color={THEME.text}>{newColDesc}</Text>
                {newColField === 2 && <Text color={THEME.cyan}>█</Text>}
              </Text>
              <Text color={THEME.muted}>
                Tab/↑↓ Field • ←/→ Type • Enter Add • Esc Cancel
              </Text>
            </Box>
          )}

          {showPromptPreview && (
            <Box
              flexDirection="column"
              marginTop={1}
              borderStyle="single"
              borderColor={THEME.border}
              paddingX={1}
            >
              <Text bold color={THEME.cyan}>
                ◈ Live Generated Pass 2 Prompt
              </Text>
              <Text color={THEME.text}>{livePrompt}</Text>
            </Box>
          )}

          {!addingCol && (
            <Box marginTop={1}>
              <Text color={THEME.muted}>
                ↑/↓ Move • Space Toggle • [/] Reorder • a Add Column • d Delete • p {showPromptPreview ? "Hide" : "Preview"} Prompt • r Reset • Enter/Ctrl+S Save
              </Text>
            </Box>
          )}
        </Box>
      )}

      {/* Tab 4: Prompts */}
      {tab === "prompts" && (
        <Box flexDirection="column" marginTop={1}>
          <Text
            color={promptCursor === 0 ? THEME.cyan : THEME.text}
            bold={promptCursor === 0}
          >
            {promptCursor === 0 ? "▸ " : "  "}Prompt Profile (←/→):{" "}
            <Text color={THEME.amber}>
              {PROMPT_PROFILES.find((p) => p.id === promptProfile)?.label ??
                promptProfile}
            </Text>
          </Text>

          <Box marginTop={1} flexDirection="column">
            <Text color={THEME.muted} bold>
              Personal Rules ({personalRules.length}) — appended to Pass 2 prompt:
            </Text>
            {personalRules.length === 0 ? (
              <Text color={THEME.muted}>
                {"  "}(none — press [a] to add a personal rule)
              </Text>
            ) : (
              personalRules.map((rule, idx) => {
                const cursorPos = 1 + idx;
                const active = promptCursor === cursorPos;
                return (
                  <Text
                    key={`${rule}-${idx}`}
                    color={active ? THEME.cyan : THEME.text}
                    bold={active}
                  >
                    {active ? "▸ " : "  "}• {rule}
                  </Text>
                );
              })
            )}
          </Box>

          {addingRule && (
            <Box marginTop={1}>
              <Text color={THEME.amber} bold>
                New Personal Rule:{" "}
              </Text>
              <Text color={THEME.text}>{newRuleInput}</Text>
              <Text color={THEME.cyan}>█</Text>
            </Box>
          )}

          {!addingRule && (
            <Box marginTop={1}>
              <Text color={THEME.muted}>
                ↑/↓ Move • ←/→ Profile • a Add Rule • d Delete Rule • Enter/Ctrl+S Save • Esc Back
              </Text>
            </Box>
          )}
        </Box>
      )}

      {error && (
        <Box marginTop={1}>
          <Text color={THEME.coral}>{error}</Text>
        </Box>
      )}
    </Box>
  );
}
