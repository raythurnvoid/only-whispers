import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelStatus } from "../../hooks/useModelStatus";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import ModelRow from "./ModelRow";
import { cleanupModeFor } from "../../utils/cleanupRoute";

const readStatus = () => window.electronAPI.getLocalCleanupStatus();

export default function LocalCleanupSettings({
  setup = false,
  instructions = "",
  inSetupWindow = false,
  onSetUpChange,
}: {
  // In the first setup: like the setup window, and a status only when it says something new.
  setup?: boolean;
  // The saved custom instructions.
  instructions?: string;
  // In the setup window: nothing to remove, and Logs is out of reach.
  inSetupWindow?: boolean;
  // True when the model downloads or is there, or the user is signed in. Null: this computer
  // can't run it.
  onSetUpChange?: (setUp: boolean | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const { status, setStatus, failed } = useModelStatus(readStatus, "local-cleanup");
  const [pending, setPending] = useState<"download" | "remove" | null>(null);
  const [error, setError] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  const installed = status?.state === "ready";
  const ready = installed && !status.runtimeError && (status.slow || !!status.device);

  useEffect(() => {
    void window.electronAPI.chatgptStatus().then((current) => setSignedIn(current.signedIn));
    return window.electronAPI.onChatGPTStatusChanged?.((current) => setSignedIn(current.signedIn));
  }, []);

  const downloading = status?.state === "downloading";
  const setUp =
    status === null || status?.unsupported
      ? null
      : signedIn || installed || downloading || !!status?.retrying;
  useEffect(() => {
    onSetUpChange?.(setUp);
  }, [onSetUpChange, setUp]);

  const settingUp = setup || inSetupWindow;
  const errorText = t(settingUp ? "common.error" : "common.errorSeeLogs");
  const title = status?.model === "qwen" ? "Qwen 3.5" : "Gemma 4";
  if (!status) {
    return failed || setup ? (
      <ModelRow title={title} status={failed ? errorText : undefined} setup={setup} />
    ) : null;
  }
  // Nothing to do here on a computer that can't run it, unless there are files to remove.
  if (status.unsupported === "gpu" && !installed) return null;

  async function change(action: "download" | "remove") {
    setPending(action);
    setError(false);
    try {
      setStatus(
        await (action === "remove"
          ? window.electronAPI.removeLocalCleanup()
          : window.electronAPI.downloadLocalCleanup())
      );
    } catch (cause) {
      logger.warn("Local cleanup action failed", { error: String(cause) }, "local-cleanup");
      setError(true);
    } finally {
      setPending(null);
    }
  }

  const stopped = status.state === "error";
  const percent = Math.floor((status.downloadedBytes / status.totalBytes) * 100);
  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "gigabyte",
    maximumFractionDigits: 1,
  });

  let message;
  let action;
  if (status.unsupported === "driver") {
    message = t("localCleanup.oldDriver");
  } else if (status.unsupported === "gpu") {
    message = t(signedIn ? "localCleanup.cantRunSignedIn" : "localCleanup.cantRun");
  } else if (downloading) {
    message = t("localSpeech.downloading", { percent });
  } else if (status.runtimeError || (stopped && status.retrying)) {
    const key = status.problem === "memory" ? "lowMemory" : "restarting";
    message = t(`localCleanup.${key}`);
  } else if (stopped) {
    message = t(`localSpeech.downloadStopped${settingUp ? "Short" : ""}`);
    action = t("common.tryAgain");
  } else if (!installed) {
    message = setup ? undefined : t("localCleanup.missing");
    action = t("localCleanup.download", { size: size.format(status.totalBytes / 1e9) });
  } else if (!ready || setup || (status.slow && signedIn)) {
    message = t(ready ? "localSpeech.ready" : "localSpeech.starting");
  } else {
    const mode = cleanupModeFor(ready, signedIn, instructions);
    message = t(
      `settingsPage.aiModels.${mode === "luna-only" ? "followsInstructions" : "onThisComputer"}`
    );
  }

  return (
    <ModelRow
      title={title}
      setup={setup}
      status={failed ? errorText : message}
      percent={downloading || stopped ? percent : undefined}
      note={error ? errorText : undefined}
    >
      {action && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!!pending}
          onClick={() => void change("download")}
        >
          {action}
        </Button>
      )}
      {!settingUp && (installed || downloading || stopped) && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending === "remove"}
          onClick={() => void change("remove")}
        >
          {installed
            ? t("localCleanup.remove", { size: size.format(status.installedBytes / 1e9) })
            : t(downloading ? "common.cancel" : "common.remove")}
        </Button>
      )}
    </ModelRow>
  );
}
