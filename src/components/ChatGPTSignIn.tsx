import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import ModelRow from "./settings/ModelRow";
import { cleanupModeFor } from "../utils/cleanupRoute";
import { Button } from "./ui/button";

/** Sign in with ChatGPT, so OpenAI cleanup runs on the user's ChatGPT plan. */
export default function ChatGPTSignIn({
  setup = false,
  localReady = false,
  instructions = "",
}: {
  setup?: boolean;
  // Local cleanup is ready.
  localReady?: boolean;
  // The saved custom instructions.
  instructions?: string;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<{ signedIn: boolean; email: string; expired?: boolean }>({
    signedIn: false,
    email: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    window.electronAPI.chatgptStatus().then(setStatus);
    // The sign-in can stop working while Settings is open.
    return window.electronAPI.onChatGPTStatusChanged?.(setStatus);
  }, []);

  const signIn = async () => {
    setBusy(true);
    setError("");
    const result = await window.electronAPI.chatgptSignIn();
    setBusy(false);
    if ("error" in result) setError(result.error);
    else setStatus(result);
  };

  const signOut = async () => {
    await window.electronAPI.chatgptSignOut();
    setStatus({ signedIn: false, email: "" });
  };

  // Before the sign-in: what it is for, and what ChatGPT gets to see.
  const longOnly = localReady && !instructions;
  const purpose = t(longOnly ? "reasoning.chatgpt.cleansLong" : "reasoning.chatgpt.cleansAll");
  let message = setup ? t("reasoning.chatgpt.signedOut") : purpose;
  if (error) message = error;
  else if (status.signedIn)
    message = setup
      ? t("reasoning.chatgpt.signedInAs", { email: status.email })
      : ["ChatGPT", status.email].filter(Boolean).join(" · ");
  else if (status.expired)
    message = t(setup ? "reasoning.chatgpt.expired" : "reasoning.chatgpt.expiredShort");

  const mode = cleanupModeFor(localReady, status.signedIn, instructions);
  let badge = status.expired ? "off" : "optional";
  if (mode === "luna-only") badge = "all";
  else if (mode === "local-and-luna") badge = "long";

  return (
    <ModelRow
      title={setup ? t("appSetup.chatgptOptional") : "GPT-6 Luna"}
      description={setup && !status.signedIn ? purpose : undefined}
      status={message}
      badge={
        setup
          ? undefined
          : { label: t(`settingsPage.aiModels.badges.${badge}`), active: status.signedIn }
      }
    >
      {status.signedIn ? (
        <Button variant="outline" size="sm" onClick={signOut}>
          {t("reasoning.chatgpt.signOut")}
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          // The text while the browser is open is long.
          className={setup ? undefined : "h-auto min-h-8 shrink py-1 whitespace-normal"}
          onClick={signIn}
          disabled={busy}
        >
          {busy
            ? t("reasoning.chatgpt.signingIn")
            : t(setup ? "reasoning.chatgpt.signIn" : "reasoning.chatgpt.signInWithChatGPT")}
        </Button>
      )}
    </ModelRow>
  );
}
