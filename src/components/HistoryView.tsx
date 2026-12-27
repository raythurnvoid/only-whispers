import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "./lib/utils";
import { useUiLocale } from "../hooks/useUiLocale";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { Loader2, Trash2, Archive, Upload, Plus } from "./icons";
import TranscriptionItem from "./ui/TranscriptionItem";
import TranscriptTextEditor from "./ui/TranscriptTextEditor";
import HistoryEmptyIllustration from "./HistoryEmptyIllustration";
import DictationHotkeyHint from "./ui/DictationHotkeyHint";
import type { TranscriptionItem as TranscriptionItemType } from "../types/electron";
import { formatDateGroup } from "../utils/dateFormatting";
import { useSettingsStore } from "../stores/settingsStore";

interface HistoryViewProps {
  history: TranscriptionItemType[];
  isLoading: boolean;
  hotkey: string;
  copyToClipboard: (text: string) => Promise<boolean>;
  deleteTranscription: (id: number) => void;
  onEdit: (
    item: TranscriptionItemType,
    field: "text" | "reference",
    opener?: HTMLElement | null
  ) => void;
  clearAllTranscriptions: () => void;
  onOpenSettings: (section?: string) => void;
  onPlayAudio: (id: number) => void;
  onShowAudioInFolder: (id: number) => void;
  onCopyAudioPath: (id: number) => void;
  onRetryTranscription: (id: number, options?: { isRecover?: boolean }) => Promise<void>;
  retryingIds: number[];
  onUploadAudio: () => void;
  isUploading: boolean;
  showDiscarded: boolean;
  onToggleDiscarded: () => void;
}

export default function HistoryView({
  history,
  isLoading,
  hotkey,
  copyToClipboard,
  deleteTranscription,
  onEdit,
  clearAllTranscriptions,
  onOpenSettings,
  onPlayAudio,
  onShowAudioInFolder,
  onCopyAudioPath,
  onRetryTranscription,
  retryingIds,
  onUploadAudio,
  isUploading,
  showDiscarded,
  onToggleDiscarded,
}: HistoryViewProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const dataRetentionEnabled = useSettingsStore((s) => s.dataRetentionEnabled);
  const [isWriting, setIsWriting] = useState(false);
  const [canReview, setCanReview] = useState(false);
  const hasHistory = history.length > 0;

  useEffect(() => {
    void window.electronAPI
      .canReviewTranscriptions()
      .then(setCanReview)
      .catch(() => {});
  }, []);

  // The new row reaches the list through the transcription-added broadcast.
  const saveWrittenTranscript = async (text: string) => {
    const result = await window.electronAPI.saveTranscription(text);
    if (!result?.success) return false;
    setIsWriting(false);
    return true;
  };

  const groupedHistory = useMemo(() => {
    if (history.length === 0) return [];

    const groups: { label: string; items: TranscriptionItemType[] }[] = [];
    let currentLabel: string | null = null;

    for (const item of history) {
      const label = formatDateGroup(item.timestamp, t, locale);

      if (label !== currentLabel) {
        groups.push({ label, items: [item] });
        currentLabel = label;
      } else {
        groups[groups.length - 1].items.push(item);
      }
    }

    return groups;
  }, [history, t, locale]);

  const discardedToggle = (
    <button
      onClick={onToggleDiscarded}
      className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-muted-foreground/70 hover:!text-foreground hover:!bg-black/5 dark:hover:!bg-white/5 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/30 transition-all duration-200"
    >
      <Archive size={11} />
      <span>
        {showDiscarded
          ? t("controlPanel.history.discarded.hide")
          : t("controlPanel.history.discarded.show")}
      </span>
    </button>
  );

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 pt-4 pb-6")}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        {/* Hidden until the first load settles, so a returning user isn't greeted as new. */}
        <h2 className={cn("text-2xl text-foreground", isLoading && !hasHistory && "invisible")}>
          {t(hasHistory ? "controlPanel.history.welcomeBack" : "controlPanel.history.welcome")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="default"
            size="sm"
            className="h-8 gap-1.5"
            onClick={() => setIsWriting(true)}
            disabled={isWriting}
          >
            <Plus size={13} />
            {t("controlPanel.history.newTranscript")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5"
            onClick={onUploadAudio}
            disabled={isUploading}
          >
            {isUploading ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
            {t("controlPanel.history.uploadAudio")}
          </Button>
        </div>
      </div>
      {isWriting && (
        <div className="pz-panel mb-4 p-3">
          <TranscriptTextEditor
            placeholder={t("controlPanel.history.newTranscriptPlaceholder")}
            onSave={saveWrittenTranscript}
            onCancel={() => setIsWriting(false)}
          />
        </div>
      )}
      <div>
        <div className="min-w-0">
          {!dataRetentionEnabled && (
            <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/5 dark:bg-amber-500/10 px-3.5 py-2.5 flex items-center gap-2.5">
              <span className="text-amber-600 dark:text-amber-400 shrink-0 text-sm">⊘</span>
              <p className="text-xs text-amber-700 dark:text-amber-300/90 leading-relaxed">
                {t("controlPanel.history.dataRetentionDisabled")}
              </p>
            </div>
          )}
          {isLoading && history.length === 0 ? (
            <div className="pz-panel">
              <div className="flex items-center justify-center gap-2 py-10">
                <Loader2 size={14} className="animate-spin text-primary" />
                <span className="text-sm text-muted-foreground">{t("controlPanel.loading")}</span>
              </div>
            </div>
          ) : history.length === 0 ? (
            <div className="flex min-h-72 flex-col items-center px-4 pt-6 text-center">
              <HistoryEmptyIllustration />
              <div className="mt-5 flex items-center gap-3">
                <span className="pz-title-rule" />
                <h2 className="text-lg font-semibold text-foreground">
                  {t("controlPanel.history.empty")}
                </h2>
                <span className="pz-title-rule" />
              </div>
              <p className="mt-2 max-w-md text-sm text-muted-foreground">
                {t("controlPanel.history.emptyDescription")}
              </p>
              <DictationHotkeyHint hotkey={hotkey} className="mt-2" />
            </div>
          ) : (
            <div className="group">
              {groupedHistory.map((group, index) => (
                <div key={group.label} className={index > 0 ? "mt-6" : ""}>
                  {/* pz-shell repeats the shell's fixed marble, so the sticky label blends in. */}
                  <div className="pz-shell sticky -top-1 z-10 -mx-6 px-6 pt-2 pb-2.5 flex items-center gap-3.5">
                    <span className="pz-section-label">{group.label}</span>
                    <div className="pz-rule" />
                    {index === 0 && (
                      <div className="flex items-center gap-1.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-200">
                        {discardedToggle}
                        <button
                          onClick={clearAllTranscriptions}
                          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-muted-foreground/70 hover:!text-destructive hover:!bg-destructive/8 dark:hover:!bg-destructive/10 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/30 transition-all duration-200"
                        >
                          <Trash2 size={11} />
                          <span>{t("controlPanel.history.clearAll")}</span>
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="pz-panel relative z-0 overflow-clip divide-y divide-border">
                    {group.items.map((item) => (
                      <TranscriptionItem
                        key={item.id}
                        item={item}
                        onCopy={copyToClipboard}
                        onDelete={deleteTranscription}
                        onEdit={onEdit}
                        canReview={canReview}
                        onPlayAudio={onPlayAudio}
                        onShowAudioInFolder={onShowAudioInFolder}
                        onCopyAudioPath={onCopyAudioPath}
                        onRetryTranscription={onRetryTranscription}
                        isRetrying={retryingIds.includes(item.id)}
                        onOpenSettings={onOpenSettings}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
