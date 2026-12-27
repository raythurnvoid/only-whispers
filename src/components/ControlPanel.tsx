import React, { Suspense, useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog, AlertDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import { useHotkey } from "../hooks/useHotkey";
import { useToast } from "./ui/useToast";
import { useUpdateReadyToast } from "../hooks/useUpdateReadyToast";
import { useCollapsibleSidebar } from "../hooks/useCollapsibleSidebar";
import { usePalazzoTheme } from "../hooks/usePalazzoTheme";
import {
  useTranscriptions,
  useShowDiscarded,
  useRetryingIds,
  setRetryingIds,
  initializeTranscriptions,
  historyChanged,
  historyRevision,
  updateTranscription as updateInStore,
} from "../stores/transcriptionStore";
import { getSettings } from "../stores/settingsStore";
import ControlPanelSidebar from "./ControlPanelSidebar";
import ControlPanelTopBar from "./ControlPanelTopBar";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";
import { getCachedPlatform } from "../utils/platform";
import { isAccessibilitySkipped } from "../utils/permissions";
import HistoryView from "./HistoryView";
import TranscriptTextEditor from "./ui/TranscriptTextEditor";
import type { TranscriptionItem } from "../types/electron";
import SetupWindow from "./SetupWindow";
import type { SetupNeeds } from "../hooks/useSetupNeeds";
import { providerErrorToastProps } from "../utils/describeProviderError";

const platform = getCachedPlatform();

const SIDEBAR_WIDTH_PX = 224;

const SettingsModal = React.lazy(() => import("./SettingsModal"));
const DictionaryView = React.lazy(() => import("./DictionaryView"));
const LogsView = React.lazy(() => import("./LogsView"));

export default function ControlPanel({ setupNeeds }: { setupNeeds: SetupNeeds }) {
  const { t } = useTranslation();
  const history = useTranscriptions();
  const [isLoading, setIsLoading] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState<string | undefined>();
  // Counts named show-settings requests, so asking again for the section the
  // modal was opened at still lands there after the user moved elsewhere in it.
  const [settingsRequest, setSettingsRequest] = useState(0);
  const [isUploading, setIsUploading] = useState(false);
  const showDiscarded = useShowDiscarded();
  const [activeView, setActiveView] = useState<ControlPanelView>("home");
  const [dictionaryEditWord, setDictionaryEditWord] = useState<string | null>(null);
  // Kept here with its own copy of the item, so typed text stays when a new
  // dictation pushes the row off the list or the page changes.
  const [editing, setEditing] = useState<{
    item: TranscriptionItem;
    field: "text" | "reference";
    baseRev: number;
    opener?: HTMLElement | null;
  } | null>(null);
  const retryingIds = useRetryingIds();
  const navItems = useControlPanelNavItems();
  const {
    collapsed: sidebarCollapsed,
    peek: sidebarPeek,
    sidebarRef,
    toggle: toggleSidebar,
    showPeek: showSidebarPeek,
    hidePeek: hideSidebarPeek,
    leaveToggle: leaveSidebarToggle,
  } = useCollapsibleSidebar();
  const { hotkey } = useHotkey();
  const { toast, dismiss } = useToast();

  const {
    confirmDialog,
    alertDialog,
    showConfirmDialog,
    showAlertDialog,
    hideConfirmDialog,
    hideAlertDialog,
  } = useDialogs();

  const loadTranscriptions = useCallback(
    async (includeDiscarded?: boolean) => {
      try {
        setIsLoading(true);
        await initializeTranscriptions(undefined, includeDiscarded);
      } catch {
        showAlertDialog({
          title: t("controlPanel.history.couldNotLoadTitle"),
          description: t("controlPanel.history.couldNotLoadDescription"),
        });
      } finally {
        setIsLoading(false);
      }
    },
    [showAlertDialog, t]
  );

  useEffect(() => {
    loadTranscriptions();
  }, [loadTranscriptions]);

  const editingId = editing?.item.id;
  useEffect(() => {
    if (editingId == null) return;
    let active = true;
    const check = (item: TranscriptionItem | null) => {
      if (!active) return;
      setEditing((current) => {
        if (current?.item.id !== editingId) return current;
        if (!item) return null;
        const review = current.field === "reference";
        if (review && !item.has_audio) return null;
        if (
          item.status !== "completed" &&
          !(review && item.status === "failed" && item.stt_raw_text === "")
        )
          return null;
        return item.desktop_rev > current.item.desktop_rev ? { ...current, item } : current;
      });
    };
    // Missing from the latest 50 can mean a new dictation pushed it off the page.
    const item = history.find((row) => row.id === editingId);
    if (item) check(item);
    else
      void window.electronAPI
        .getTranscription(editingId)
        .then(check)
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [editingId, history]);

  usePalazzoTheme();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = platform === "darwin" ? e.metaKey : e.ctrlKey;
      if (mod && e.key === ",") {
        e.preventDefault();
        setShowSettings(true);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    // A named section waits in main (it can outrace this listener on a cold
    // start); a bare request (app-menu Cmd+,) keeps an open modal where it is.
    const drain = async (showAnyway: boolean) => {
      const section = await window.electronAPI?.getPendingSettingsSection?.();
      if (section) {
        setSettingsSection(section);
        setSettingsRequest((count) => count + 1);
      }
      if (section || showAnyway) setShowSettings(true);
    };
    drain(false);
    const cleanup = window.electronAPI?.onShowSettings?.(() => drain(true));
    return () => cleanup?.();
  }, []);

  // Edit on the "Added to your dictionary" toast opens that word on the
  // Dictionary page. Like a settings section, the word waits in main.
  useEffect(() => {
    const drain = async () => {
      const word = await window.electronAPI?.getPendingDictionaryWord?.();
      if (!word) return;
      setShowSettings(false);
      setActiveView("dictionary");
      setDictionaryEditWord(word);
    };
    drain();
    const cleanup = window.electronAPI?.onShowDictionaryWord?.(drain);
    return () => cleanup?.();
  }, []);

  // The tray's "Open Only Whispers" always lands on Home.
  useEffect(() => {
    const cleanup = window.electronAPI?.onShowHome?.(() => {
      setShowSettings(false);
      setActiveView("home");
    });
    return () => cleanup?.();
  }, []);

  // When accessibility is missing on macOS, open General, which holds the permission rows.
  useEffect(() => {
    const cleanup = window.electronAPI?.onAccessibilityMissing?.(async () => {
      if (isAccessibilitySkipped()) return;
      setSettingsSection("general");
      setShowSettings(true);
      toast({
        title: t("controlPanel.accessibilityMissing.title"),
        description: t("controlPanel.accessibilityMissing.description"),
        duration: 10000,
      });
    });
    return () => cleanup?.();
  }, [toast, t]);

  useUpdateReadyToast({ toast, dismiss, t });

  const copyToClipboard = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({
          title: t("controlPanel.history.copiedTitle"),
          description: t("controlPanel.history.copiedDescription"),
          variant: "success",
          duration: 2000,
        });
        return true;
      } catch (err) {
        toast({
          title: t("controlPanel.history.couldNotCopyTitle"),
          description: t("controlPanel.history.couldNotCopyDescription"),
          variant: "destructive",
        });
        return false;
      }
    },
    [toast, t]
  );

  const deleteTranscription = useCallback(
    async (id: number) => {
      const rev = history.find((item) => item.id === id)?.desktop_rev;
      if (rev == null) return;
      showConfirmDialog({
        title: t("controlPanel.history.deleteTitle"),
        description: t("controlPanel.history.deleteDescription"),
        onConfirm: async () => {
          try {
            const result = await window.electronAPI.deleteTranscription(id, rev);
            if (!result.success) {
              showAlertDialog({
                title: t("controlPanel.history.couldNotDeleteTitle"),
                description: t("controlPanel.history.couldNotDeleteDescription"),
              });
            }
          } catch {
            showAlertDialog({
              title: t("controlPanel.history.couldNotDeleteTitle"),
              description: t("controlPanel.history.couldNotDeleteDescriptionGeneric"),
            });
          }
        },
        variant: "destructive",
      });
    },
    [history, showConfirmDialog, showAlertDialog, t]
  );

  const clearAllTranscriptions = useCallback(() => {
    const revision = historyRevision();
    showConfirmDialog({
      title: t("controlPanel.history.clearAllTitle"),
      description: t("controlPanel.history.clearAllDescriptionDevice"),
      onConfirm: async () => {
        try {
          const result = await window.electronAPI.clearTranscriptions(revision);
          if (result.success) {
            toast({
              title: t("controlPanel.history.clearAllSuccess"),
              variant: "success",
              duration: 2000,
            });
          } else {
            showAlertDialog({
              title: t("controlPanel.history.clearAllErrorTitle"),
              description: t("controlPanel.history.clearAllErrorDescription"),
            });
          }
        } catch {
          showAlertDialog({
            title: t("controlPanel.history.clearAllErrorTitle"),
            description: t("controlPanel.history.clearAllErrorDescription"),
          });
        }
      },
      variant: "destructive",
    });
  }, [showConfirmDialog, showAlertDialog, toast, t]);

  const finishEdit = (result?: { success: boolean; transcription?: TranscriptionItem | null }) => {
    if (!result?.success || !result.transcription) {
      // A stale Save can arrive before the change event.
      historyChanged();
      return false;
    }
    updateInStore(result.transcription);
    setEditing((current) => (current?.item.id === result.transcription.id ? null : current));
    return true;
  };

  const resolveConflict =
    editing && editing.baseRev !== editing.item.desktop_rev
      ? () => setEditing({ ...editing, baseRev: editing.item.desktop_rev })
      : undefined;

  // The raw transcript stays as it was heard; only the shown text changes.
  const saveText = async (text: string) =>
    finishEdit(await window.electronAPI.updateTranscriptionText(editingId, text, editing.baseRev));

  const saveReference = async (text: string | null) =>
    finishEdit(
      await window.electronAPI.setTranscriptionReference(editingId, text, editing.baseRev)
    );

  const playAudio = useCallback(
    async (id: number) => {
      const result = await window.electronAPI.openTranscriptionAudio(id).catch(() => null);
      if (result?.success) return;
      if (result?.openFailed) {
        toast({
          title: t("controlPanel.history.couldNotOpenAudioTitle"),
          description: t("controlPanel.history.couldNotOpenAudioDescription"),
          variant: "destructive",
        });
      } else {
        toast({ title: t("controlPanel.history.audioNotFound"), variant: "destructive" });
      }
    },
    [toast, t]
  );

  const copyAudioPath = useCallback(
    async (id: number) => {
      const result = await window.electronAPI.copyTranscriptionAudioPath(id).catch(() => null);
      if (result?.success) {
        toast({
          title: t("controlPanel.history.copiedTitle"),
          description: t("controlPanel.history.pathCopiedDescription"),
          variant: "success",
          duration: 2000,
        });
      } else {
        toast({ title: t("controlPanel.history.audioNotFound"), variant: "destructive" });
      }
    },
    [toast, t]
  );

  const showAudioInFolder = useCallback(
    async (id: number) => {
      try {
        const result = await window.electronAPI.showAudioInFolder(id);
        if (!result?.success) {
          toast({
            title: t("controlPanel.history.audioNotFound"),
            variant: "destructive",
          });
        }
      } catch {
        toast({
          title: t("controlPanel.history.audioNotFound"),
          variant: "destructive",
        });
      }
    },
    [toast, t]
  );

  const retryTranscription = useCallback(
    async (id: number, options?: { isRecover?: boolean; rev?: number }) => {
      const rev = options?.rev ?? history.find((item) => item.id === id)?.desktop_rev;
      if (rev == null) return;
      setRetryingIds((ids) => [...ids, id]);
      try {
        const s = getSettings();
        const result = await window.electronAPI.retryTranscription(id, {
          rev,
          cloudTranscriptionModel: s.cloudTranscriptionModel,
          preferredLanguage: s.preferredLanguage,
        });
        if (result.success && result.transcription) {
          if (result.cleanupFailed) {
            toast({
              title: t("app.toasts.cleanupFailed.title"),
              description: result.cleanupMessageKey && t(result.cleanupMessageKey),
              variant: "destructive",
            });
          }
          updateInStore(result.transcription);
          toast({
            title: t(
              options?.isRecover
                ? "controlPanel.history.discarded.recovered"
                : "controlPanel.history.retrySuccess"
            ),
            // A partial result still replaced the row; say so, as dictation does.
            ...(result.warning
              ? { description: t("hooks.audioRecording.partialTranscription.description") }
              : {}),
          });
        } else {
          toast({
            title: t("controlPanel.history.retryError"),
            ...providerErrorToastProps({ ...result, message: result.error }, t),
            variant: "destructive",
          });
        }
      } catch {
        toast({
          title: t("controlPanel.history.retryError"),
          variant: "destructive",
        });
      } finally {
        setRetryingIds((ids) => ids.filter((retrying) => retrying !== id));
      }
    },
    [history, toast, t]
  );

  // An uploaded file becomes a failed row with its audio, then runs the same
  // path as Retry: transcribe, clean up, and fill in the row.
  const uploadAudioFile = useCallback(async () => {
    setIsUploading(true);
    try {
      const imported = await window.electronAPI.importAudioFile();
      if (!imported?.success || !imported.transcription) {
        if (imported?.error) {
          toast({
            title: t("controlPanel.history.uploadError"),
            description: imported.error,
            variant: "destructive",
          });
        }
        return;
      }
      historyChanged(imported);
      await retryTranscription(imported.transcription.id, {
        rev: imported.transcription.desktop_rev,
      });
    } finally {
      setIsUploading(false);
    }
  }, [retryTranscription, toast, t]);

  const toggleShowDiscarded = useCallback(() => {
    loadTranscriptions(!showDiscarded);
  }, [loadTranscriptions, showDiscarded]);

  return (
    <div className="pz-window h-screen flex flex-col">
      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={hideConfirmDialog}
        title={confirmDialog.title}
        description={confirmDialog.description}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
      />

      <AlertDialog
        open={alertDialog.open}
        onOpenChange={hideAlertDialog}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      {showSettings && (
        <Suspense fallback={null}>
          <SettingsModal
            // SettingsModal reads initialSection only on open, so a named request remounts it.
            key={`${settingsSection ?? "default"}-${settingsRequest}`}
            // Never on top of the setup window. It comes back when that one closes.
            open={!setupNeeds.speech && !setupNeeds.cleanup}
            onOpenChange={(open) => {
              setShowSettings(open);
              if (!open) setSettingsSection(undefined);
            }}
            initialSection={settingsSection}
          />
        </Suspense>
      )}

      {editing?.field === "text" && (
        <TranscriptTextEditor
          title={t("controlPanel.history.editTitle")}
          initialText={editing.item.text}
          onResolveConflict={resolveConflict}
          onSave={saveText}
          onCancel={() => setEditing(null)}
        />
      )}
      {editing?.field === "reference" && (
        <TranscriptTextEditor
          title={t("controlPanel.history.reviewWords")}
          opener={editing.opener}
          review
          initialText={
            editing.item.reference_text ?? editing.item.stt_raw_text ?? editing.item.raw_text ?? ""
          }
          onPlayAudio={() => playAudio(editing.item.id)}
          onResolveConflict={resolveConflict}
          onSave={saveReference}
          onRemove={editing.item.reference_text != null ? () => saveReference(null) : undefined}
          onCancel={() => setEditing(null)}
        />
      )}

      <SetupWindow needs={setupNeeds} />

      <ControlPanelTopBar
        title={navItems.find((item) => item.id === activeView)?.label ?? ""}
        sidebarCollapsed={sidebarCollapsed}
        sidebarVisible={!sidebarCollapsed || sidebarPeek}
        onToggleSidebar={toggleSidebar}
        onToggleMouseEnter={sidebarCollapsed ? showSidebarPeek : undefined}
        onToggleMouseLeave={sidebarCollapsed ? leaveSidebarToggle : undefined}
      />
      <div className="flex flex-1 overflow-hidden relative">
        <div
          className="shrink-0 transition-[width] duration-300 ease-out"
          style={{ width: sidebarCollapsed ? 0 : SIDEBAR_WIDTH_PX }}
        />
        <div
          className={`absolute inset-y-0 start-0 z-30 transition-transform duration-300 ease-out ${
            !sidebarCollapsed || sidebarPeek
              ? "translate-x-0"
              : "ltr:-translate-x-full rtl:translate-x-full"
          }${
            sidebarCollapsed && sidebarPeek
              ? " shadow-[10px_0_40px_-18px_rgba(0,0,0,0.2)] rtl:shadow-[-10px_0_40px_-18px_rgba(0,0,0,0.2)]"
              : ""
          }`}
          id="control-panel-sidebar"
          ref={sidebarRef}
          inert={sidebarCollapsed && !sidebarPeek}
          onMouseEnter={sidebarCollapsed ? showSidebarPeek : undefined}
          onMouseLeave={sidebarCollapsed ? hideSidebarPeek : undefined}
          onBlur={(event) => {
            if (sidebarCollapsed && !event.currentTarget.matches(":hover")) hideSidebarPeek();
          }}
        >
          <ControlPanelSidebar
            activeView={activeView}
            onViewChange={setActiveView}
            onOpenSettings={(section) => {
              setSettingsSection(section);
              setShowSettings(true);
            }}
          />
        </div>
        <main
          className={`flex-1 flex flex-col overflow-hidden transition-[padding] duration-300 ease-out ${
            platform === "darwin" ? "p-2" : sidebarCollapsed ? "" : "ps-2"
          }`}
        >
          <div
            className={`flex min-h-0 flex-1 flex-col overflow-clip pz-shell border-border ${
              platform === "darwin"
                ? "rounded-(--radius-shell) border"
                : sidebarCollapsed
                  ? ""
                  : "border-s"
            }`}
          >
            <div className="flex-1 overflow-y-auto">
              {activeView === "home" && (
                <HistoryView
                  history={history}
                  isLoading={isLoading}
                  hotkey={hotkey}
                  copyToClipboard={copyToClipboard}
                  deleteTranscription={deleteTranscription}
                  onEdit={(item, field, opener) =>
                    setEditing({ item, field, opener, baseRev: item.desktop_rev })
                  }
                  clearAllTranscriptions={clearAllTranscriptions}
                  onPlayAudio={playAudio}
                  onShowAudioInFolder={showAudioInFolder}
                  onCopyAudioPath={copyAudioPath}
                  onRetryTranscription={retryTranscription}
                  retryingIds={retryingIds}
                  onUploadAudio={uploadAudioFile}
                  isUploading={isUploading}
                  showDiscarded={showDiscarded}
                  onToggleDiscarded={toggleShowDiscarded}
                  onOpenSettings={(section) => {
                    setSettingsSection(section);
                    setShowSettings(true);
                  }}
                />
              )}
              {activeView === "dictionary" && (
                <Suspense fallback={null}>
                  <DictionaryView
                    editWord={dictionaryEditWord}
                    onEditWordOpened={() => setDictionaryEditWord(null)}
                  />
                </Suspense>
              )}
              {activeView === "logs" && (
                <Suspense fallback={null}>
                  <LogsView />
                </Suspense>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
