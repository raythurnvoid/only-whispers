import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useModelStatus } from "../../hooks/useModelStatus";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import ModelRow from "./ModelRow";

const readStatus = () => window.electronAPI.getLocalCleanupStatus();

export default function LocalCleanupSettings({
  setup,
  onReadyChange,
}: {
  // In the first setup: nothing to remove, and a note that the user can start already.
  setup?: { speechReady: boolean };
  onReadyChange?: (ready: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const { status, setStatus, failed } = useModelStatus(readStatus, "local-cleanup");
  const [pending, setPending] = useState<"download" | "remove" | null>(null);
  const [error, setError] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  const installed = status?.state === "ready";
  const ready = installed && !status.runtimeError && !!status.device;
  useEffect(() => {
    onReadyChange?.(ready);
  }, [onReadyChange, ready]);

  useEffect(() => {
    void window.electronAPI.chatgptStatus().then((current) => setSignedIn(current.signedIn));
    return window.electronAPI.onChatGPTStatusChanged?.((current) => setSignedIn(current.signedIn));
  }, []);

  if (!status) {
    return failed ? (
      <ModelRow title={t("localCleanup.title")} status={t("common.errorSeeLogs")} />
    ) : null;
  }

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
  } else if (stopped) {
    message = t("localSpeech.downloadStopped");
    action = t("common.tryAgain");
  } else if (!installed) {
    message = t("localCleanup.missing");
    action = t("localCleanup.download", { size: size.format(status.totalBytes / 1e9) });
  } else if (status.retrying && status.problem !== "memory") {
    message = t(signedIn ? "localCleanup.restartingSignedIn" : "localCleanup.restarting");
  } else if (status.runtimeError) {
    message = t(status.problem === "memory" ? "localSpeech.lowMemory" : "localCleanup.failed");
    action = t("common.tryAgain");
  } else {
    message = t(ready ? "localSpeech.ready" : "localSpeech.starting");
  }

  return (
    <ModelRow
      title={t("localCleanup.title")}
      description={t("localCleanup.description")}
      status={failed ? t("common.errorSeeLogs") : message}
      percent={downloading || stopped ? percent : undefined}
      note={
        error
          ? t("common.errorSeeLogs")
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
      {!setup && (installed || downloading || stopped) && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending === "remove"}
          onClick={() => void change("remove")}
        >
          {installed
            ? t("localCleanup.remove", { size: size.format(status.installedBytes / 1e9) })
            : t("common.remove")}
        </Button>
      )}
    </ModelRow>
  );
}
