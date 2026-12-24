import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import ModelRow from "./settings/ModelRow";
import { Button } from "./ui/button";

/** Sign in with ChatGPT, so OpenAI cleanup runs on the user's ChatGPT plan. */
export default function ChatGPTSignIn({
  setup = false,
}: {
  // In the first setup: a status only when it says something new, and no Sign out.
  setup?: boolean;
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
  let message = setup ? undefined : t("reasoning.chatgpt.cleansAll");
  if (error) message = error;
  else if (status.signedIn)
    message = setup
      ? t("reasoning.chatgpt.signedInAs", { email: status.email })
      : ["ChatGPT", status.email].filter(Boolean).join(" · ");
  else if (status.expired) message = t("reasoning.chatgpt.expiredShort");

  return (
    <ModelRow title="GPT-6 Luna" status={message} setup={setup}>
      {status.signedIn && !setup && (
        <Button variant="outline" size="sm" onClick={signOut}>
          {t("reasoning.chatgpt.signOut")}
        </Button>
      )}
      {!status.signedIn && (
        <Button
          variant="outline"
          size="sm"
          // The text while the browser is open is long.
          className="h-auto min-h-8 shrink py-1 whitespace-normal"
          onClick={signIn}
          disabled={busy}
        >
          {t(busy ? "reasoning.chatgpt.signingIn" : "reasoning.chatgpt.signInWithChatGPT")}
        </Button>
      )}
    </ModelRow>
  );
}
