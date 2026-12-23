import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import ModelRow from "./settings/ModelRow";
import { Button } from "./ui/button";

/** Sign in with ChatGPT, so OpenAI cleanup runs on the user's ChatGPT plan. */
export default function ChatGPTSignIn({
  title,
  longOnly = false,
}: {
  title: string;
  // Local cleanup takes the short dictations.
  longOnly?: boolean;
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

  let message = t("reasoning.chatgpt.signedOut");
  if (error) message = error;
  else if (status.signedIn) message = t("reasoning.chatgpt.signedInAs", { email: status.email });
  else if (status.expired) message = t("reasoning.chatgpt.expired");

  return (
    <ModelRow
      title={title}
      // Before the sign-in: what it is for, and what ChatGPT gets to see.
      description={
        status.signedIn
          ? undefined
          : t(longOnly ? "reasoning.chatgpt.cleansLong" : "reasoning.chatgpt.cleansAll")
      }
      status={message}
    >
      {status.signedIn ? (
        <Button variant="outline" size="sm" onClick={signOut}>
          {t("reasoning.chatgpt.signOut")}
        </Button>
      ) : (
        <Button variant="outline" size="sm" onClick={signIn} disabled={busy}>
          {busy ? t("reasoning.chatgpt.signingIn") : t("reasoning.chatgpt.signIn")}
        </Button>
      )}
    </ModelRow>
  );
}
