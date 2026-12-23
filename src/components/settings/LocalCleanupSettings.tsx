import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelStatus } from "../../hooks/useModelStatus";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import ModelRow from "./ModelRow";
import { cleanupModeFor } from "../../utils/cleanupRoute";

const readStatus = () => window.electronAPI.getLocalCleanupStatus();

export default function LocalCleanupSettings({
  setup,
  instructions = "",
  inSetupWindow = false,
}: {
  // In the first setup: nothing to remove, and a note that the user can start already.
  setup?: { speechReady: boolean };
  // The saved custom instructions.
  instructions?: string;
  // In the setup window: nothing to remove, and Logs is out of reach.
  inSetupWindow?: boolean;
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

  const errorText = t(inSetupWindow ? "common.error" : "common.errorSeeLogs");
  const title = setup ? t("localCleanup.title") : "Qwen 3.5";
  if (!status) {
    return failed ? (
      <ModelRow title={title} status={errorText} badge={setup ? undefined : null} />
    ) : null;
  }
  // Nothing to do here on a computer that can't run it, unless there are files to remove.
  if (!setup && status.unsupported === "gpu" && !installed) return null;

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

  const downloading = status.state === "downloading";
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
    // In Settings, the row of Luna says that it takes over.
    message = t(`localCleanup.${key}${setup && signedIn ? "SignedIn" : ""}`);
  } else if (stopped) {
    message = t(`localSpeech.downloadStopped${inSetupWindow ? "Short" : ""}`);
    action = t("common.tryAgain");
  } else if (!installed) {
    message = t("localCleanup.missing");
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
      description={setup ? t("localCleanup.description") : undefined}
      badge={setup ? undefined : null}
      status={failed ? errorText : message}
      percent={downloading || stopped ? percent : undefined}
      note={
        error
          ? errorText
          : setup?.speechReady && (downloading || (installed && !ready && !status.runtimeError))
            ? t("appSetup.canStart")
            : undefined
      }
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
      {!setup && !inSetupWindow && (installed || downloading || stopped) && (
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
