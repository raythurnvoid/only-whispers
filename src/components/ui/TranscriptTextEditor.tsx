import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import {
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { Textarea } from "./textarea";
import { Play } from "../icons";
import { useToast } from "./useToast";

interface TranscriptTextEditorProps {
  /** With a title, the editor opens in a dialog. */
  title?: string;
  initialText?: string;
  placeholder?: string;
  review?: boolean;
  opener?: HTMLElement | null;
  onRemove?: () => Promise<boolean>;
  onPlayAudio?: () => void;
  /** While set, initialText is the latest version and text is still the draft. */
  onResolveConflict?: () => void;
  /** Returns false (or throws) when the text could not be saved. */
  onSave: (text: string) => Promise<boolean>;
  onCancel: () => void;
}

// Text area with Save and Cancel, for writing a transcript or editing one.
// Ctrl+Enter (Cmd+Enter on macOS) saves and Esc cancels.
export default function TranscriptTextEditor({
  title,
  initialText = "",
  placeholder,
  review = false,
  opener,
  onRemove,
  onPlayAudio,
  onResolveConflict,
  onSave,
  onCancel,
}: TranscriptTextEditorProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(initialText);
  const [isSaving, setIsSaving] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  // A menu item disappears when selected. Give focus back to its menu button.
  const [returnFocus] = useState(() => opener ?? (document.activeElement as HTMLElement | null));
  // Unchanged words and confirmed silence are both useful review results.
  const canSave =
    !isSaving && !onResolveConflict && (review || (text.trim() !== "" && text !== initialText));

  // Start with the caret at the end, ready to keep typing.
  const focusEnd = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  };
  useEffect(focusEnd, []);

  // Back to the text after "Keep editing".
  useEffect(() => {
    if (!isDiscarding) textareaRef.current?.focus();
  }, [isDiscarding]);

  // Esc, the X and a click outside can happen by accident, so they ask before
  // typed text is lost. The Cancel button does not ask.
  const requestClose = () => {
    if (isSaving) return;
    if (text !== initialText) setIsDiscarding(true);
    else onCancel();
  };

  const save = async (remove = false) => {
    if (!canSave) return;
    setIsSaving(true);
    let saved = false;
    try {
      saved = remove && onRemove ? await onRemove() : await onSave(text.trim());
    } catch {
      saved = false;
    }
    setIsSaving(false);
    if (!saved) toast({ title: t("controlPanel.history.saveFailed"), variant: "destructive" });
  };

  const editor = (
    <div>
      {onResolveConflict && (
        <div className="mb-3 rounded-lg border border-border bg-muted/50 p-3 text-sm">
          <p role="status">{t("controlPanel.history.entryChanged")}</p>
          {review && !onRemove && <p>{t("controlPanel.history.noReview")}</p>}
          <p dir="auto" className="my-2 max-h-40 overflow-auto whitespace-pre-wrap break-words">
            {initialText || (review && onRemove && t("controlPanel.history.noSpeech"))}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={isSaving}
              onClick={() => {
                setText(initialText);
                onResolveConflict();
              }}
            >
              {t("controlPanel.history.useLatest")}
            </Button>
            <Button size="sm" disabled={isSaving} onClick={onResolveConflict}>
              {t("controlPanel.history.keepDraft")}
            </Button>
          </div>
        </div>
      )}
      <Textarea
        ref={textareaRef}
        aria-label={review ? t("controlPanel.history.reviewWords") : undefined}
        dir="auto"
        value={text}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // In a dialog, the dialog has already handled Esc.
          if (event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            if (!isSaving) onCancel();
          } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void save();
          }
        }}
        className="field-sizing-content min-h-24 max-h-[50vh] border-border bg-background text-base text-foreground placeholder:text-muted-foreground hover:border-border focus:border-primary focus:ring-primary/20 dark:border-white/10 dark:bg-surface-1"
      />
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        <div className="me-auto flex gap-2">
          {onPlayAudio && (
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onPlayAudio}>
              <Play size={13} />
              {t("controlPanel.history.playAudio")}
            </Button>
          )}
          {onRemove && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              disabled={!canSave}
              onClick={() => void save(true)}
            >
              {t("controlPanel.history.removeReview")}
            </Button>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-xs"
          onClick={onCancel}
          disabled={isSaving}
        >
          {t("common.cancel")}
        </Button>
        <Button size="sm" className="h-7 text-xs" onClick={() => void save()} disabled={!canSave}>
          {t(
            review
              ? text.trim()
                ? "controlPanel.history.confirmWords"
                : "controlPanel.history.confirmSilence"
              : "common.save"
          )}
        </Button>
      </div>
    </div>
  );

  if (!title) return editor;
  return (
    <Dialog open onOpenChange={requestClose}>
      <DialogContent
        className="max-h-[80vh] max-w-2xl overflow-y-auto"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          focusEnd();
        }}
        onCloseAutoFocus={() => returnFocus?.focus()}
        {...(!review && { "aria-describedby": undefined })}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {review && <DialogDescription>{t("controlPanel.history.reviewHint")}</DialogDescription>}
        </DialogHeader>
        {editor}
        {isDiscarding && (
          <ConfirmDialog
            open
            onOpenChange={setIsDiscarding}
            title={t("controlPanel.history.discardTitle")}
            description={t("controlPanel.history.discardDescription")}
            confirmText={t("controlPanel.history.discard")}
            cancelText={t("controlPanel.history.keepEditing")}
            onConfirm={onCancel}
            variant="destructive"
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
