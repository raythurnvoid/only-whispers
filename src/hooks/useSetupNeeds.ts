import { useEffect, useState } from "react";
import type {
  ChatGPTStatus,
  LocalCleanupStatus,
  LocalModelStatus,
  SetupState,
} from "../types/electron";

/** What the app still needs before it can work. The setup window asks for it. */
export interface SetupNeeds {
  speech: boolean;
  cleanup: boolean;
}

// A status that can't be read is undefined.
export interface SetupFacts {
  setup?: SetupState | null;
  speech?: LocalModelStatus;
  cleanup?: LocalCleanupStatus | null;
  chatgpt?: ChatGPTStatus;
}

function speechNeeded({ setup, speech }: SetupFacts, before: boolean) {
  if (setup?.mistralKey === "accepted") return false;
  if (!setup || !speech) return before;
  if (speech.usable || speech.state === "ready") return false;
  // The files are there: a restart, a slow start or a full graphics card.
  if (speech.state === "error" && speech.problem !== "download") return false;
  // The first start after the download can still fail, so an open window waits for it.
  if (speech.state === "starting") return before;
  // Only Mistral's answer closes the window for a new key. A saved key is trusted.
  return setup.mistralKey === "unchecked" ? before : true;
}

function cleanupNeeded({ cleanup, chatgpt }: SetupFacts, before: boolean) {
  if (chatgpt?.signedIn) return false;
  if (cleanup === undefined) return before;
  // Nobody has to sign in on a computer that can't run Qwen.
  const canRunQwen = !!cleanup && !cleanup.unsupported;
  if (!canRunQwen) return false;
  const missing =
    cleanup.state === "error"
      ? !cleanup.retrying // Its download starts again by itself.
      : cleanup.state === "missing" && cleanup.removed;
  if (!missing) return false;
  return !chatgpt || chatgpt.unknown ? before : true;
}

export function setupNeeds(facts: SetupFacts, before: SetupNeeds): SetupNeeds {
  // Opening turns the hotkeys off, which would drop the recording.
  if (facts.setup?.dictating) return before;
  const speech = speechNeeded(facts, before.speech);
  const cleanup = cleanupNeeded(facts, before.cleanup);
  return speech === before.speech && cleanup === before.cleanup ? before : { speech, cleanup };
}

export function useSetupNeeds(enabled: boolean): SetupNeeds {
  const [needs, setNeeds] = useState<SetupNeeds>({ speech: false, cleanup: false });

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const unknown = () => undefined;
      const [speech, cleanup, chatgpt] = await Promise.all([
        window.electronAPI.getLocalModelStatus().catch(unknown),
        window.electronAPI.getLocalCleanupStatus().catch(unknown),
        window.electronAPI.chatgptStatus().catch(unknown),
      ]);
      // Last, since a dictation can start while the others are read.
      const setup = await window.electronAPI.getSetupState().catch(unknown);
      if (!active) return;
      setNeeds((before) => setupNeeds({ setup, speech, cleanup, chatgpt }, before));
      timer = setTimeout(check, 1250);
    };
    void check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled]);

  return needs;
}
