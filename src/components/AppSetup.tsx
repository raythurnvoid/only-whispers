import { useEffect, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import ChatGPTSignIn from "./ChatGPTSignIn";
import LocalCleanupSettings from "./settings/LocalCleanupSettings";
import LocalSpeechModel from "./settings/LocalSpeechModel";
import ModelSection from "./settings/ModelSection";
import LaurelLogo from "./LaurelLogo";
import { Button } from "./ui/button";
import { useHotkeyRegistration } from "../hooks/useHotkeyRegistration";
import type { MicrophoneCheck } from "../hooks/useMicrophoneCheck";
import { usePalazzoTheme } from "../hooks/usePalazzoTheme";
import { useSettingsStore } from "../stores/settingsStore";
import { getDefaultHotkey } from "../utils/hotkeys";

const TRANSCRIPTION_MODEL = "voxtral-mini-transcribe-3-0";
const CLEANUP_MODEL = "gpt-6-luna";

export default function AppSetup({
  microphone,
  onComplete,
}: {
  microphone: MicrophoneCheck;
  onComplete: () => void;
}) {
  const { t } = useTranslation();
  usePalazzoTheme();
  const store = useSettingsStore();
  const [speechReady, setSpeechReady] = useState(false);
  // Null: this computer can't run Gemma, so there is no Cleanup to set up.
  const [cleanupSetUp, setCleanupSetUp] = useState<boolean | null>(false);
  const canStart = speechReady && cleanupSetUp !== false;
  const [error, setError] = useState("");
  const [finishing, setFinishing] = useState(false);

  const { registerHotkey } = useHotkeyRegistration({
    onSuccess: (registered) => store.setDictationKey(registered),
    onError: (message) => setError(message),
    showSuccessToast: false,
    showErrorToast: false,
  });

  // Speech downloads by itself. Its row shows the progress and a failure.
  useEffect(() => {
    void window.electronAPI?.downloadLocalModel?.().catch(() => {});
  }, []);

  // The main process shows this window only once the renderer picks its size, and
  // keeps global hotkeys off until setup is done (AppRouter turns them back on).
  useEffect(() => {
    void window.electronAPI?.setOnboardingActive?.(true);
    void window.electronAPI?.setOnboardingWindowMode?.("compact");
  }, []);

  const finish = async () => {
    setFinishing(true);
    setError("");
    try {
      if (!(await registerHotkey(store.dictationKey || getDefaultHotkey()))) return;
      // Hold-to-talk, like Wispr Flow, unless the user already picked a mode.
      if (localStorage.getItem("activationMode") === null) store.setActivationMode("push");

      store.setCloudTranscriptionModel(TRANSCRIPTION_MODEL);
      store.setCloudReasoningForAllScopes({
        cleanupCloudMode: "byok",
        cleanupProvider: "openai",
        cleanupModel: CLEANUP_MODEL,
        useDictationAgent: true,
      });

      await window.electronAPI?.saveAllKeysToEnv?.();
      // macOS asks for the mic only once, so ask on this click. A mic that still
      // can't be used then gets the microphone screen (AppRouter).
      if (microphone.state === "ask") await window.electronAPI?.requestMicrophoneAccess?.();
      await microphone.recheck();
      await window.electronAPI?.setOnboardingWindowMode?.("restore");
      // No upstream account: without these flags the app asks to sign in to one.
      localStorage.setItem("authenticationSkipped", "true");
      localStorage.setItem("skipAuth", "true");
      onComplete();
    } finally {
      setFinishing(false);
    }
  };

  return (
    <main className="pz-window flex h-screen flex-col">
      {/* The frameless window's titlebar. On Windows and Linux the system draws its window
          buttons over it (titleBarOverlay in windowManager.js). */}
      <header
        className="h-10 shrink-0"
        style={{ WebkitAppRegion: "drag" } as CSSProperties}
        data-window-drag-zone=""
      />
      <div className="pz-ornament pz-moulding" aria-hidden="true" />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-6">
        <div className="mx-auto flex max-w-[26rem] flex-col">
          <div className="space-y-5">
            {/* The laurel wordmark from the website. */}
            <LaurelLogo />
            <ModelSection title={t("localSpeech.title")} done={speechReady}>
              <LocalSpeechModel setup onReadyChange={setSpeechReady} />
            </ModelSection>
            {cleanupSetUp !== null && (
              <ModelSection title={t("localCleanup.title")} done={cleanupSetUp}>
                <LocalCleanupSettings setup onSetUpChange={setCleanupSetUp} />
                <ChatGPTSignIn setup />
              </ModelSection>
            )}
          </div>

          {error && <p className="mt-3 text-xs text-destructive">{error}</p>}

          <Button
            type="button"
            variant={canStart ? "default" : "outline"}
            onClick={finish}
            disabled={!canStart || finishing}
            className="mt-6 h-10 w-full"
          >
            {finishing ? t("common.loading") : t("appSetup.start")}
            {!canStart && cleanupSetUp !== null && (
              <span className="ms-1">{Number(speechReady) + Number(cleanupSetUp)}/2</span>
            )}
          </Button>
        </div>
      </div>
    </main>
  );
}
