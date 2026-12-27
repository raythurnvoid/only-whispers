import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownLeft, Download, Pencil, Plus, X } from "./icons";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { CARD_SURFACE_CLASS } from "./ui/surfaces";
import { ConfirmDialog } from "./ui/dialog";
import { useToast } from "./ui/useToast";
import DictionaryEmptyIllustration from "./DictionaryEmptyIllustration";
import { useSettings } from "../hooks/useSettings";
import { parseDictionaryImportText } from "../helpers/dictionaryImport";

export default function DictionaryView({
  editWord,
  onEditWordOpened,
}: {
  // A word to open for editing, from Edit on the "Added to your dictionary" toast.
  editWord?: string | null;
  onEditWordOpened?: () => void;
} = {}) {
  const { t } = useTranslation();
  const { customDictionary, dictionaryRevision, updateCustomDictionary } = useSettings();
  const { toast } = useToast();

  const [newWord, setNewWord] = useState("");
  const [showEmptyInput, setShowEmptyInput] = useState(false);
  const [edit, setEdit] = useState<{ word: string; d?: string } | null>(null);
  useEffect(() => {
    if (edit && !customDictionary.includes(edit.word)) setEdit(null);
  }, [customDictionary, edit]);
  const [editValue, setEditValue] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const clearRevision = useRef("");
  const saving = useRef(false);
  const save = useCallback(
    async (changes: Parameters<typeof updateCustomDictionary>[0]) => {
      if (saving.current) return false;
      saving.current = true;
      const success = await updateCustomDictionary(changes);
      saving.current = false;
      if (!success)
        toast({
          title: t("common.error"),
          description: t("common.tryAgain"),
          variant: "destructive",
        });
      return success;
    },
    [updateCustomDictionary, toast, t]
  );
  const addInputRef = useRef<HTMLTextAreaElement>(null);
  const pendingWords = useMemo(() => parseDictionaryImportText(newWord), [newWord]);

  const searchQuery = /[,\n]/.test(newWord) ? "" : newWord.trim().toLowerCase();
  const visibleWords = useMemo(
    () =>
      searchQuery
        ? customDictionary.filter((w) => w.toLowerCase().includes(searchQuery))
        : customDictionary,
    [customDictionary, searchQuery]
  );

  async function handleAdd(e: React.SyntheticEvent) {
    e.preventDefault();
    const existing = new Set(customDictionary.map((w) => w.toLowerCase()));
    const words = pendingWords.filter((w) => {
      if (existing.has(w.toLowerCase())) return false;
      existing.add(w.toLowerCase());
      return true;
    });
    if (!words.length) return;

    if (!(await save({ add: words }))) return;
    setNewWord((value) => (value === newWord ? "" : value));
    setShowEmptyInput(false);
    // The first word moves the input from the empty card to the top of the list.
    requestAnimationFrame(() => addInputRef.current?.focus());
  }

  const handleRemove = useCallback(
    (word: string) => {
      void save({ remove: [word] });
    },
    [save]
  );

  const startEdit = useCallback(
    (word: string) => {
      setEdit({ word, d: dictionaryRevision });
      setEditValue(word);
    },
    [dictionaryRevision]
  );

  // The search would hide the row, so clear it. The edit input focuses itself.
  // The word can arrive before the dictionary has loaded, so wait for it.
  useEffect(() => {
    if (!editWord) return;
    const stored = customDictionary.find((w) => w.toLowerCase() === editWord.toLowerCase());
    if (!stored) return;
    setNewWord("");
    startEdit(stored);
    onEditWordOpened?.();
  }, [editWord, customDictionary, startEdit, onEditWordOpened]);

  const commitEdit = useCallback(async () => {
    if (!edit || saving.current) return;
    const { word, d = dictionaryRevision } = edit;
    const trimmed = editValue.trim();
    const isDuplicate = customDictionary.some(
      (w) => w !== word && w.toLowerCase() === trimmed.toLowerCase()
    );
    if (trimmed && trimmed !== word && !isDuplicate) {
      if (!(await save({ add: [trimmed], remove: [word], d }))) {
        // Only Enter can retry against the refreshed list.
        setEdit((current) => (current === edit ? { word } : current));
        return;
      }
    }
    setEdit((current) => (current === edit ? null : current));
  }, [edit, editValue, customDictionary, dictionaryRevision, save]);

  const handleExport = useCallback(async () => {
    const result = await window.electronAPI?.exportDictionary?.(customDictionary);
    if (result?.error) {
      toast({
        title: t("dictionary.exportFailed"),
        description: result.error,
        variant: "destructive",
      });
    }
  }, [customDictionary, toast, t]);

  const addWordInput = (
    <form className="flex items-end gap-2" onSubmit={handleAdd}>
      <Textarea
        dir="auto"
        ref={addInputRef}
        rows={1}
        autoFocus={customDictionary.length === 0}
        aria-label={t("dictionary.addWord")}
        placeholder={t("dictionary.separateWithCommas")}
        value={newWord}
        onChange={(e) => setNewWord(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) handleAdd(e);
          if (e.key === "Escape" && customDictionary.length === 0) setShowEmptyInput(false);
        }}
        className="field-sizing-content min-h-10 max-h-48 min-w-0 flex-1 resize-none px-3 py-2 leading-[22px] placeholder-shown:truncate placeholder:text-foreground/45"
      />
      <Button type="submit" disabled={!pendingWords.length}>
        {t("dictionary.add")}
        <CornerDownLeft size={14} />
      </Button>
    </form>
  );

  const emptyState = (
    <div className="flex min-h-64 items-start px-6 py-6">
      <div className="relative z-10 w-full min-w-0 md:w-3/5">
        <h2 className="text-xl font-normal text-foreground">{t("dictionary.emptyTitle")}</h2>
        <p className="mt-3 max-w-xl text-base leading-relaxed text-foreground/50 dark:text-foreground/65">
          {t("dictionary.emptyDescription")}
        </p>
        {showEmptyInput ? (
          <div className="mt-6 max-w-md">{addWordInput}</div>
        ) : (
          <Button className="mt-6 px-5 font-normal" onClick={() => setShowEmptyInput(true)}>
            <Plus size={16} />
            {t("dictionary.addFirstWord")}
          </Button>
        )}
      </div>
      <DictionaryEmptyIllustration />
    </div>
  );

  return (
    <div className="h-full overflow-y-auto">
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title={t("dictionary.clearTitle")}
        description={t("dictionary.clearDescription")}
        onConfirm={() => void save({ remove: customDictionary, d: clearRevision.current })}
        variant="destructive"
      />

      <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex flex-col gap-3 px-6 py-5")}>
        {/* ─── Add word ─── */}
        {customDictionary.length > 0 && addWordInput}

        {/* ─── Dictionary list ─── */}
        <div
          className={cn(
            CARD_SURFACE_CLASS,
            customDictionary.length === 0 && "relative overflow-hidden"
          )}
        >
          {customDictionary.length > 0 && (
            <>
              <div className="flex items-center gap-3.5 border-b border-border px-5 pt-3 pb-2.5">
                <h3 className="pz-section-label">{t("dictionary.yourDictionary")}</h3>
                <div className="pz-rule" />
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => {
                      clearRevision.current = dictionaryRevision;
                      setConfirmClear(true);
                    }}
                    aria-label={t("dictionary.clearAll")}
                    className="text-sm text-muted-foreground hover:text-destructive transition-colors"
                  >
                    {t("dictionary.clearAll")}
                  </button>
                  <button
                    onClick={handleExport}
                    aria-label={t("dictionary.exportDictionary")}
                    className="text-foreground/45 hover:text-foreground/60 transition-colors"
                  >
                    <Download size={12} />
                  </button>
                </div>
              </div>
            </>
          )}

          {customDictionary.length === 0 ? (
            emptyState
          ) : visibleWords.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground text-center">
              {t("dictionary.noMatches", { word: newWord.trim() })}
            </p>
          ) : (
            <ul>
              {visibleWords.map((word) => {
                const isEditing = edit?.word === word;
                return (
                  <li
                    key={word}
                    className="group flex items-center gap-2 h-11 px-5 border-b border-border last:border-b-0 hover:bg-muted/75 transition-colors"
                  >
                    {isEditing ? (
                      <Input
                        dir="auto"
                        autoFocus
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitEdit();
                          if (e.key === "Escape") setEdit(null);
                        }}
                        onBlur={edit.d ? commitEdit : undefined}
                        className="h-8 text-base flex-1"
                      />
                    ) : (
                      <span dir="auto" className="flex-1 text-base truncate text-foreground">
                        {word}
                      </span>
                    )}
                    {!isEditing && (
                      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity duration-150">
                        <button
                          onClick={() => startEdit(word)}
                          aria-label={t("dictionary.editWord", { word })}
                          className="p-1 text-foreground/45 hover:text-foreground/60 transition-colors"
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          onClick={() => handleRemove(word)}
                          aria-label={t("dictionary.removeWord", { word })}
                          className="p-1 text-foreground/45 hover:text-destructive/70 transition-colors"
                        >
                          <X size={11} strokeWidth={2} />
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
