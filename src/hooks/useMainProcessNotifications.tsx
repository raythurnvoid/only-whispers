import { useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import { ToastActionButton } from "../components/ui/Toast";
import type { ToastContextType } from "../components/ui/useToast";

/**
 * Surfaces main-process notifications (hotkey fallback/failure, learned
 * dictionary corrections, a ChatGPT sign-in that stopped working, a plugin whose
 * files changed, a phone that Windows keeps out) as toasts in the dictation window.
 */
export function useMainProcessNotifications({
  toast,
  dismiss,
  t,
}: {
  toast: ToastContextType["toast"];
  dismiss: ToastContextType["dismiss"];
  t: TFunction;
}): void {
  const phoneNoticeRef = useRef("");

  useEffect(() => {
    const unsubscribeFallback = window.electronAPI?.onHotkeyFallbackUsed?.((data) => {
      toast({
        title: t("app.toasts.hotkeyChanged.title"),
        description: t("app.toasts.hotkeyChanged.description", {
          original: data.original,
          fallback: data.fallback,
        }),
        duration: 8000,
      });
    });

    // Main's translated reason names the hotkey, which matters when several slots
    // restore at startup.
    const unsubscribeFailed = window.electronAPI?.onHotkeyRegistrationFailed?.((data) => {
      toast({
        title: t("app.toasts.hotkeyUnavailable.title"),
        description: data?.error || t("app.toasts.hotkeyUnavailable.description"),
        duration: 10000,
      });
    });

    const unsubscribeCorrections = window.electronAPI?.onCorrectionsLearned?.(
      ({ words, pasteId }) => {
        if (words && words.length > 0) {
          const wordList = words.map((w) => `“${w}”`).join(", ");
          let toastId: string;
          toastId = toast({
            title: t("app.toasts.addedToDict", { words: wordList }),
            variant: "success",
            duration: 6000,
            onClose: () => window.electronAPI?.dictionaryToastEnded?.(pasteId, words, "closed"),
            onTimeout: () =>
              window.electronAPI?.dictionaryToastEnded?.(pasteId, words, "timed-out"),
            action: (
              <div className="flex items-center gap-1.5">
                <ToastActionButton
                  onClick={async () => {
                    try {
                      const result = await window.electronAPI?.undoLearnedCorrections?.(
                        words,
                        pasteId
                      );
                      if (result?.success) {
                        dismiss(toastId);
                      }
                    } catch {
                      // silently fail — word stays in dictionary
                    }
                  }}
                >
                  {t("app.toasts.undo")}
                </ToastActionButton>
                {/* Opens the Dictionary page with the (first) learned word ready to edit. */}
                <ToastActionButton
                  onClick={() => {
                    void window.electronAPI?.openDictionaryWord?.(words[0]);
                    dismiss(toastId);
                  }}
                >
                  {t("app.toasts.edit")}
                </ToastActionButton>
              </div>
            ),
          });
        }
      }
    );

    // The dictation window logs errors. Use a brief notice here so the user sees
    // the sign-in request. Settings → AI Models keeps it until the user signs in again.
    function showChatGPTNotice(error?: string) {
      // The window can be hidden by the time the browser sign-in times out.
      void window.electronAPI.showDictationPanel();
      toast({
        title: t("app.toasts.chatgptSignInExpired.title"),
        description: error,
        duration: 10000,
        actions: [
          {
            label: t("reasoning.chatgpt.signIn"),
            icon: "login",
            onClick: async () => {
              const result = await window.electronAPI.chatgptSignIn();
              if ("error" in result) showChatGPTNotice(result.error);
            },
          },
        ],
      });
    }
    const unsubscribeChatGPT = window.electronAPI?.onChatGPTStatusChanged?.((status) => {
      if (status.expired) showChatGPTNotice();
    });

    const unsubscribePlugin = window.electronAPI?.onPluginFilesChanged?.((name) => {
      void window.electronAPI.showDictationPanel();
      toast({ title: t("plugins.filesChanged", { name }), duration: 10000 });
    });

    // It stays until the user closes it or a phone can connect again: the user looks at the phone
    // when this matters.
    const unsubscribePhone = window.electronAPI?.onPhoneCutOff?.((isCutOff) => {
      if (!isCutOff) return dismiss(phoneNoticeRef.current);
      void window.electronAPI.showDictationPanel();
      phoneNoticeRef.current = toast({
        title: t("phone.cutOff.title"),
        description: t("phone.cutOff.text"),
        duration: 0,
        actions: [
          {
            label: t("providerErrors.openSettings"),
            onClick: () => void window.electronAPI.openSettingsSection?.("phone"),
          },
        ],
      });
    });

    return () => {
      unsubscribeFallback?.();
      unsubscribeFailed?.();
      unsubscribeCorrections?.();
      unsubscribeChatGPT?.();
      unsubscribePlugin?.();
      unsubscribePhone?.();
    };
  }, [toast, dismiss, t]);
}
