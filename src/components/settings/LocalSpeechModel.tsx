import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useModelStatus } from "../../hooks/useModelStatus";
import { Button } from "../ui/button";
import ModelRow from "./ModelRow";

const readStatus = () => window.electronAPI.getLocalModelStatus();

export default function LocalSpeechModel({
  onReadyChange,
}: {
  onReadyChange?: (ready: boolean) => void;
}) {
  const { t } = useTranslation();
  const { status, failed } = useModelStatus(readStatus, "local-model");
  const ready = status?.state === "ready" || !!status?.usable;

  useEffect(() => {
    onReadyChange?.(ready);
  }, [onReadyChange, ready]);

  let message;
  let canRetry = false;
  if (failed) {
    message = t("common.errorSeeLogs");
  } else if (!status) {
    message = t("common.loading");
  } else if (status.state === "downloading") {
    message = t(status.usable ? "localSpeech.updating" : "localSpeech.downloading", {
      percent: status.percent,
    });
  } else if (status.state === "ready" || (status.state === "starting" && status.usable)) {
    message = t("localSpeech.ready");
  } else if (status.state === "starting" || status.state === "missing") {
    // Missing: the app starts the download by itself.
    message = t("localSpeech.starting");
  } else {
    canRetry = true;
    if (status.usable) message = t("localSpeech.updateStopped");
    else if (status.problem === "memory") message = t("localSpeech.lowMemory");
    else if (status.problem === "runtime") message = t("localSpeech.failed");
    else message = t("localSpeech.downloadStopped");
  }

  return (
    <ModelRow
      title={t("localSpeech.title")}
      description={t("localSpeech.description")}
      status={message}
      percent={status?.state === "downloading" ? status.percent : undefined}
    >
      {canRetry && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          // The status line shows a failure. The main process logs its reason.
          onClick={() => void window.electronAPI.downloadLocalModel().catch(() => {})}
        >
          {t("common.tryAgain")}
        </Button>
      )}
    </ModelRow>
  );
}
