import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useModelStatus } from "../../hooks/useModelStatus";
import { Button } from "../ui/button";
import ModelRow from "./ModelRow";
import type { LocalSpeechProvider } from "../../types/electron";

const readStatus = () => window.electronAPI.getLocalModelStatus();

const NAMES: Record<LocalSpeechProvider, string> = { kiita: "Kiita", parakeet: "Parakeet" };

export default function LocalSpeechModel({
  setup = false,
  backup = false,
  inSetupWindow = false,
  onReadyChange,
}: {
  setup?: boolean;
  // Voxtral writes the text first.
  backup?: boolean;
  // In the setup window: no badge, and Logs is out of reach.
  inSetupWindow?: boolean;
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
  let badge = null;
  if (failed) {
    message = t(inSetupWindow ? "common.error" : "common.errorSeeLogs");
  } else if (!status) {
    message = t("common.loading");
  } else if (status.state === "downloading") {
    message = t(status.usable ? "localSpeech.updating" : "localSpeech.downloading", {
      percent: status.percent,
    });
  } else if (status.state === "ready" || (status.state === "starting" && status.usable)) {
    if (setup) message = t("localSpeech.ready");
    else message = t(`settingsPage.aiModels.${backup ? "onThisComputerBackup" : "onThisComputer"}`);
  } else if (status.state === "starting" || status.state === "missing") {
    // Missing: the app starts the download by itself.
    message = t("localSpeech.starting");
  } else {
    // No button in Settings when the next dictation starts it again. A stopped
    // download keeps it, so nobody has to dictate to download.
    canRetry = setup || !status.retries || status.problem === "download";
    if (status.usable) message = t("localSpeech.updateStopped");
    else if (status.problem === "memory") message = t("localSpeech.lowMemory");
    else if (status.problem === "runtime") message = t("localSpeech.failed");
    else message = t(`localSpeech.downloadStopped${inSetupWindow ? "Short" : ""}`);
  }

  if (status && !failed && !inSetupWindow) {
    if (ready) badge = { label: backup ? "backup" : "inUse", active: !backup };
    else badge = { label: status.state === "error" ? "off" : "notReady" };
    badge.label = t(`settingsPage.aiModels.badges.${badge.label}`);
  }

  return (
    <ModelRow
      title={setup || !status ? t("localSpeech.title") : NAMES[status.provider]}
      description={setup ? t("localSpeech.description") : undefined}
      badge={setup ? undefined : badge}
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
