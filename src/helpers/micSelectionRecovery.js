// Chromium's "default" pseudo-device is a follow-the-OS-default selection, not a pin.
export function followsSystemDefaultMic({ microphoneSelectionMode, selectedMicDeviceId }) {
  if (microphoneSelectionMode) return microphoneSelectionMode === "system";
  return !selectedMicDeviceId || selectedMicDeviceId === "default";
}
