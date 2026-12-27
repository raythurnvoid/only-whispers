import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  PhoneDictationState,
  PhoneImportApproval,
  PhoneNearState,
} from "../../types/electron";
import { Button } from "../ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";

// "Codes match" waits a second: other digits can come just when the user clicks.
const LOOK_MS = 1000;

// The key is the digits, so new digits start again.
function PhoneDigits({ digits }: { digits: string }) {
  const { t } = useTranslation();
  const [isReady, setIsReady] = useState(false);
  const [isConfirmed, setIsConfirmed] = useState(false);
  const buttons = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // The QR code stays above the digits and can fill the window.
    buttons.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(() => setIsReady(true), LOOK_MS);
    return () => clearTimeout(timer);
  }, []);

  const answer = (isEqual: boolean) => {
    setIsConfirmed(isEqual);
    void window.electronAPI.answerPhoneDigits(digits, isEqual);
  };

  return (
    <>
      <p className="text-base font-medium text-foreground" aria-live="polite">
        {t(isConfirmed ? "phone.near.waiting" : "phone.near.compare")}
      </p>
      <p className="font-mono text-4xl font-semibold tracking-wider text-foreground">
        {digits.slice(0, 3)} {digits.slice(3)}
      </p>
      <div ref={buttons} className="flex flex-wrap justify-center gap-2">
        <Button variant="outline" size="sm" onClick={() => answer(false)}>
          {t("phone.near.different")}
        </Button>
        <Button size="sm" disabled={!isReady || isConfirmed} onClick={() => answer(true)}>
          {t("phone.near.equal")}
        </Button>
      </div>
    </>
  );
}

