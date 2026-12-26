// A held key re-fires globalShortcut on every autorepeat (macOS: first after
// 225–375ms, then every 30–90ms) and never reports the release. Fires inside
// the window of the previous fire are repeats and renew the window, so one
// hold is one press however long it lasts.
const HOTKEY_REPEAT_WINDOW_MS = 600;
// On KDE the first repeat comes after 600–700ms, the next ones every 40ms. KDE's release does not
// help here: on X11 a wrong one can come 60ms after the press.
const KDE_FIRST_REPEAT_WINDOW_MS = 800;

function createHotkeyRepeatGate(now = () => performance.now()) {
  let lastFireAt = -Infinity;
  let windowMs = HOTKEY_REPEAT_WINDOW_MS;
  return (isKDE = false) => {
    const firedAt = now();
    const isRepeat = firedAt - lastFireAt < windowMs;
    lastFireAt = firedAt;
    windowMs = isKDE && !isRepeat ? KDE_FIRST_REPEAT_WINDOW_MS : HOTKEY_REPEAT_WINDOW_MS;
    return !isRepeat;
  };
}

module.exports = { createHotkeyRepeatGate };