export default function PhoneSection() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<PhoneDictationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ image: string; until: number } | null>(null);
  const [near, setNear] = useState<PhoneNearState>(null);
  const [isNearOff, setIsNearOff] = useState(false);
  const [isOld, setIsOld] = useState(false);
  const [isUnsaved, setIsUnsaved] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [approval, setApproval] = useState<PhoneImportApproval | null>(null);
  // False when the user has left the page or closed the window.
  const isOpen = useRef(false);
  const phones = state?.phones ?? [];
  // The newest phone is the last one.
  const lastPaired = phones.at(-1)?.addedAt;
  const problem = state?.problem;
  const isBlocked = problem === "blocked";
  const isFirewall = isBlocked || problem === "firewall";
  const isOn = !!state?.enabled && (!problem || state.tailscaleOnly);

  useEffect(() => {
    let updated = false;
    const stop = window.electronAPI.onPhoneDictationChanged?.((value) => {
      updated = true;
      setState(value);
    });
    void window.electronAPI.getPhoneDictation().then((value) => {
      if (!updated) setState(value);
    });
    return stop;
  }, []);

  useEffect(() => {
    let updated = false;
    const stop = window.electronAPI.onPhoneImportChanged((value) => {
      updated = true;
      setApproval(value);
    });
    void window.electronAPI.getPhoneImport().then((value) => {
      if (!updated) setApproval(value);
    });
    return stop;
  }, []);

  useEffect(() => {
    if (!approval) return;
    const timer = setTimeout(() => setApproval(null), approval.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [approval]);

  useEffect(
    () =>
      window.electronAPI.onPhoneNearChanged?.((next) => {
        // It must not take the place of a result that the user still has to read.
        if (next?.isOff) setIsNearOff(true);
        else setNear(next);
      }),
    []
  );
  useEffect(() => {
    const leave = () => {
      isOpen.current = false;
      setCode(null);
      setRemoving(null);
    };
    const stopListening = window.electronAPI.onControlPanelHidden?.(leave);
    return () => {
      leave();
      stopListening?.();
    };
  }, []);

  // The code stops working when it is not on the screen.
  const isPairing = isOn && !state?.tailscaleOnly && code !== null;
  useEffect(() => {
    if (!isPairing) return;
    return () => {
      setCode(null);
      void window.electronAPI.stopPhonePairing();
    };
    // It works only once, so it also goes when a phone has used it.
  }, [isPairing, lastPaired]);

  useEffect(() => {
    if (!code) return;
    setIsOld(false);
    const timer = setTimeout(() => setIsOld(true), code.until - Date.now());
    return () => clearTimeout(timer);
  }, [code]);

  const change = async (work: Promise<unknown>) => {
    setBusy(true);
    // With a full disk the change works only until the next start.
    await work.then(
      () => setIsUnsaved(false),
      () => setIsUnsaved(true)
    );
    setBusy(false);
  };
  const showCode = async () => {
    isOpen.current = true;
    setNear(null);
    setIsNearOff(false);
    const next = await window.electronAPI.startPhonePairing();
    // The code can need some seconds.
    if (isOpen.current) setCode(next);
    else void window.electronAPI.stopPhonePairing();
  };

  const cancel = () => {
    setCode(null);
    setNear(null);
  };

  const answerImport = (allow: boolean) => {
    if (!approval || approval.expiresAt <= Date.now()) return;
    setApproval(null);
    void change(window.electronAPI.answerPhoneImport(approval.id, allow));
  };

  return (
    <section>
      <div className="mb-3">
        <h3 className="text-xs font-semibold text-foreground tracking-tight">
          {t("settingsModal.sections.phone.label")}
        </h3>
      </div>

      <SettingsPanel>
        {isOn && approval && (
          <SettingsPanelRow key={approval.id} className="space-y-2">
            <p className="text-sm font-medium text-foreground break-words">
              {t("phone.import.title")} · <bdi>{approval.name}</bdi>
            </p>
            <p className="text-sm text-muted-foreground">
              {t(approval.byteLength === undefined ? "phone.import.unknown" : "phone.import.size", {
                bytes: BigInt(approval.byteLength ?? approval.budget).toLocaleString(i18n.language),
              })}{" "}
              {t("phone.import.notice")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => answerImport(false)}
              >
                {t("phone.import.decline")}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => answerImport(true)}>
                {t("phone.import.allow")}
              </Button>
            </div>
          </SettingsPanelRow>
        )}
        <SettingsPanelRow>
          <SettingsRow label={t("phone.turnOn")}>
            <Toggle
              checked={!!state?.enabled}
              onChange={(enabled) =>
                void change(window.electronAPI.setPhoneDictationEnabled(enabled))
              }
              disabled={!state || busy}
              ariaLabel={t("phone.turnOn")}
            />
          </SettingsRow>
          {state?.accessWarning && (
            <p role="alert" className="mt-1 text-sm text-destructive">
              {t("phone.unsaved")}
            </p>
          )}
          {((problem && !isFirewall) || (isUnsaved && !state?.accessWarning)) && (
            <p role="alert" className="mt-1 text-xs text-destructive">
              {t(problem === "ports" ? "phone.portsBusy" : "common.errorSeeLogs")}
            </p>
          )}
        </SettingsPanelRow>
        {isFirewall && (
          <SettingsPanelRow>
            <SettingsRow
              label={t(isBlocked ? "phone.blocked" : "phone.firewall")}
              description={
                state?.tailscaleOnly
                  ? t("phone.tailscaleOnly")
                  : t(isBlocked ? "phone.blockedDescription" : "phone.firewallDescription")
              }
            >
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void change(
                    isBlocked
                      ? window.electronAPI.setPhoneDictationEnabled(true)
                      : window.electronAPI.allowPhoneInFirewall()
                  )
                }
              >
                {t(isBlocked ? "common.tryAgain" : "phone.allow")}
              </Button>
            </SettingsRow>
          </SettingsPanelRow>
        )}
        {isOn && (
          <SettingsPanelRow>
            <SettingsRow
              label={t("phone.phones")}
              description={!code && phones.length === 0 && t("phone.none")}
            >
              <Button
                variant={code ? "outline" : "default"}
                size="sm"
                disabled={state?.tailscaleOnly}
                onClick={() => (code ? cancel() : void showCode())}
              >
                {t(code ? "common.cancel" : "phone.pair")}
              </Button>
            </SettingsRow>
            {(code || near?.digits) && (
              <div className="mt-3 text-center">
                {(!isOld || near?.digits) && (
                  <p className="mb-3 text-sm text-muted-foreground">{t("phone.pairEffect")}</p>
                )}
                <div className="flex flex-wrap items-center justify-center gap-4">
                  {code && !isOld && (
                    <div className="flex flex-col items-center gap-2">
                      <img src={code.image} alt={t("phone.scan")} width={220} height={220} />
                      {!near?.digits && !near?.result && (
                        <p className="text-sm text-foreground">
                          {t(isNearOff ? "phone.near.off" : "phone.scan")}
                        </p>
                      )}
                    </div>
                  )}
                  {/* Keep the QR code usable during a comparison and allow a late mismatch. */}
                  {near?.digits && (
                    <div className="flex max-w-xs flex-col items-center gap-3">
                      <PhoneDigits key={near.digits} digits={near.digits} />
                    </div>
                  )}
                </div>
                {code && isOld && !near?.digits && (
                  <>
                    <p className="text-sm text-muted-foreground">{t("phone.codeOld")}</p>
                    <Button size="sm" onClick={() => void showCode()}>
                      {t("phone.newCode")}
                    </Button>
                  </>
                )}
              </div>
            )}
            {near?.result && (!isOld || !code) && (
              <p role="alert" className="mt-3 text-center text-sm text-foreground">
                {t(`phone.near.${isNearOff && code ? "off" : near.result}`)}
              </p>
            )}
          </SettingsPanelRow>
        )}
        {phones.map((phone) => (
          <SettingsPanelRow key={phone.generation} className="break-words">
            <SettingsRow
              label={
                removing === phone.generation ? t("phone.remove", { name: phone.name }) : phone.name
              }
              description={
                phone.pending
                  ? t("phone.near.waiting")
                  : t("phone.added", {
                      date: new Date(phone.addedAt).toLocaleDateString(i18n.language),
                    })
              }
            >
              {removing === phone.generation ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="destructive"
                    size="sm"
                    aria-label={t("phone.remove", { name: phone.name })}
                    disabled={busy}
                    onClick={() => {
                      setRemoving(null);
                      void change(window.electronAPI.removePhone(phone.id, phone.generation));
                    }}
                  >
                    {t("common.remove")}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setRemoving(null)}>
                    {t("common.cancel")}
                  </Button>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t("phone.remove", { name: phone.name })}
                  disabled={busy}
                  onClick={() => setRemoving(phone.generation)}
                >
                  {t("common.remove")}
                </Button>
              )}
            </SettingsRow>
          </SettingsPanelRow>
        ))}
      </SettingsPanel>
    </section>
  );
}
