# only-whispers Technical Reference for AI Assistants

This document provides comprehensive technical details about the only-whispers project architecture for AI assistants working on the codebase.

## Response Style

Keep responses focused, brief, and concise. Keep disclaimers and caveats short, and spend most of the response on the main answer. When asked to explain something, give a high-level summary unless an in-depth explanation is specifically requested.

## Development process

- Follow [AGENTS.md](AGENTS.md) for branches, pushes, and pull requests. Never push to `upstream`.
- No commit message format. Write a short, simple message.
- Tests on every system: the Test workflow (`.github/workflows/test.yml`) builds the native helpers and runs `pnpm test` on Linux, macOS and Windows, plus lint, type check and translations. It runs on every push to `main` and on every PR. Many tests run on one system only, and this PC can't run the Linux or macOS ones (WSL can't use the Windows `node_modules`).
  - After pushing to `main`, find the test run with `gh run list --workflow test.yml --commit <sha>`, then check it with `gh run watch <id> --exit-status`. Read failed logs with `gh run view <id> --log-failed`.
  - `windowsPasteWindow.test.js` takes the focus and types, so it runs only in its own step of the workflow (`REAL_PASTE_TEST`), never on a PC that someone uses
  - In CI a native helper that doesn't compile fails the job (`CI` is set), instead of falling back to a downloaded binary. `windows-fast-paste` still downloads first, and compiles when the release is too old (`CAPABILITIES` in its scripts); its own workflow (`build-windows-fast-paste.yml`) compiles it on PRs and on `main`
  - Locally, `pnpm test` skips the database tests, since better-sqlite3 is built for Electron. CI builds it for Node and sets `REQUIRE_DB_TESTS=1`, so a skip fails there (`test/helpers/harness/db.js`; database tests must use its `createDb`). To run a database test file here, use Electron's Node from Git Bash: `ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe --test <file>`
  - Compare sounds and files with `assert.ok(a.equals(b), "...")`, never with `assert.equal` or `deepEqual`. When such a check fails, Node writes a diff with one line per byte, and the memory for it grows with the square of the size. One failing check on 64,000 bytes took 87 GB, and other programs on the PC failed. The same happens with an element of a page, since React hangs its whole tree on it: check `querySelectorAll(...).length`
- When a finished and reviewed change is on `main` and its Test run is green on Windows, macOS and Linux, follow the release instructions below. Check private build compatibility before any rollout. Never release half-done work. Local builds are unsigned: `pnpm run prebuild:win`, `pnpm run build:renderer`, then `pnpm exec electron-builder --win --config electron-builder.unsigned-win.json`. For day-to-day checks run the app in dev mode (`pnpm dev`) instead of building.
- Release builds run in `.github/workflows/release.yml`. Follow [Windows release instructions](docs/windows-updates.md) to sign and publish from the trusted Windows publisher.
- The app checks GitHub Releases 3 seconds after launch and every 4 hours. It downloads in the background and installs on quit. The control panel offers a restart. Checks continue after a download. A newer release takes back the offer of the older one, whose file electron-updater deletes on Windows and Linux. A click on install checks once more first, waits for a newer download and for a running dictation, and uses the downloaded version if the check fails or takes over 10 s. Then it stops Kiita, Gemma and the other programs as on a normal quit, for at most 8 s, since the installer kills the app in the middle of their work. No new dictation starts in that time. Keep electron-updater at 6.8.12 or later: before it, a release that came out before the last one was installed was downloaded twice.
  - Windows checks the signature in `latest.yml` and the installer bytes with `src/helpers/windowsUpdater.js`. The executable has no Authenticode signature.
  - macOS: signed with a free self-signed certificate ("Only Whispers Code Signing", made 2026-10-25, valid 20 years), not notarized, so users click "Open Anyway" once. The `.p12` and its password are the `MACOS_CERT_P12_BASE64` and `MACOS_CERT_PASSWORD` secrets; the user keeps a copy in their password manager. The public certificate is `.github/macos-codesign-cert.pem`, which the runner trusts for code signing. Never change the certificate or the `appId`: Squirrel.Mac installs an update only when its designated requirement matches the running app, and macOS keeps the Microphone and Accessibility permissions only then. The job compares it to `.github/macos-designated-requirement.txt` and fails on any change. A local Mac build without the certificate: `-c.mac.identity=-` (ad-hoc, cannot update).
- Website: `website/` is the static landing page at `only-whispers.bonobo-senate.com`, a Cloudflare Worker with static assets (`website/wrangler.jsonc`). A push to `main` that changes `website/` deploys it (`.github/workflows/deploy-website.yml`, which needs a Cloudflare API token and the account id in the repo settings). The token expires every 7 days, so rotate it: the `setup-website-deploy` skill (`.claude/skills/`, committed with `git add -f`, since `.gitignore` keeps other agent skills local) sets the token, secret and variable up again. By hand: `vp env exec pnpm dlx wrangler deploy` from `website/`.
- Use pnpm only (never npm, npx or bun). Run Node tools through Vite Plus: `vp env exec pnpm ...`. Never run pnpm (also not `pnpm exec`, `run` or `dlx`) in a worktree whose `node_modules` is a link, since pnpm can empty the folder behind it. Start the tools there directly with node. If it happened, run one full install in the main folder with `--frozen-lockfile`, under this PC's lock for heavy jobs.

## Project Overview

only-whispers is an Electron desktop dictation app for Windows, macOS and Linux. Hold the hotkey (Ctrl+Win by default on Windows and Linux), speak, and the cleaned-up text is pasted into the focused app. Speech-to-text runs on this computer: Kiita on Windows x64 with an NVIDIA GPU, Parakeet elsewhere. Adding a Mistral API key enables live Voxtral transcription. Cleanup uses OpenAI Luna through the user's ChatGPT plan; the sign-in is optional, and without it Luna is never used. Gemma can clean up locally or take over when Luna fails. If both fail, the app pastes the raw transcript.

### Hidden in this release

These features are still in the code, but their UI is hidden in this release. They are kept so they can come back later. Do not describe them as live features.

- The voice assistant: the assistant panel and chat (`AssistantPanel.tsx`, `src/components/chat/`), its tools, the `voiceAgent` hotkey slot and the "Hey [AgentName]" wake word. `resolveReasoningRoute` in `audioManager.js` always passes `agentInvoked: false`, and `main.js` does not register a saved `voiceAgent` hotkey at startup (sections 6 and 15)
- Screen context (section 15), Tone & Style (section 16), media pause while dictating (`pauseMediaOnDictation`, no toggle), email drafts and the macOS permission guide
- Snippets (`SnippetsView.tsx` is not mounted), `ui/PromptStudio.tsx`, and `settings/DictationAgentSettings.tsx`, `settings/ChatAgentSettings.tsx` and `settings/ToneStyleSection.tsx` (nothing imports them)

## Architecture Overview

### Core Technologies

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, Vite
- **Desktop Framework**: Electron 41 with context isolation
- **Database**: better-sqlite3 for local transcription history
- **UI Components**: shadcn/ui with Radix primitives
- **Speech Processing**: local Kiita (NVIDIA) or Parakeet, or the optional Mistral Voxtral API
- **Audio Processing**: FFmpeg (bundled via ffmpeg-static)
- **Node.js**: 24, set in two places: CI reads `.nvmrc`, and Vite Plus reads `engines.node` in `package.json`. Change both together

### Key Architectural Decisions

1. **Dual Window Architecture**:
   - Main Window: Minimal overlay for dictation (always on top)
   - Control Panel: Full settings interface (normal window)
   - Both use same React codebase with URL-based routing

2. **Process Separation**:
   - Main Process: Electron main, IPC handlers, database operations
   - Renderer Process: React app with context isolation
   - Preload Script: Secure bridge between processes

3. **Audio Pipeline**:
   - MediaRecorder API → Blob → ArrayBuffer → IPC → speech-to-text → cleanup → paste
   - Automatic cleanup of temporary files after processing

## File Structure and Responsibilities

### Main Process Files

- **main.js**: Application entry point, initializes all managers
- **preload.js**: Exposes safe IPC methods to renderer via window.api

### Native Resources (resources/)

- **windows-key-listener.c**: Windows low-level keyboard hook (Push-to-Talk)
- **windows-fast-paste.c**: Windows paste helper; `--detect-only` also reports the target window (used by Tone & Style)
- **windows-text-monitor.c**: Windows text-field monitor. All three text monitors also read the text around the cursor (see Field context)
- **linux-key-listener.c**, **linux-fast-paste.c**, **linux-text-monitor.c**: Linux key listener, paste helper and text-field monitor
- **macos-globe-listener.swift**, **macos-fast-paste.swift**, **macos-text-monitor.swift**, **macos-mic-listener.swift**, **macos-media-remote.swift**: macOS Globe/Fn key listener, paste helper, text monitor, mic listener and media control
- **macos-window-bounds.swift**: Swift source for the System Settings window reporter used by the macOS permission guide (hidden). Prints the dialog's bounds, whether a sheet or authorization prompt is in front, which app owns the front window (`settings` / `self` / `other`, attributed by process because window owner names are localized) and whether System Settings is running. CoreGraphics window list only, so it needs neither Accessibility nor Screen Recording
- **mediaremote-adapter/**: vendored macOS media control adapter, used by `mediaPlayer.js`
- **bin/**: compiled or downloaded native binaries (nircmd, key listeners, paste helpers, text monitors)

### Helper Modules (src/helpers/)

- **audioManager.js**: Handles audio device management
- **clipboard.js**: Cross-platform clipboard operations
  - macOS: AppleScript-based paste with accessibility permission check
  - Windows: native windows-fast-paste, then PowerShell SendKeys (nircmd.exe is used only if present; builds no longer ship it, since it is closed source)
  - All platforms: a dictation pastes into what has focus at paste time, never the window or app from record start (macOS no longer re-activates it). Before pasting, `selectionManager.isFocusWritable()` asks the text monitor (`--probe-editable`/`--editable-target` with `--allow-selection`, since a selection in the field is fine) whether the focus is a writable text field, and checks whether it is a terminal. Neither → no paste (`reason: "no-text-field"`): the text stays in the history and goes to the clipboard
    - The pasted text stays on the clipboard, also after paste-last. The old content never comes back, and there is no setting (the user's choice). On Linux this includes the primary selection (middle click). It is the text as pasted, so it can have an added space, start with a small letter or miss its final period. Don't write a clean copy after the paste: a synced phone would get a second copy. The next paste or clipboard write from main waits 0.5 s after a paste (Linux 1.2 s), so the app reads the right text. Copy in the history writes at once. Only a selection read (`selectionManager.js`) puts the user's clipboard back. The paste code can still restore (`restoreClipboard`), but every caller passes false
    - The optional paste-last hotkey (`pasteLast` slot, Settings → Hotkeys, no default) pastes the newest completed history item into the focus through the same `paste-text` check: main sends `paste-last-transcript` to the pill window, and `useAudioRecording` reads the history and calls `safePaste`. It is ignored while a dictation runs or pastes, and while the press before it pastes. Without a text field the text only goes to the clipboard, as after a dictation. Show no message for this, for both: the user said no
    - Windows: the paste helper marks every key it sends (`OWN_KEY_MARK`), and the key listener skips only keys with that mark, so a paste can't cut or lock a recording that just started. The number must be the same in both C files. The PowerShell way has no mark
    - Windows (`--detect-only` for the terminal check) refuses a focus it can't confirm. Both helpers get 5 s (the user's choice; with 2 s a full PC once needed 2,029 ms and lost a paste), since a busy PC can make them slow. No answer in that time means no paste. When the field says yes within 2 s, the paste waits only until then for the text around the cursor and goes on without it. `paste-text` runs one paste at a time, its check too, so a slow check can't put a text after a newer one. The user can change the window during the check. So the app asks again when the field is in another window than the one in front. In a terminal it reads only the window again then, and also after a check of over 0.5 s. The window can also change after the check. So the app names the checked window to the paste helper (`--only-window`), which looks again right before the keys. With another window in front it sends no key and ends with code 3, PowerShell doesn't paste either, and the text stays on the clipboard (`reason: "other-window"`, no message). An older helper ignores the option. The PowerShell way has no such check, and a change of the field inside the same window is not seen. Each refusal writes a warning to Logs with the program (a refused focus also with the answer and the times), never text or a window title
    - Windows: the paste helper has 5 s too. After that the app stops it and pastes no other way, since it may have sent the keys already and the text would be there twice. The text stays on the clipboard, and the error is only in Logs. PowerShell pastes only when the helper could not start or failed by itself
    - macOS: a paste that reaches its 3 s limit is not tried again, for the same reason. Not tested on a real Mac
    - Windows, Chromium windows (`Chrome_WidgetWin_1`: browsers, Slack, VS Code): the accessibility tree sleeps until someone asks the program for the first time, and in a background tab until the tab is shown. So that check finds no field, for example with paste-last in a browser that nobody asked since its start. After a first "no" there, `_focusWritable` asks again, window and focus, for up to 900 ms and inside the same 5 s. That is enough for almost every page up to about 6,000 elements. A very big page (12,000) needs about 3 s, so its first paste is still refused most of the time (10 of 12). A real "no field" in these windows is refused 1 to 1.6 s later than before. Don't stop earlier when the page looks awake: with the text field in an iframe, the outer page shows up first and looks like a page without a field. The times in the log count from the first check. Other windows are asked once, and terminals too after a normal check. A normal dictation asks the front window at its start, so the page is awake at the paste unless the window changed
    - macOS (frontmost app) and Linux (`_getLinuxTarget()` and its pid) refuse only a confirmed `NOT_EDITABLE`: an `UNKNOWN` or `NO_ELEMENT` answer (a dormant Chromium tree, an app without AT-SPI) or one slower than 800 ms still pastes. Not yet tested on a real Mac or Linux desktop
  - Linux: compositor-aware Wayland paste (Hyprland sendshortcut, wlroots wtype, GNOME/KDE portal keysyms) with native uinput/XTest and system-tool fallbacks. KDE's portal paste sends Shift+Insert to every window but Warp, which binds paste to Ctrl+Shift+V only: KWin resolves keysyms in the active layout only, so a Ctrl+V on a non-Latin layout arrives as Ctrl alone (#2055). The app runs on XWayland, which the compositor won't let read a native Wayland app's clipboard while a Wayland window is focused, so `_saveClipboard` falls back to `wl-paste --type text` when Electron reads nothing; otherwise the restore would wipe the user's clipboard. On KDE it also takes wl-paste's UTF-8 plain text whenever it differs from Electron's, since KWin can leave a stale X11 owner in place after a Wayland app copies, so a rich or image restore first writes the original's text (empty for an image) to Wayland, or the app's own transcript or selection sentinel left there would read as newer. A Wayland-only copy with no plain text (a screenshot copied in Spectacle) isn't saved, so a selection read replaces it with X11's older text
  - Linux: wlroots, Hyprland and niri (xwayland-satellite) hand XWayland's clipboard to a native Wayland app only while an X11 window has focus; Mutter, COSMIC and KWin 6.0.3+ do it themselves (KDE also writes the transcript and primary selection with `wl-copy`, and Settings asks for wl-clipboard there too, since `_saveClipboard` reads the Wayland clipboard there with `wl-paste`). There (`requiresWlCopy` in `linuxSession.js`; a leftover `SWAYSOCK` or Hyprland signature under another desktop doesn't count) the transcript reaches Wayland apps only through `wl-copy`, so `_pasteText` pastes only when wl-copy wrote both the Wayland clipboard (`_writeClipboardWayland`) and the primary selection that terminals paste on Shift+Insert (`_writePrimarySelection`). `wl-copy --primary` goes through data-control, which still takes a primary selection under niri `disable-primary` (checked on niri 26.04) and Hyprland `middle_click_paste = false` (its data-control code never reads that option). Otherwise it injects nothing and returns `reason: "wl-copy-missing"` (not installed) or `"wl-copy-failed"` (e.g. killed by its 200 ms timeout): the renderer logs the failure and tries to keep a clipboard copy, a selection edit reports `code: "wl_copy_missing"`/`"wl_copy_failed"`, and the paste-tools card and Settings → Wayland Paste Setup ask for wl-clipboard (#2621). There, a missing `wl-copy` is probed again rather than read from the 30 s command cache, so one installed after a held-back paste counts at once
  - Linux COSMIC: paste reads the focused app from cosmic-comp's `zcosmic_toplevel_info_v1` (`cosmicToplevel.js`, a minimal Wayland wire client, bound at version 1, which still sends app_id and state), never from xdotool, whose XWayland answer goes stale while a native Wayland window has focus. A known terminal is pasted through wtype (Ctrl+Shift+V; Shift+Insert for Konsole); everything else keeps uinput Shift+Insert, since COSMIC gives no PID to spot Electron apps hosting TUIs. Short terminal names (`st`) match whole words only, or every `com.system76.*` app id would read as a terminal
  - Linux: before any paste or selection-copy chord, `linux-fast-paste --capabilities --await-modifier-release <ms>` waits for physically held modifiers to be released (XKB state on X11, `EVIOCGKEY` on Wayland; `unknown` without `/dev/input` access pastes as before). A chord injected into held keys arrives as a different shortcut, and a virtual device cannot release another device's key (#2113). After 1.5 s with keys still held, the helper skips paste and returns `modifiers-held`. A blocked selection edit returns `modifiers_held`. The renderer logs the reason and tries to keep the text on the clipboard. `ydotoold`'s virtual keyboard is ignored, since an interrupted chord can leave its modifier down, and an unreadable key state is logged once per session. The wait runs before `pasteLinux` detects the target window, and a selection copy that had to wait looks the target up again, since focus can move while a key is held: a fresh capture then runs the command on its own (`focus_moved`), and a revalidated session declines as `target_changed`. On macOS and Windows a forced stop also skips paste, tries to copy the text and logs the reason. `useAudioRecording` keeps the pill in processing until the paste attempt settles (the audio manager settles before the paste starts), but never reports that to main, which drops dictation hotkeys while processing; a paste held back after the next dictation started leaves the transcript on the clipboard without a pill. The helper measures its wait on `CLOCK_MONOTONIC`, since the JS watchdog kills it at timeout + 1 s
- **appAudioMuter.js**: Mutes all other apps in Windows while a dictation records (`muteAppsOnDictation`, on by default), also while our meeting recorder Creeper records. The user decided this: no exceptions
- **audioStorage.js**: Saved recordings in `userData/audio` (`only-whispers-<date>-<time>-<id>.webm`). After a save, `compressAudio` re-encodes the recording in the background, one file at a time, to mono 32k Opus from 16 kHz audio (`convertToWebm` in `ffmpegUtils.js`, which uploads use too). That is about a quarter of the size of the recorded stereo Opus (about 130 kbps). Against Wispr Flow's text on 509 clips, Parakeet's word errors grew by 2.9% on the GPU and 3.9% on the CPU; 24k and lower grew by more than 5% on the CPU (measure-dictation-speed FINDINGS, 2026-12-18). It keeps the original if the result is not smaller, keeps the modified time (retention deletes by it), and stops ffmpeg after 5 minutes. At startup the manager removes `.tmp` files that a quit during compression can leave
- **database.js**: SQLite operations for transcription history
- **fieldContext.js**: Pure ESM (main and renderer): trims the text around the cursor, the English check, the prompt block and the paste fit (see Field context)
- **transcriptionRoute.ts**: Holds the cloud model default and upload limit. Dictation, retry and upload share the routing in `ipcHandlers.js`.
- **mistralRealtimeStreaming.js**: Mistral realtime transcription session; sends the custom dictionary as `context_bias`
- **chatgptAuth.js**: "Sign in with ChatGPT" (OAuth token sharing). The app writes an encrypted file next to `userData/secure-keys/CHATGPT_AUTH.enc`, then renames it into place. A failed read gives no token and is retried. Only a completed sign-in can replace a damaged file. Callers share one renewal and one warning on failure. Only OpenAI's six errors for an unusable refresh token end the login. The notice in the dictation window starts sign-in again with the same client, host and email hint and shows any error. Settings → AI Models has the same button. Sign-out clears local access and tries once to end the session at OpenAI (5 seconds). It saves `signedOut`, so the setup window knows that the user chose it (section 9). Never refresh the saved login from a script
- **debugLogger.js**: Debug logging system with file output
- **providerHttpErrors.js**: Pure ESM classifier for BYOK provider failures (transcription and AI models), shared by main (require(esm)) and renderer. `providerHttpError({ provider, status, body, headers, model, surface, selfHosted })` builds an Error carrying `code` (`PROVIDER_AUTH_FAILED`, `PROVIDER_QUOTA_EXHAUSTED`, …), `messageKey` (`providerErrors.*`), `messageParams`, `settingsTarget` (`speechToText`/`llms`, fixable errors only) and redacted `technicalDetails`; `asProviderError` classifies AI SDK, timeout and network errors and leaves already-keyed errors alone. Raw provider bodies never reach UI text. Rendered by `src/utils/describeProviderError.ts`
- **devServerManager.js**: Vite dev server integration
- **dockManager.js**: Single owner of the macOS Dock icon
  - The icon follows the control panel: it appears when the panel opens and goes away when the panel closes to the tray, so no other caller (in particular the dictation panel's hide path) can resurrect it
  - Every path that surfaces or hides the control panel reports that state explicitly: openers (tray, app menu, deep links, `activate`, second instance, first show) go through `windowManager.showControlPanel()`, hiding through `hideControlPanelToTray()`
  - `showControlPanel()` reports the Dock before restoring, showing and focusing the window: on an active app `dock.show()` activates the Dock and then re-activates the app, which macOS does not honour, so a window surfaced first is left behind the previously frontmost app
  - `showControlPanel()` calls `show()` even on an open panel, since on macOS that activates the app and `focus()` does not. A hidden panel is still shown
  - `app.dock.show()`/`hide()` run only when the requested state differs from `app.dock.isVisible()`, so reopening an already open panel never triggers that Dock hand-off
  - Never derive that state from the window's `show`/`hide` events: on macOS those are occlusion events, so they also fire when the panel is merely covered by another window, minimized, or on another Space, and the icon flickers as the user switches windows
  - Decision logic lives in `dockPolicy.js` (pure)
- **dragManager.js**: Moves the control panel by its titlebar on macOS (`useControlPanelWindowDrag`), where Electron ignores `-webkit-app-region: drag` on the transparent window. The dictation pill can't be dragged
- **environment.js**: Environment variable and OpenAI API management
- **hotkeyManager.js**: Global hotkey registration and management
  - Named hotkey slots: `dictation`, `pasteLast` (paste the newest transcript; `PASTE_LAST_KEY`, GNOME/Hyprland D-Bus method `PasteLast`), `voiceAgent` (voice assistant, hidden: not registered at startup) and `plugin:<plugin id>:<hotkey id>` (section 17)
  - Handles platform-specific defaults (GLOBE on macOS, Control+Super on Windows/Linux)
  - Auto-fallback to F8/F9 if default hotkey is unavailable
  - Notifies renderer via IPC when hotkey registration fails
  - Integrates with GnomeShortcutManager for GNOME Wayland support
  - Integrates with HyprlandShortcutManager for Hyprland Wayland support
  - Integrates with KDEShortcutManager for KDE Wayland support
- **gnomeShortcut.js**: GNOME Wayland global shortcut integration
  - Uses D-Bus service to receive hotkey toggle commands
  - Registers shortcuts via gsettings (visible in GNOME Settings → Keyboard → Shortcuts)
  - Converts Electron hotkey format to GNOME keysym format
  - Only active on Linux + Wayland + GNOME desktop
  - D-Bus transport: `@homebridge/dbus-native` (pure JavaScript, no native addons)
- **hyprlandShortcut.js**: Hyprland Wayland global shortcut integration
  - Uses D-Bus service to receive hotkey toggle commands (same `com.raythurnvoid.OnlyWhispers` service)
  - Registers shortcuts via `hyprctl keyword bind` (runtime keybinding)
  - Converts Electron hotkey format to Hyprland bind format (`MODS, key`)
  - Only active on Linux + Wayland + Hyprland (detected via `HYPRLAND_INSTANCE_SIGNATURE`)
  - D-Bus transport: `@homebridge/dbus-native` (pure JavaScript, no native addons)
- **kdeShortcut.js**: KDE Wayland global shortcut integration
  - Uses D-Bus to communicate with KGlobalAccel for global hotkey registration
  - Registers hotkeys via `setShortcut`/`doRegister` D-Bus calls on the KGlobalAccel interface
  - Listens for `globalShortcutPressed` signals to trigger callbacks
  - Converts Electron hotkey format to Qt key codes
  - Only active on Linux + KDE desktop (detected via `XDG_CURRENT_DESKTOP`)
  - D-Bus transport: `@homebridge/dbus-native` (pure JavaScript, no native addons)
- **autoStart.js**: Single entry point for launch at login, used by `main.js`
  - There is no launch-at-login toggle in the UI today: `getAutoStartState()` and `setAutoStartEnabled()` have no caller. `main.js` still calls `wasLaunchedAtLoginHidden()` and `syncAutoStartEntry()`
  - Dispatches to `setLoginItemSettings()` on macOS/Windows and to `linuxAutostart.js` on Linux
  - `getAutoStartState()` returns `{ enabled, requiresApproval }`; `requiresApproval` is macOS-only and means SMAppService registered the item but the user has not allowed it under System Settings → General → Login Items yet
  - `wasLaunchedAtLoginHidden()` decides whether this launch should go straight to the tray
  - `syncAutoStartEntry()` runs from `initializeCoreManagers()` and repairs entries written by older builds
  - Decision logic lives in `autoStartPolicy.js` (pure)
- **autoStartPolicy.js**: Electron-free launch-at-login decisions
  - `HIDDEN_LAUNCH_FLAG` (`--hidden`) is how a login launch tells the app to start in the tray. Windows has no native equivalent (`openAsHidden` is macOS-only and a no-op on macOS 13+), so the flag rides on the login item's `args`; Linux puts it on the autostart entry's `Exec`; macOS uses `wasOpenedAtLogin` instead
  - On Windows, read the state from `executableWillLaunchAtLogin`, never from `openAtLogin`: `openAtLogin` only compares the `Run` value against the current executable and args and ignores the `StartupApproved` key that Task Manager and Settings write when a user disables a startup app
  - Reads and writes must pass identical `args`, or `openAtLogin` always reports false
- **linuxAutostart.js**: Launch-at-login on Linux via an XDG autostart entry
  - `app.setLoginItemSettings()` is a no-op on Linux, so the entry is written directly to `$XDG_CONFIG_HOME/autostart/only-whispers.desktop`, matching the executable name electron-builder packages under
  - `Exec` resolves from `$APPIMAGE` first: `process.execPath` is the ephemeral AppImage FUSE mount
  - `isAutostartEnabled()` honors `X-GNOME-Autostart-enabled=false` and `Hidden=true`, which GNOME Tweaks and KDE's autostart editor write in place instead of deleting the file
  - `Exec` carries `--hidden` (see `autoStartPolicy.js`), and `syncAutostartEntry()` compares against the full value including that flag — comparing against the bare path would make every launch look stale
  - `syncAutostartEntry()` runs from `autoStart.syncAutoStartEntry()` in `initializeCoreManagers()` and re-points a stale `Exec` after the executable moves (renamed or auto-updated AppImage); it never re-enables an entry the user disabled, and no-ops in development
- **ipcHandlers.js**: Centralized IPC handler registration
- **windowsKeyManager.js**: Windows Push-to-Talk support with native key listener
  - Spawns native `windows-key-listener.exe` binary for low-level keyboard hooks
  - Supports compound hotkeys (e.g., `Ctrl+Shift+F11`, `CommandOrControl+Space`)
  - Emits `key-down` and `key-up` events for push-to-talk functionality
  - Graceful fallback if binary unavailable
- **menuManager.js**: Application menu management
- **toneAppCategories.js**: Tone & Style's app classifier (hidden feature) (pure, `test/helpers/toneAppCategories.test.js`): an app identity, window title and page host map to `personal`, `work`, `email` or `other` (see Tone & Style)
- **tray.js**: System tray icon and menu (Show Control Panel, Quit). Windows uses the Night icon (`src/assets/icon-night.ico`) for the tray and the app
- **windowConfig.js**: Centralized window configuration
- **plasmaWorkAreas.js**: Per-monitor work areas on KDE Plasma. On X11 and XWayland, Chromium clips only the primary display with the single root `_NET_WORKAREA`, which KWin builds from every monitor's panels at once (#1110). This asks plasmashell over D-Bus (`evaluateScript`) for each screen's always-visible panels and rebuilds each display's `workArea` for the dictation pill and its companion windows. On X11, Qt reports a screen's origin in device pixels and only its size scaled, so those origins are divided by the display scale before matching. It refreshes on display events and each time a dictation shows the pill, retrying after 1, 5 and 15 s when plasmashell isn't ready; a display event starts those retries over. The pill re-anchors when the result changes. With a single display, or outside Linux + KDE, Chromium's work area is used as is
- **windowManager.js**: Window creation and lifecycle management
- **connectors/emailCompose.js**: Builds Gmail, Outlook and mailto compose links (shared ESM, used by the email draft target; hidden feature)
- **pluginManager.js**, **pluginHost.js**, **pluginRunner.mjs**: Plugins (section 17)
- **phoneDictation.js**, **phoneReceiverProcess.js**, **phoneReceiver.js**: Dictation with the phone as the microphone (section 18)
- **permissionGuideManager.js**: macOS permission overlay (hidden feature) — a frameless always-on-top window anchored to the bottom of the System Settings window (placement in `permissionGuidePlacement.js`, pure), polled one read at a time via `settingsWindowState.js` (exec of `macos-window-bounds`). Steps aside for authorization prompts, other apps and a dialog on another Space; closes when the dialog closes; never subscribes to the control panel's `hide` (occlusion fires it), so `hideControlPanelToTray()` closes it explicitly

### React Components (src/components/)

- **App.jsx**: Dictation pill window with recording states
- **ControlPanel.tsx**: Main window: Home (history with Retry and Upload), Dictionary, Logs and Settings
- **AppSetup.tsx**: First-run setup: Speech, and Cleanup with Gemma and the ChatGPT sign-in. Speech downloads by itself, Gemma only after a click on Download. A ring before each title turns into a check, and the button counts them (`0/2`). "Start dictating" waits for Speech and for Cleanup: Gemma downloads or is there, or the user is signed in. A computer that can't run Gemma shows only Speech, without a count. The screen explains nothing; the user wants it that way
- **SetupWindow.tsx**: Over the control panel while Speech or Cleanup is missing (section 9)
- **SettingsPage.tsx**: Settings interface, with five sections: `general`, `hotkeys`, `llms` ("AI Models": Speech with the Mistral key, and Cleanup with Gemma, Luna and the custom instructions), `plugins` (`settings/PluginsSection.tsx`) and `phone` (`settings/PhoneSection.tsx`)
- **HistoryView.tsx**, **DictionaryView.tsx**, **LogsView.tsx**: Control panel views (**SnippetsView.tsx** is hidden)
- **ui/TranscriptionItem.tsx**: A history row. The raw transcript and both editors (the text and "Review spoken words", `ui/TranscriptTextEditor.tsx`) open in a dialog. Esc, the X or a click outside asks before changed text is lost. The Cancel button does not ask. `ControlPanel.tsx` holds the open editor, so its text stays when the row leaves the list or the page changes
  - The app has no audio player. Play opens the recording in the system's default app (`open-transcription-audio`). Copy path (`copy-transcription-audio-path`) copies the full path. Both take only the history id, only from the control panel's top frame, and refuse a file outside the audio folder
- **ChatGPTSignIn.tsx**: ChatGPT sign-in button and state
- **dictation/**: The pill (`VoicePill.tsx`), the assistant panel (hidden) and the live transcript panel
- **ui/**: Reusable UI components (buttons, cards, inputs, etc.)

### React Hooks (src/hooks/)

- **useAudioRecording.js**: MediaRecorder API wrapper with error handling
- **useAssistantPanel.js**: Assistant panel lifecycle (hidden feature) (open/close choreography, thinking flourish, footer phases, pending voice commands, conversation session boundaries)
- **useLiveTranscriptPanel.js**: Live transcript panel lifecycle (entrance choreography, buffered text scheduler, measure-then-reveal resize pipeline, preview IPC wiring)
- **useMainWindowSizeOwner.js**: Owns the window size (panel > toast > pill > base). It hides the pill during the return from a panel.
- **useWindowResizeCompensation.js**: Masks split native setBounds frames via CSS-variable counter-translation
- **useMainProcessNotifications.tsx**: Main-process notifications (hotkey fallback, hotkey failure, learned corrections) as toasts
- **useClipboard.ts**: Clipboard operations hook
- **useDialogs.ts**: Electron dialog integration
- **useHotkey.js**: Hotkey state management
- **useLocalStorage.ts**: Type-safe localStorage wrapper
- **usePermissions.ts**: Accessibility permission (macOS) and Linux paste tools. The microphone is not here (see the microphone screen in section 9)
- **useMicrophoneCheck.ts**: Whether the app can use a mic, for the microphone screen (section 9)
- **useSetupNeeds.ts**: Whether Speech or Cleanup is missing, for the setup window (section 9)
- **useSettings.ts**: Application settings management

### Services

- **ReasoningService.ts**: AI processing for cleanup (`processText`) and the hidden assistant's chat stream (`processTextStreamingAI`)
  - The provider registry in `src/services/ai/inferenceProviders/index.ts` has `openai` and `local` (local cleanup, see below), which implement the `InferenceProvider` interface from `types.ts`
  - The chat stream uses the ChatGPT plan token as its key when the user is signed in; an OpenAI API key is the fallback
  - Per-scope LLM config: scopes are defined in `src/config/inferenceScopes.ts` (`dictationCleanup`, `dictationAgent`, `dictationAgentVision`, `chatIntelligence`)
  - `selectResolvedLLMConfig(state, scope)` in `settingsStore.ts` resolves provider/model per scope with fallback chains
- **ai/chatgptPlan.ts**: Luna uses the ChatGPT plan over WebSocket first. On a socket failure, HTTP checks the login again, even after a 401. Sign-out, cancellation and a plan usage limit stop the retry.
  - Cleanup notices (cleanup failed, `localCleanupFailed`) go only to the Logs page from the dictation widget, since `Toast.tsx` sends every red toast there. They show as a toast only on Retry in the control panel
  - For default Luna cleanup, `droppedMostWords` checks dictations with at least 20 words after fillers and stutters are removed. If the socket reply has fewer than half as many words, HTTP retries once with the whole transcript. A short HTTP reply logs `dropped_text` and counts as a Luna failure. Custom prompts and agent commands may shorten text.
  - When a guess or final cleanup continues a prefill, `continueLane` sends only the remaining words and asks for both parts from the first word to the last. Keep its closing line in sync with `wrapCleanupTranscript`. A standalone request keeps the original wording.
  - The sockets live in the main process (`chatgptResponsesSocket.js`), warmed at dictation start in `luna-only` or when a draft passes 75 words in `local-and-luna`. If Luna can read ahead at key release, `audioManager.js` prefills the sockets with the words Mistral has so far. While the user speaks, the 3 spare sockets also read the text every 15 words, and once Mistral's text may be complete (even before release, and again when it changes) a cleanup guess goes to a free spare; the cleanup uses a guess only for exactly the same transcript. Without Mistral, the local model's live text takes Mistral's place (see Speech-to-text). Timings and results: the `measure-dictation-speed` skill

### Local cleanup

Every dictation has two steps: a speech model writes the text, then Gemma or Luna cleans it up. The rules are the same for Parakeet, Kiita and Mistral, also for Retry and Upload. History keeps the speech model's untouched text. Kiita and Gemma fit together on an 8 GB card.

- Gemma 4 E2B (Q4_K_M) also runs on Windows x64 with AMD or Intel, Linux x64 and Apple Silicon. This does not change speech. Only the existing Windows CUDA check can select Kiita.
- The other runners use the b13146 archives in `src/helpers/cleanupRuntime.js`. Windows and Linux use Vulkan when the computer reports a graphics device. Linux includes NVIDIA. Apple Silicon uses Metal. CPU mode uses the same model, up to four threads and no GPU layers. Each runtime has a separate folder. CPU rules and the old CUDA folder stay separate.
- On the new runners, use `--cache-ram 0` to stop the server keeping a history of old prompts. Keep the active slot and the two CPU rule files. Slow graphics reads the rules during recording. Any wait left after transcription counts against the same 30 s. The graphics test allows small word changes and ignores position. Log counts and timing only on failure.
- At each app launch, test graphics in the background with two synthetic field requests. Both must answer correctly within 1.5 s each for the fast route. Restart once if slower. Keep a working slow device up to 4.5 s per answer. A wrong answer, timeout, failed start or low device memory falls back to CPU. Reuse a sleeping slow device without a speed test during recording. On Windows NVIDIA keep CUDA. An RTX 4060 sometimes ran Vulkan at 6–7 instead of 60–67 tokens/s.
- CPU uses the same model and cursor rules. New runtimes need 3 GiB available on Apple Silicon and 3.5 GiB on Windows or Linux. Use process.availableMemory() so reclaimable pages on a Mac count too. Windows installs the three Microsoft runtime DLLs from the bundled speech files. Resume an interrupted Download on the next launch. Save only the built-in plain and field rules from a fresh process before it accepts real requests. Never save a slot after a real request. Count the saved rules in Remove. Wake a sleeping slow process at recording and stop it after five idle minutes. The 30 s limit after transcription covers any remaining startup, queue and the cleanup. The saved rules don't fit a request with custom instructions or Dictionary words. The CPU also has no early load, so it reads all these rules after the recording. That alone can take the 30 s (33 s median for the field rules, measured with Qwen), and then the raw text stays. The timeout stops the process, so the next dictation reads everything again and can fail the same way (not measured with instructions).
- On slow devices, try the first cleanup without a speed estimate. Use the last successful reply's tokens per second to skip a request that cannot fit the time left. Check again after waiting. A skip leaves Gemma ready for short requests. A real timeout stops the runner. Retry after 1, 5 and then 15 minutes.
- With ChatGPT signed in, slow graphics and CPU start with `luna-only`. Signed out they use `local-only` with the same short cutoffs as fast Gemma. It sends nothing online. Remove stops the current start, cancels retries, deletes the runtime and saved rules, and prevents another automatic download.
- The following CUDA details apply to Windows x64 NVIDIA.
- Download gets llama.cpp b13146 CUDA 12.4, its cudart package and Gemma 4 E2B Q4_K_M, even on metered networks. The download is 3.9 GB, or 3.1 GB once Kiita has the CUDA files, and takes 4.5 GB on disk. SHA-256 hashes are pinned in `src/helpers/localCleanup.js`. The CUDA DLLs come directly from llama.cpp's GitHub release and are never hosted by us (CUDA EULA, Attachment A)
- Up to 0.1.87 the model was Qwen 3.5 4B. Who has it moves over like this (`OLD_MODEL` in `localCleanup.js`, the comment there says when to remove it): Qwen cleans up while Gemma downloads. Gemma starts with the next app start, since a runner that works is not changed. Qwen's files go only after Gemma's first good answer to a dictation. If Gemma fails to start or fails a request before that, Qwen runs again at once until the next app start. Too little graphics memory is no such failure, since Qwen needs more (3,072 MiB). A failed download is only in Logs, and Settings goes on showing Qwen
  - Keep the folder name, which still has Qwen in it: Kiita runs on the CUDA files there, and a new name means a new download of 0.8 GB
- Gemma gets `--reasoning-budget 0` on every system. `--reasoning off` is only a request: with field text it still wrote thoughts, and the answer was cut off (7 of 48)
- From 0.1.90 only Windows CUDA Gemma uses `--spec-type ngram-cache`. It cut median time per pair by 30.5% across 22 accepted pairs. Both modes copied field text in L33 repeats and the app rejected those answers (FINDINGS, 2026-12-30). Keep lookup file paths unset. The table grows in RAM. After 300 cleanups restart when idle for five minutes, even if a busy session goes past 300. Simulated steps rose 7.6% at 300. A failed start tries plain Gemma before Qwen. After a crash or runner failure, keep the normal retry and use plain decoding for the rest of the session. Cancellation and output checks leave the cache enabled. `localNgram` in cleanup-outcome.jsonl records which method ran.
- On every computer, Gemma downloads only after a click on Download (`wasRequested` in `localCleanup.js`). The click leaves the file `runtimes/requested` in `userData/local-cleanup/`, so an unfinished download goes on at the next launch, and so does an update of an installed Gemma. Older versions started the download by themselves on NVIDIA cards and left no such file, so a model file there, also an older or half downloaded one, counts as a click. Until the download goes on, `getStatus()` says `retrying`
- Setup and Settings → AI Models share the rows `settings/LocalSpeechModel.tsx`, `settings/LocalCleanupSettings.tsx` and `ChatGPTSignIn.tsx` (all drawn by `settings/ModelRow.tsx`). Each has one status line and a button only when it helps. There is no picker.
  - Settings names each model (Voxtral, Kiita or Parakeet, Gemma 4, GPT-6 Luna). It never says CPU, GPU or chip. Only Speech has a badge that says what the model does now, such as "In use". Cleanup has none: the user doesn't want to see which model cleans up short or long dictations. The Speech name comes from `provider` in `getStatus()` (`localModel.js`)
  - The first setup passes `setup` to the rows: no badges, no Remove or Sign out, no word about Logs, and a status only when it says something new
  - Speech has "Try again" in Settings only for a stopped download or update. A speech model that did not start gets its next try with the next local recording (`retries` in `getStatus()`), so it has no button. If the choice of Kiita could not be saved, only the button or the next app start helps
  - Remove stops the download or runner and deletes the files. While local speech uses the CUDA files (`speechUsesRuntime`), it deletes only the model, also an old Qwen. `installRuntime` downloads the llama.cpp and CUDA files without the model, once for both. Every delete or replacement of the folder first stops speech (`stopSpeech`), since Windows can't delete an open DLL. A nonempty `disabled` file in `userData/local-cleanup/` (`removed` in `getStatus()`) prevents another download until the user clicks Download. The old switch wrote an empty file, which is ignored
- `checkGpu()` checks the NVIDIA driver with nvidia-smi. CUDA needs 551.61 or later. A timeout still counts as supported for that check. A missing or older driver can use a separate cleanup runtime. Keep `runsKiita()` independent of that choice.
- Downloads resume (`speechModelDownload.js`, shared with Parakeet and GPU speech): a broken download keeps its `.download` file, the next try sends `Range` and appends on a 206, and a file that fails its SHA-256 is deleted. Local cleanup retries network failures after 1, 5 and 15 minutes. Settings shows Try again only after that, or after a disk, HTTP or checksum error, when the app does not try again before the next launch. A successful install deletes old versions
- Both background device checks (`llama-server --list-devices` and `nemo-speech doctor --json`) get 30 seconds. A busy GPU can take longer than the old 6 seconds. Dictation can start while they run.
- If the runner fails to start, exits by itself or fails a request, it starts again after 1, 5 and 15 minutes, then every 15 minutes. One exception: when the check after a lost Kiita fails, one start comes at once, before these waits. With too little GPU memory it checks again every 5 minutes. There is no last try, so Settings says that it starts by itself and has no Try again. A good answer starts the waits over. A failure that repeats gives one warning in Logs until the next good answer. Remove and shutdown cancel pending retries
- Time never switches from Gemma to Luna, only the number of words does (the user's choice, don't bring a time limit back). A slow answer is used. After 15 s plus 30 ms per token (17.6 s for 4 words, 20.6 s for 49) the raw text is pasted, signed in or out (`timedOut` in the reply of `local-cleanup-request`, then the code `LOCAL_CLEANUP_TIMEOUT`). The runner then stops and starts again as after any failure, so Luna cleans up for a signed-in user until it is back
- An answer that takes over 4.5 s (`SLOW_MS` in `localCleanup.js`) logs the time spent reading, writing and waiting, the card's load and free memory, and how much of the runner is still on the card. Windows can move it off when another program, such as Blender, fills the card
- The runner (`localCleanup.js`, wired in `localModel.js`) follows `gpuSpeech.js`: a free local port, a fresh key in `LLAMA_API_KEY` (never on the command line), a readiness check that the key works and no key gets 401, a PID file, a `sidecarReaper.js` entry that kills only a `llama-server` under `local-cleanup/`, and shutdown in `main.js`. It starts as soon as the files are ready. Dictation never waits for it. It gets CUDA device names from `--list-devices`. It picks the card with the most free memory from a fresh `nvidia-smi` query and needs 2,048 MiB free (Gemma took about 1,650 on an RTX 4060) (`problem: "gpu"` or `"memory"`). The first request sets up the GPU, so the start sends one
  - `--cache-ram 1024`: the server keeps old prompts in normal memory, by default up to 8 GiB, and each new Dictionary word leaves one of about 321 MiB behind. Measured with Qwen. There are two kinds of requests, with and without field text. Three kinds needed about 760 MiB. With 512 it read the rules again at each change between field and plain
  - GPUs without ready-made code for their architecture compile it on the first start (2.5–5 minutes), so the start limits are 10 minutes. The runner gets `APPDATA`, where CUDA keeps that code (`%APPDATA%\NVIDIA\ComputeCache`); without it every start compiles again
- Gemma in modelkettle (`serviceCleanup.js` on top of `localCleanup.js`) replaces the CUDA runner when the program is there, its contract is 0.5 or newer, all four CUDA libraries are in its `versions/cuda-b13146` folder and the app has normal user rights. `modelkettle.js` has the connection code that speech uses too. The other runners never use it
  - During background startup, after checking contract 0.5, copy any missing CUDA files from our installed runtime. Check free disk space first (about 1.4 GB for all four). Windows PowerShell checks each copy against the pinned SHA-256 before moving it into place. Never replace existing files or link these libraries. A failure leaves cleanup on our own runner for the session. Dictation does not wait for the copy
  - The model file gets a second name in the service's `hub` folder (a hard link). Remove deletes it too, or 3.1 GB stay on the disk. If Windows refuses, the file `shared-model` in `userData/local-cleanup/` makes the next app start do it
  - The hold stays open while the app runs. Gemma is ready while the last line of the hold names a device. A quit and Remove send `DELETE /v1/hold`, for at most 3 s, so the model leaves at once. Before an app update (`shutdownAll(true)`) only the connection closes. Then the model stays for 30 s for the new version
  - Priority: `live` for a dictation and also for its early read, so that the cleanup waits for the read and uses it. `interactive` for the phone, `background` for Retry and Upload (`_cleanPhoneText` in `ipcHandlers.js`)
  - A full card (`card_full`), a model that runs on Vulkan for another app, or too many holds is no failure. Never start our own copy then. Luna cleans up or the raw text stays. The app asks again every 5 minutes for a full card, else after 1, 5 and 15 minutes. After a 503 or the end of the hold it connects again at once. 400 and 429 for a cleanup change nothing
  - The second lost cleanup in a row (500, a timeout of a dictation, a lost connection) sends `DELETE` and starts our own runner until the app ends. So does a service that is missing, too old or can't load the model
  - Check Logs for "Cleanup uses modelkettle" or "Cleanup does not use modelkettle" with the reason
- The cleanup mode (`src/utils/cleanupRoute.ts`) is fixed before warm-up by `audioManager.beginCleanupMode()`. A voice assistant request selects `none`. Signed out with a ready fast runner, use `local-only`. Signed in with a ready fast runner and no saved instructions, use `local-and-luna`. Otherwise use `luna-only` when signed in. If both are unavailable, use `none`.
  - Without saved instructions, skip up to 3 words with local cleanup. For 4 or 5 words, use Gemma without field text, even after a long draft. If Gemma fails or rejects the answer, keep the raw text. In `luna-only`, skip up to 5 words. In either signed-in mode, use Luna at any length if the final text contains Cyrillic or Greek letters.
  - In `local-and-luna`, Gemma takes up to 100 final words and Luna takes 101 or more. The final count wins even if a draft was longer. On 150 recordings Gemma usually finished faster (FINDINGS, 2026-12-30). Keep live drafts running (`_lunaMayClean`), but wait for more than 75 live words before opening Luna's sockets or sending any prompt, prefill or guess. A correction to 75 words or fewer stops further reads, including at release. A final request can open a cold socket and renew the login. Signing out cancels queued sends and blocks HTTP fallback.
  - From 6 words, a failed local answer (a crash or a refused answer, not one that took too long) goes to Luna once in `local-and-luna`. If Luna went first and failed, try available Gemma once for more than 3 words without Cyrillic or Greek letters. The slow runner's 30 seconds include Luna and waking up. Never switch twice or after cancellation. If both fail, keep the raw text. Retry and Upload follow the same rules.
- Custom instructions (`cleanupInstructions`, Settings → AI Models, at most 1,500 characters) win over the default style and also apply to short dictations. They never allow lost or changed content (`CUSTOM_INSTRUCTIONS_RULES` in `config/prompts/index.ts`)
  - Signed in, Luna tries first to apply them to every dictation, even with Gemma ready. Qwen followed one or two simple rules but missed some of a longer set (FINDINGS, 2026-12-22). Luna was not tested live with instructions; the user skipped that test. Without a local model the rule is the same, and signed out the speech model's text is pasted as is
  - Gemma cleans up and applies them in one request (the user's choice; don't bring back a second request or a check only for instructions). They are in the system prompt, as for Luna, and once more after the transcript: without that, Qwen missed them in 6 of 10 test dictations. Up to 3 words also go to Gemma when signed out. After a Luna failure they stay raw
  - With instructions, `localCleanupRejection` does not run, since it refuses changes that the user asked for, such as another way to write times. Its answer then gets the same checks as Luna's: `assertValidCleanupOutput`, `fieldContextRejection`, `droppedMostWords` and `losesAddress`. With Qwen they let wrong words through: an added day in a date, a lost "not", another number and, under 20 words, even an answer to a dictated question. Only for a dictation without words ("new line") the old check still runs, or the model's remark about the empty text is pasted
  - The request must fit 4,096 tokens. With 1,500 characters of instructions and the most field text it fits up to about 360 words (about 250 with 50 Dictionary words too), without field text about 980 (counted with Qwen, not again with Gemma). A longer dictation stays raw
  - The X on the pill cancels cleanup. It never waits for Gemma's answer (`_stopWaitingForLocal`). It also ends Gemma's work on that text (`cancel-local-cleanup`), or the next dictation waits behind it. A live Mistral dictation still waits for Luna's answer. Escape cancels it only when the pill window has focus. The pill shows the last model tried through the fade, even if both failed.
- The `local` provider (`inferenceProviders/local.ts`) applies spoken formatting (`src/utils/spokenFormatting.ts`: "new line", "new paragraph", quotes, and "comma", "question mark", "period" before a break; adapted from Hex, MIT), sends the app's cleanup prompt over IPC (with a note to keep every line break when the transcript has a dictated one, since the model joins them otherwise; with a field context, it asks for a JSON answer, `position` (`mid_sentence` or `new_sentence`) and then `text`, with 8 example turns before the request: Qwen lowercased a mid-sentence start far more often when it had to state the position first, and copied field words without examples. If the model says `mid_sentence` and the current line ends in ordinary text, `fitLocalCase` can lowercase a joining word such as `and` or `with`. It leaves quotes, lists, headings and code alone. Tests check each allowed word against Hunspell in lowercase and exclude names from the app’s lists. It costs about 130 ms per request; in both modes the system prompt ends with a line to delete uh, um, er, erm and hmm, and 4 of the examples have fillers: Qwen then kept a uh/um in 3 and 3 of 105 held-out short dictations, against 13 with a field context and 7 without) (`local-cleanup-request`, allowed from the control panel and the dictation window's top frame), and rejects an answer that fails the output guard (`src/utils/localCleanupGuard.ts`, adapted from Hex, MIT: changed or dropped written numbers, new numbers or multipliers missing from the speech, fewer lines than dictated, a changed negation count, many added words, a new pronoun, a reply opener, a preamble, mostly different or dropped text)
  - Keep the shared prompt's number example short and free of surrounding phrases. Qwen copied an example about speed into a real dictation. The local guard checks written and spoken forms, including decimals with trailing zeros. It can fall back to raw text for unclear numbers, such as a decimal spoken without “point”.
- While the user speaks, `_warmLocalCleanup` (`audioManager.js`) lets Gemma read the start of the request. `requestStart` in `local.ts` builds the rules and examples for both the early load and the real request, so they are always the same. It waits for the field read, since a request with field text has other rules and examples. On a fast card each recording that Gemma may clean sends it, also when the rules are still in memory. Windows can move an idle Gemma off the card, and only a request brings it back. The early read sends “ok” in place of the transcript. Gemma on b13146 can reuse part of a growing message, but each early read takes time and can delay the final one.
- The pill shows "Gemma 4" while the local model cleans up

### Field context

Cleanup sees the text around the cursor, so a dictation fits where it goes: lowercase in the middle of a sentence, no period before text that goes on, names spelled as in the field. Always on, no setting.

- Read (main, `selectionManager.readFieldContext`, IPC `capture-field-context`, dictation window top frame only): at recording start, after `beginCleanupMode`, never for the voice assistant. A terminal is checked first and never read. The text monitor's probe takes `--allow-selection --field-context <before> <after>` at the end (Windows `--probe-editable`, macOS `--editable-target <pid>`, Linux `--probe-editable <pid>`); after `EDITABLE` it prints `FIELD_CONTEXT 1`, `PID` (Windows also `WINDOW`, the foreground handle that `--detect-only` prints as `TARGET`), then `UNKNOWN` or base64 `BEFORE_B64`/`SELECTED_B64`/`AFTER_B64` and `AT_START`/`AT_END`. An older binary ignores the flag. Password fields are never read. A focus that moved to another window or process is dropped (`changed`)
- `normalizeFieldContext` keeps 500 characters before the cursor, 200 after and 200 selected, cut at word edges. English check: dictation is English only, and Luna translated an English dictation into German when the field was German. So the context is sent only when at least 60% of the field's lowercase words of 3+ letters are English (Hunspell, `fieldWordChecks` in `correctionLearner.js`; loaded 5 s after startup, `not_ready` before)
- Prompt: `<field_context>` (`<before_cursor>`, `<replaced_selection>` only with a selection, `<after_cursor>`) before `<transcript>` in the user message, and the cursor rules in the system prompt (`FIELD_CONTEXT_SUFFIX` for Luna or `LOCAL_FIELD_CONTEXT_SUFFIX` for Gemma), both only when there is a context: a dictation without one sends exactly the old request. The first reader (a prefill, a guess or the final request) freezes the value for the whole dictation (`_fieldContextNow` in `audioManager.js`), so prefills stay reusable; a later answer is dropped (`late`). In `luna-only`, `chatgptSocketSetPrompt` adds the field rules before the first read. In `local-and-luna`, the delayed warm-up already includes the rules when there is field text. Signed out, the text never goes to Luna (the same gates as the dictation)
- Luna uses meaning to decide the final period, even before a capital. The local model keeps its original rule for lowercase words and numbers. Its early load and real request add that rule in `requestStart`. Before the field check, both models lose a copied tail only if it starts the text after the cursor, adds at least two words, and follows all the spoken words in order. A changed word makes this check skip the cut.
- The local model sometimes repeats the field's greeting before the dictation ("Hi Anna, are you free?" after "Hi Anna, "). An example turn for this helps only a little (10 to 7 of 10). `trimCopiedHead` cuts it: only an exact copy of two or more words from the end of the field's line, and only when the rest starts with the first three spoken words and they were not said twice. The user wants as little of this as possible, since it can damage a good text, so don't add more rules like it
- Backstop (`fieldContextRejection` in `localCleanupGuard.ts`, run in `ReasoningService.processText` even with a custom prompt): an answer that copies 6+ field words in a row, or whose words are mostly not in the transcript (a translation), is not used; the raw text is pasted (`cleanupChangedText`). Six field words that the user said in the same order are no copy. Between them cleanup may only have dropped fillers or a stutter. A number may be digits, and a word of 4 or more letters may differ by one letter ("jon" and "John", but also "mark" and "Mary"). Any other lost word, such as "not", makes the six a copy: the user often repeats a field sentence to change it. Local cleanup's answer length counts only the transcript (`budgetText`)
- At paste time the focus check reads 80 characters before and 40 after the cursor. Windows checks the target in parallel and discards terminal text. macOS and Linux check for a terminal first. Without a read, `paste-text` uses `applySmartSpacing`.
- `fitFirstLetter` (`firstLetter.js`, in `paste-text` before `fitToField`) makes the first letter small when the dictation goes on in a line, on every route, also for paste last. A line without an end mark goes on. It changes nothing after a sentence end, on a new line, in a list item, a heading, after a quote opening, without a field text, or in the first seconds after the app start, before the spell check is loaded. A field with only names ("Hi Priya, ") counts as English here
  - Outside English, paste can lowercase a single capitalized word when it replaces a whole lowercase word mid-sentence. A double click can include the trailing space. The selection at paste time takes priority over a possible name, but Dictionary spellings and capitals already used inside the field still count. The log records `lowercase_selection` when this changes the letter. The English check for cleanup stays in place
  - A word keeps its capital when it needs one: "I", acronyms and mixed case, Dictionary words, words that Hunspell does not know with a small letter ("Monday", but also "Vercel"), and the names in `capitalWords.json`. The `small` list there has words that Hunspell does not know but that need no capital ("colour", "webhook"). The same word inside the field or later in the dictation decides first. Words that can be both follow their usual use: "Mark" and "Apple" keep the capital, "Will" and "Slack" get a small letter
  - `scripts/build-capital-words.js` makes these lists from counts in open texts (Tatoeba and Simple English Wikipedia) and from cSpell's software terms. The file is under CC BY-SA 4.0, not the app's MIT license (`capitalWords.LICENSE.txt` and the README say so). Don't edit the lists by hand
- `fitToField` fits spacing on every route. It can drop a period before punctuation, a closing mark followed by a continuation, or a lowercase word mid-sentence. Link words such as `because` also work at a sentence start. Short words count when lowercase or when the whole dictation is one capitalized word of 2 or 3 letters. Known short forms keep their period. It keeps replies, technical terms and line breaks. In English, a digit needs `for` or `the` on the left. A capital needs a whole lead-in such as `I suppose` or `I'm sure that`. A following question keeps the period.
- `userData/logs/field-context.jsonl` (every log level, 256 KiB) records the start read and, from 0.1.91 on Windows, the read just before fitting a paste. Join `phase` start and paste to cleanup by recording ID. Paste last has no recording ID. Both rows have the app version, Windows target executable, status, step, reason, timing, sizes and range checks. A failed `end_caret` records the last `caretCheck` and either the signed Windows `hresult` or `actual` and `expected` (a lower bound for `inside_document`). A timeout can have only the last check. An older helper can omit these details. The paste row records the focus check time and each helper's time, plus `firstLetter` (lowered, kept or undecided) and `letterReason`. This decision precedes delivery. Neither row saves the window title, field text, individual characters or transcript. `REASONING_SUCCESS` drops its `resultPreview` with a context
- `userData/logs/cleanup-outcome.jsonl` (every log level, same 256 KiB cap as `start-timing.jsonl`): one line per dictation with the field-context status, cursor position and sizes, whether the local request included a field block (`localFieldSent`), the local model (`localModel`) and its returned `localPosition`, the route, which cleanup ran (`luna`, `local`, `none`), which model failed first (`localFallback` or `lunaFallback`), the backstop's reason and whether cleanup failed (the raw text was kept). Up to 0.1.87 these fields began with `qwen`. Written by `_takePendingResultExtras` in `audioManager.js`
  - Default Luna cleanup without reasoning can retry over HTTP after 6 s without new text or 30 s total on the socket. Compare `lunaFirstEventMs`, `lunaFirstTokenMs` and `lunaLastTokenMs` (timeout only) from socket send. HTTP headers, first text and completion times start at fallback. See the `measure-dictation-speed` skill.
- macOS Chromium apps often keep their accessibility tree asleep, so they give no context there (the old behavior). The macOS and Linux readers are not yet tested on a real Mac or Linux desktop

### Email and web addresses

Both rules are in `src/utils/addresses.ts` and run on every route, also for Retry and Upload. The history keeps the untouched speech text.

- `writeSpokenEmails` runs before cleanup, so it also works when cleanup is skipped or fails: "anna dot b dot miller at example dot com" and Kiita's "anna.b.miller at example.com" become `anna.b.miller@example.com`. The name needs a dot, an underscore or a digit after at least three letters, so "meet kate at example.com" stays. Versions (`python3.12`), websites and the file endings in the list stay too. Other words with a dot, an underscore or a digit do not: "React.memo", "NODE_ENV" and "windows11" before "at example.com" become an email. Live text sent to Luna early keeps the spoken form, so Luna reads such a dictation again. A dictation that is only an email loses its final period
- `losesAddress` (in `ReasoningService.processText`, for Gemma and Luna, not with a custom cleanup prompt): when the text sent to cleanup has a full address, also one said in words ("example dot com"), and the answer lost or changed it, the answer is not used (`cleanupChangedText`, logged as `address_lost`). A longer address is fine when the speaker said the rest too ("docs dot example.com"). A corrected address may go when only correction and filler words ("no", "sorry, I mean", "no, send it to", ...) stand between it and the next address. If that is not clear, every address must stay. A misheard address may be corrected from the Dictionary (`isDictionaryFix`): each changed part is a Dictionary word or the whole address is an entry, at least half of the part stays, and signs and digits stay. Only an entry changes the ending (`.de`, `.dev`). "We use dot net" is not an address when the answer has ".NET". New signs inside a full address count as a change, also when the speaker asked for them

### Speech-to-text

- The app picks the local model (`runsKiita` in `localModel.js`): Kiita on a PC where `checkGpu()` finds a supported NVIDIA card, else Parakeet. The user can't choose.
  - A new install on an NVIDIA PC gets only Kiita. An older install keeps its old model while Kiita downloads and starts. Then Kiita is on trial (`cuda.trial`): its first text saves it for good in `userData/cuda-speech/selected`. If a recording fails before that, the old model writes it and stays until the next app start or Try again
  - A PC whose card or driver is no longer supported goes back to Parakeet
- Parakeet: the app downloads one revision of Parakeet TDT 0.6B v3. It guesses the language and sometimes writes English speech as German. v2 (English only) shipped in 0.1.21 and was reverted, because the user may say some German words on purpose. The files and SHA-256 checksums are pinned in `localModel.js`. After setup, the dictation window checks the revision at startup. Settings shows progress and lets the user retry.
- Without a Mistral key, dictation, history retry and file transcription run locally. For local dictation, the model starts loading when the mic opens and stays warm between recordings.
  - Live text for the Luna prefill (`_startLocalLiveText` in `audioManager.js`): while Luna may clean, the renderer requests a draft (`transcribe-live-text`, main window top frame only) 3 s in for `luna-only`, or 15 s in for `local-and-luna`. The next one comes 1 s after a decode ends, or as long after it as the decode took. A 400 ms pause asks for one at once. Main asks the active recording worker for a draft (`job.session.draft()` in `ipcHandlers.js`). The worker decodes a copy of the pending audio only when the GPU runner is ready. Kiita stops a running draft when a final window comes. It gives no drafts while its last finished decode took over 1 s (`slow` in `cudaSpeech.js`), since on a very busy card a draft can delay the final text. A failed draft never fails the recording. The text feeds the rolling prefill and the prefill at release; a decode that ends in a pause also goes out as a cleanup guess. Live text stops at release (and on a mic swap), and late drafts are ignored.
- The speech worker (`parakeetWorker.js`) keeps one FFmpeg waiting for the next recording. A start can take seconds: on a busy PC, or after an app update, when Windows checks the new file. It holds 28 MB and uses no processor time. The next one starts 2 s after a text, since a slow start holds up the worker. Keep FFmpeg's arguments only in `startFfmpeg`
  - Live sound goes into its pipe, and so does a WebM file that the app made (`.audio`): a whole recording, a Retry, or an upload, which the app first saves as WebM. FFmpeg reads all other files itself. If it fails on a whole recording, a new one reads that recording once more from the file. After a failed live one, the renderer sends the whole recording, as before
  - It locks `ffmpeg.exe`, so `stopGpuSpeech` ends it before an update. After a cancel, only the GPU models get a new worker at once. Parakeet on the processor loads with the next recording
- Kiita (`cudaSpeech.js`) is English and NVIDIA only. It gets the Dictionary with every request. Our own program, `resources/cuda-speech/kiita.cpp`, runs the 367 MB model
  - It runs on Gemma's llama.cpp and CUDA files, so both use b13146: change `BUILD` in `localCleanup.js` and the build in `scripts/build-cuda-speech.js` together. The program loads DLLs only from its own folder, so each start copies `kiita.exe` into Gemma's folder. The model stays in `userData/cuda-speech/` and gets a full SHA-256 check before the first start of each app run. A restart in the same run skips it (4 to 13 s on a laptop) when this same file (drive, file number, size, change time) already passed it, until a start fails
  - The start is not in the speech queue, since some cards compile code for minutes. A recording waits up to 30 s for it, then fails and stays in Home for Retry. After its trial, nothing falls back to Parakeet. A start that fails checks the CUDA files' SHA-256 (`checkRuntime`), downloads damaged ones again (at most twice per app run) and tries once more
  - If a working Kiita crashes after its trial, start it once right away. Wait for the old process to close. Check the shared files only if this start fails. A new recording, a new sound or a final text allows another restart
  - When Windows resets the graphics driver, Kiita and Gemma lose the card, but an idle program notices that only with its next work. So each new recording on this computer, also from the phone, starts with a silent job (`checkCard` in `cudaSpeech.js`, 1 s of silence as a draft, with the current Dictionary). A dead Kiita ends there and starts again while the user speaks. It also wakes a sleeping card, which needed up to 1.8 s for its first job. The limit for an answer is 14 s, so a slow card never restarts a healthy Kiita. There is no silent job when Mistral writes the text, while Kiita starts or works on another sound, or during its trial. In Logs, "Speech stopped and was started again" with a reason that begins with `check-` means that the silent job found it
  - A sound that Kiita loses in a crash goes once more to the new program (`writeText` in `localModel.js`). It waits up to 30 s for the restart. In its trial, Parakeet writes that sound instead
  - A Kiita that crashed also checks CUDA Gemma at once with a small request (`checkCard` in `localCleanup.js`), since a Gemma without the card still answers its health check. Until it answers, Luna cleans up or the raw text stays. If it fails, it starts again at once. If that start fails too, the normal waits follow
  - Killing a program while the card works for it can make all programs lose the card (not proven). So Kiita first gets up to 1.5 s and Gemma up to 3 s to stop their work (`END_MS` in `cudaSpeech.js` and `localCleanup.js`). For Kiita the app closes its input. Kiita then finishes its work and ends by itself. For Gemma the app closes its open requests. Gemma's server sees this within a second (measured on the processor), but finishes the step that it reads. On the card that is about 2 s at most, which is an estimate. A Kiita that still loads, a Gemma without an open request and a Gemma on the CPU are killed at once. Do the same in test programs that use the card
    - Still killed in the middle of work: a program that needs more than its time, a Kiita that reaches its time limit or sends a wrong line, and both programs when the app crashes, since Windows ends them together with the app
  - Each request gets one line back: `OUT`, `FAIL` (the strict checks rejected the audio, and the text comes from the model's normal repair) or `STOP` (a draft that a final request ended). An empty `FAIL` fails the recording but keeps the program, and the renderer does not send the whole file again (`NO_TRANSCRIPT`). Only a crash, a wrong line or a timeout (10 s plus half the audio length) counts as a card failure
  - When Kiita hears a possible Dictionary word, it writes the text a second time to check it. That check gets 1 s after the first text (`limit_check` in `kiita-placement.h`), then the first text stays. The normal repair has no such limit, since its first text only repeats itself
  - On a busy PC Kiita is about as fast as Nano was. It sets its own priority one step up and turns off power throttling, or Windows can put it on small cores while another program works. Each text step is one stored card job (`step_cache` in `kiita.patch`), so keep new work per step on the card (FINDINGS, "Kiita against Nano")
  - A cancel leaves the program running
  - The program checks that all work runs on the card. Run `pnpm run compile:cuda-speech` after a change in `resources/cuda-speech/` (from Git Bash, put `/c/Windows/System32` first in PATH, for Windows `tar`)
- Kiita in modelkettle (`serviceSpeech.js`) is shared automatically on supported Windows NVIDIA systems with normal user rights. Creeper installs modelkettle. Only Whispers never installs or updates it. Without contract 0.4 or newer, use our own Kiita
  - Start with `device=cuda` if all four CUDA libraries exist in modelkettle's `versions/cuda-b13146` folder. Otherwise use `device=vulkan`. Each job requests the same device as its hold
  - Adding the files leaves a running Vulkan hold alone. A new start asks for CUDA, but joins Vulkan if that model is still loaded there
  - Allow 20 s to connect and 610 s from the first `device:null` during startup. On later reloads, wait for the same device within the job's time limit. See `docs/contract.md` in modelkettle
  - If the other device is in use, try to join it once. If that fails, leave the recording for Retry
  - On 500, send the same final sound or silence once more within the same time limit. Do not retry other drafts. If the service fails, our own Kiita takes over until the app ends. If our files are still downloading, keep the recording for Retry and try the service on the next recording
  - The shared speech worker uses 16-bit sound, including in its waiting FFmpeg. Our own Kiita gets float samples (`toFloat`)
  - On quit or update, close our connections. Other apps can keep using the service
  - Check Logs for "Speech uses modelkettle" or "Speech does not use modelkettle" with the reason. `serviceDevice` in `dictation-timing.jsonl` shows the device for each shared job
- Parakeet on the GPU (Vulkan, `gpuSpeech.js`) works only on a PC that installed it with an older version and does not run Kiita. There is no Download or Remove for it any more. It verifies the runner and both Q8 models.
  - NeMo 0.3.1 accepts one speech model per server. Multilingual v3 starts independently. Each server listens on its own local port with a fresh key and PID file. After a failed start, unexpected exit or failed decode, retry that runner after 1, 5 and 15 minutes. A v2 failure leaves v3 running. If v3 is unavailable the CPU handles dictation.
  - English v2 waits for Gemma to finish downloading and starting. It can start when Gemma is ready, unsupported, not installed or failed for a reason other than low memory. Require 1,536 MiB free before starting v2. Its highest sample used 1,099 MiB. Check NVIDIA memory with `gpuMemory.js`. For other cards use the Vulkan runner's free memory reading.
  - Gemma has priority over v2 on manual and automatic retries. If less than 2,048 MiB is free, stop v2, bring back the Sherpa preload and check again. After Gemma starts, try v2 again if it fits. If Gemma still lacks memory, leave v2 off.
  - If v2 lacks memory, check again in the background after the next completed recording at least a minute later. A v3 failure stops v2. When v3 recovers, it can start v2 again.
  - In `parakeetWorker.js`, retry completed v3 windows with Cyrillic or Greek letters on v2, even in long clips. Skip drafts. History records the v2 revision if any window used its answer.
  - When the whole recording fits in one window and v3 returns 1 or 2 words, also try English v2 if ready. Prefer a different answer with letters or digits and no Cyrillic or Greek letters. Otherwise keep v3. This can change names and Dictionary words. The speech worker does not receive the Dictionary.
  - If v2 is unavailable, fails or gives empty or wrong-script text, keep the old Sherpa retry for whole recordings up to 10 seconds. On an empty or wrong-script CPU result, add 1 second of silence and try the CPU once more. Keep the v3 text if the CPU retry fails or the worker dies. History records the CPU revision for an accepted CPU answer.
  - Preload Sherpa at below-normal priority only when v2 is unavailable. When v2 becomes ready, replace the idle worker to release about 710 MiB. Let any active recording finish first. Cancelling replaces the input worker and leaves both GPU runners running.
- A saved Mistral key enables live transcription. On upgrade, if the old Mistral switch was off, the app deletes the saved key before any transcription and logs the removal. Batch requests (Retry, Upload) use the configured Voxtral model or `voxtral-mini-transcribe-3-0` and send the Dictionary as `context_bias`, like a live one. If the cloud is unavailable or rate-limited, a ready local model can transcribe the recording. Files over the cloud limit go to the local model.
- After a rate-limited live connection, dictation skips live attempts until Mistral's retry time (five minutes if none was given). It uses the local model. The pill shows Voxtral during live transcription and Kiita or Parakeet for a local one. Main sends the local name with each press (`localProvider` in `prepare-dictation`, and `localCleanupModel` for cleanup), so the pill has it from the first frame. It shows GPT-6 Luna or Gemma 4 during cleanup.

### Build Scripts (scripts/)

- **download-nircmd.js**: Downloads nircmd.exe (closed source, not shipped in builds; kept so it can be brought back)
- **download-windows-key-listener.js**: Downloads prebuilt Windows key listener binary
- **download-windows-fast-paste.js**, **download-text-monitor.js**: Download the prebuilt Windows paste helper and the text monitors. All prebuilt helpers come from the `raythurnvoid/only-whispers` GitHub releases
- **download-iroh.js**: Puts our own build of iroh in the place of the npm file (section 18)
- **sync-nucleo-icons.js**: Regenerates `src/components/icons/` from `nucleo-map.json` using the local Nucleo install (`~/.nucleo/skills`); only the icons the app uses are vendored
- **build-globe-listener.js**: Compiles macOS Globe key listener from Swift source
- **build-macos-mic-listener.js**: Compiles macOS mic listener from Swift source
- **build-macos-window-bounds.js**: Compiles the System Settings window reporter from Swift source
- **build-windows-key-listener.js**: Compiles the Windows key listener (MSVC, MinGW or clang) whenever `compile:native` runs on a Windows host, downloading the prebuilt binary when no compiler works; skips a binary newer than its source
- **run-electron.js**: Development script to launch Electron with proper environment
- **lib/download-utils.js**: Shared utilities for downloading and extracting files
  - `fetchLatestRelease(repo, options)`: Fetches latest release from GitHub API
  - `downloadFile(url, dest)`: Downloads file with progress and retry logic
  - `extractZip(zipPath, destDir)`: Cross-platform zip extraction
  - Supports `GITHUB_TOKEN` for authenticated requests (higher rate limits)

## Key Implementation Details

### 1. FFmpeg Integration

FFmpeg is bundled with the app and doesn't require system installation:

```javascript
// FFmpeg is unpacked from ASAR to app.asar.unpacked/node_modules/ffmpeg-static/
```

### 2. Audio Recording Flow

1. User presses hotkey → MediaRecorder starts
2. Audio chunks collected in array
3. User presses hotkey again → Recording stops
4. Blob created from chunks → Converted to ArrayBuffer
5. Kiita, Parakeet or the optional Mistral API transcribes the audio
6. The text is cleaned up by the cleanup model (see Services), then pasted into the focused app

### 3. Database Schema

```sql
CREATE TABLE transcriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
  original_text TEXT NOT NULL,
  processed_text TEXT,
  is_processed BOOLEAN DEFAULT 0,
  processing_method TEXT DEFAULT 'none',
  agent_name TEXT,
  error TEXT
);
```

### 4. Settings Storage

The mic closes after recording. Users can follow the system default or pick a device. The pill hides when idle. Developer tools appear in the View menu only in development. Cleanup runs whenever a model is available. History keeps the raw transcript.

Settings stored in localStorage with these keys:

- `preferredLanguage`: Selected language code
- `agentName`: Name of the hidden assistant. Startup does not add it to the Dictionary. Cleanup ignores the setting, even in older saved templates. Existing Dictionary entries still apply until the user removes them.
- `cleanupModel`, `cleanupProvider`: The cleanup model and provider (only `gpt-6-luna` on `openai` exists). Older `reasoningModel`/`reasoningProvider` keys are migrated to these once
- `dictationKey`: Custom dictation hotkey
- `pasteLastKey`: The paste-last hotkey (empty when unset; main holds the registered one in `PASTE_LAST_KEY`)
- `onboardingCompleted`: First-run setup completion flag
- `customDictionary`: JSON array of words/phrases for improved transcription accuracy
- `toneStyleEnabled`, `toneStyles`: whether Tone & Style is on and the tone picked per kind of app (JSON, normalized by `normalizeToneStyles`). Hidden: there is no UI to change them in this release
- `emailDraftTarget`: Where email drafts open (hidden feature) (`auto`, `gmail`, `gmailSend`, `outlookWork`, `outlookPersonal`, `mailto`); an unknown value reads as `auto`

Secret keys (the BYOK API keys in `src/config/secretKeys.js`, see `SECRET_KEYS` in `environment.js`) are encrypted at rest via Electron `safeStorage` (`secretCrypto.js`) and stored as per-key files under `userData/secure-keys/`. They are loaded into `process.env` at startup by `EnvironmentManager.init()`. Renderer reads them via IPC (`get-*-key`) and writes via debounced IPC (`save-*-key`). On Linux without a keyring, secrets fall back to plaintext.

### 5. Language Support

60 languages supported, defined in `src/config/languageRegistry.json` and read through
`src/utils/languageSupport.ts`:

- Each entry has a two-letter code, label and flag
- "auto" is a 61st entry for automatic detection

### 6. Agent Naming System (hidden)

The assistant is hidden in this release, so "Hey [AgentName]" never routes a dictation to it (`agentInvoked: false` in `audioManager.js`). The code is kept:

- The agent name is stored in localStorage (`src/utils/agentName.ts`); its settings UI (`DictationAgentSettings.tsx`) is not mounted
- Standalone wake-word commands stream into the assistant panel (the address is stripped first, `stripAgentAddress`); a highlighted selection is edited in place by the dictation agent

### 7. Model Registry Architecture

`src/models/modelRegistryData.json` lists the only model: `gpt-6-luna` under the `openai` cloud provider. It has `supportsTemperature: false` (GPT-5 and newer reject `temperature`) and `supportsVision: true`.

**Key files:**

- `src/models/modelRegistryData.json` - Single source of truth for the model
- `src/models/ModelRegistry.ts` - TypeScript wrapper with helper methods
- `src/models/providerDefaultModel.ts` - `pickProviderDefaultModel()`; with no
  `defaultModel` on the provider, the first model in the array is the default

### 8. API Integrations and Updates

**OpenAI Responses API**:

- Cleanup and the chat stream use the Responses API on the ChatGPT plan (`chatgptPlan.ts`, `ReasoningService.ts`)
- Request format with an `input` array instead of `messages`; the system prompt goes in `instructions`
- No temperature parameter for newer models (GPT-5 and newer)

### 9. System Settings Integration

The app can open OS-level settings for microphone permissions, sound input selection, and accessibility:

**IPC Handlers** (in `ipcHandlers.js`):

- `open-microphone-settings`: Opens microphone privacy settings
- `open-sound-input-settings`: Opens sound/audio input device settings
- `open-accessibility-settings`: Opens accessibility privacy settings (macOS only)
- The Login Items URLs below are still in the URL map, but no IPC opens them today

**Platform-specific URLs**:

| Platform | Microphone Privacy                                                           | Sound Input                                                  | Accessibility                                                                   | Login Items                                                         |
| -------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| macOS    | `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` | `x-apple.systempreferences:com.apple.preference.sound?input` | `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility` | `x-apple.systempreferences:com.apple.LoginItems-Settings.extension` |
| Windows  | `ms-settings:privacy-microphone`                                             | `ms-settings:sound`                                          | N/A                                                                             | `ms-settings:startupapps`                                           |
| Linux    | Manual (no URL scheme)                                                       | Manual (e.g., pavucontrol)                                   | N/A                                                                             | N/A (XDG autostart entry, see `linuxAutostart.js`)                  |

**Microphone screen** (`MicrophoneRequired.tsx`, `useMicrophoneCheck.ts`):

- The app can't work without a mic, so there is no mic card in Settings. After setup, AppRouter shows this screen in place of the control panel while the mic can't be used, and keeps global hotkeys and the pill off (`setOnboardingActive(true)`)
- `checkMicrophone()` reads `check-microphone-access` (macOS and Windows `getMediaAccessStatus`; on Windows that is "Let desktop apps access your microphone"; Linux has no OS permission) and the device list. It never opens the mic. States: `ask` (macOS, not asked yet), `denied`, `restart`, `missing` (no input device)
- `restart` is macOS only: a mic denied at launch and allowed later in System Settings works only after a relaunch (`relaunch-app`)
- The screen checks again on window focus, on `devicechange` and every 2 s while shown, and goes away on its own
- Setup's "Start dictating" asks for the mic on macOS (the system prompt shows only once)
- A start in the tray creates no control panel, so the dictation window checks the mic at launch and calls `show-microphone-required`. A recording that fails with `NotAllowedError` or `NotFoundError` (`audioManager.js`) calls it too

**Microphone without sound** (`_setMicProblem` in `audioManager.js`, `onMicProblem` in `useAudioRecording.js`):

- Both microphone notices replace the idle pill at the bottom center of the active work area. The X sits inside the top right. Recording controls stay available during a recording. The sound settings button is available on Windows and macOS. These notices are neutral, since red ones go only to Logs. "We didn't catch that" stays in Logs only
- "Your microphone is muted": on Windows as soon as the mic is open, on macOS and Linux after the first check (600 ms). Also when the user mutes the mic while speaking. The words before the mute are kept. The app tries the picked mic twice and then the system default, only once per press (about 2 s). The start beep is dropped, but with open speakers the first one can come before the app knows about the mute
- "No sound from your microphone": 3 s of only zeros from the start, at the end of a recording without words after 1.5 s of zeros, or at once when every mic is dead. The noise of a quiet room is not zero. Known limit: a headset that cuts all noise can show it until the user speaks
- One notice at a time. It goes away after 10 s, at the first sound or with the next press
- Not tested with a real mute in Windows, or on a real Mac or Linux desktop

**Setup window** (`SetupWindow.tsx`, `useSetupNeeds.ts`):

- After the first setup and the microphone screen, this window opens over the control panel while Speech or Cleanup is missing, and closes by itself. The user can't close it. It shows the rows of Settings → AI Models (`inSetupWindow`: no badges, no Remove, and no word about Logs, which is out of reach). It gives no explanation; the user wants it that way
- Speech is missing without a Mistral key that works and without a local model on the disk. A key that Mistral accepted closes the window, a rejected one opens it. `get-setup-state` says what Mistral last answered about the saved key since the app started. A saved key without an answer is trusted, but an open window waits for the answer to a new key
- Cleanup is missing when nobody is signed in and Gemma is not there, or its download stopped for good. A running download closes the window. A computer that can't run Gemma has no status (`null`) or `unsupported` in it, and nobody has to sign in there
  - Someone who removed Gemma (`removed`) or signed out (`signedOut` in `chatgptStatus()`) chose no cleanup. The window stays closed, also after a restart, and the app pastes the speech model's text. A login that OpenAI ended (`expired`) opens it even if Gemma was removed before. Remove after that counts as a sign-out (`remove-local-cleanup` in `ipcHandlers.js`)
- It never opens for a start, a restart, a slow answer, a full graphics card, a rate limit, no internet, or a status that can't be read (`unknown` in `chatgptStatus()`: the login file can't be read right now)
- Global hotkeys and the pill are off only while Speech is missing. It opens after a running dictation ends, since `setOnboardingActive(true)` cancels one
- Settings stay closed under it (`ControlPanel.tsx`) and come back after it. A panel in the tray shows the window only when it is opened

### 10. Debug Mode

Enable with `--log-level=debug` or `ONLY_WHISPERS_LOG_LEVEL=debug` (can be set in `.env`, but the app rewrites `userData/.env` on a hotkey or key change and drops the line; in dev mode set it in the shell before `pnpm dev`):

- Logs saved to platform-specific app data directory
- Comprehensive logging of audio pipeline
- FFmpeg path resolution details
- Audio level analysis
- Complete reasoning pipeline debugging with stage-by-stage logging

Packaged Windows builds keep logger output off stdout/stderr by default. Launch with
`--console-logs` to opt into terminal output independently of the configured log level.
Default INFO entries are not persisted in this mode; enabling debug logging retains them
in the existing log file without enabling terminal output.

Dictation start timings also go to `userData/logs/start-timing.jsonl` at every log level.
At stop, the app saves one line with mic, pill and beep times and the output device.
It skips dictated text and window titles. At 256 KiB it keeps the newest half.
Offsets use the recording start request as zero. The hotkey and pill often come first.

### 11. Windows Push-to-Talk

Native Windows support for true push-to-talk functionality using low-level keyboard hooks:

**Architecture**:

- `resources/windows-key-listener.c`: Native C program using Windows `SetWindowsHookEx` for keyboard hooks
- `src/helpers/windowsKeyManager.js`: Node.js wrapper that spawns and manages the native binary
- Binary outputs `KEY_DOWN` and `KEY_UP` to stdout when target key is pressed/released
- On Windows, Ctrl+Win also sends `KEY_CANCEL` once if another key goes down while both are held, less than 1 second after the chord starts. Windows still receives the keys. At 1 second and later, typing leaves the recording alone.
- Hold and Tap starts show the pill and request the beep and mic together. Hold confirms after 60 ms. Chromium closes the speakers after 30 s of silence and opens one sound device at a time. So after a break the mic goes first and the beep comes with its first sound, or after 1.5 s without sound (`openMicWithCue` in `useAudioRecording.js`). The level meter (`_silenceCtx`) runs without an output device, or it would wait for the speakers too. The 16 kHz context for live Mistral needs the speakers: they give it a steady clock on a busy PC and stay open for the stop beep. So the app makes it when it loads the key (`_preloadStreamingInput`), or the first live dictation loses its first words. From the start beep to the end of the recording, `keepSpeakersOpen` (`dictationCues.js`) keeps the speakers open, so the stop beep comes at once. A shortcut cancels only the start owned by that press. It hides the pill, drops the audio without a history entry and skips paste and the stop sound. A start beep that still waits for the speakers is dropped, and they close again (`stopStartCue`). With open speakers it may already be audible. A second tap that locks a recording or a press that stops one does not own a new start.
- With Hold on, a dictation key that goes down while the last text is processed starts its recording when that ends, if it is still held (`_heldPush` in `windowManager.js`). Windows only: on Linux the paste waits until the keys are let go.

**Compound Hotkey Support**:

- Parses hotkey strings like `CommandOrControl+Shift+F11`
- Maps modifiers: `CommandOrControl`/`Ctrl` → VK_CONTROL, `Alt`/`Option` → VK_MENU, `Shift` → VK_SHIFT
- Verifies all required modifiers are held before emitting key events

**Binary Distribution**:

- Compiled from source by `scripts/build-windows-key-listener.js`, part of `compile:native`, so every `prebuild*`, `predev:main` and `prestart` chain on a Windows host builds it; neither script runs on other hosts
- Fallback: prebuilt binary from GitHub releases (`windows-key-listener-v*` tags) via `scripts/download-windows-key-listener.js`
- CI workflow: `.github/workflows/build-windows-key-listener.yml` rebuilds the prebuilt binary when `resources/windows-key-listener.c` changes on main
- `afterPack.js` fails a Windows package without the binary. A dev run without it starts with Hold unavailable (a saved Hold is reset to Tap at startup), modifier-only hotkeys refused, and `F8` as the default hotkey (`hotkeyManager.js`)

**IPC Events**:

- `windows-key-listener:key-down`: Fired when hotkey pressed (start recording)
- `windows-key-listener:key-up`: Fired when hotkey released (stop recording)

**Double-tap lock** (Hold mode, Windows and Linux, `startWindowsPushToTalk` / `handleWindowsPushKeyUp`):

- A press released within 250 ms is a tap. The recording keeps running for 350 ms; a second press in that time locks it, so releases are ignored and the next press stops it. A lone tap is cancelled, not transcribed
- A locked recording the pill already stopped is dropped on the next press, which then starts a new push. A locked stop never reports `dictation-force-stopped`, since no keys are held
- Main sends `dictation-push-locked` (true at the lock, false when it ends), and the pill draws a thin ring while a recording runs hands-free (locked, or Tap mode); a held recording keeps the plain pill (`handsFree` on `VoicePill`, styles in `dictation-panel.css`)

### 12. Custom Dictionary

- User adds words in the Dictionary view; they are stored as a JSON array in localStorage (`customDictionary`)
- Sent to Mistral as `context_bias` (`mistralRealtimeStreaming.js`) and added to the cleanup prompt (the dictionary suffix)
- The hidden voice assistant can change it with the `update_dictionary` tool
- Auto-learn (`autoLearnCorrections`, default on) adds a word the user fixes after a paste (`src/utils/correctionLearner.js`, run in main by `ipcHandlers.js`), then shows a toast with Undo and Edit. Edit opens the control panel on the Dictionary page with the word in its edit field (`open-dictionary-word`; main keeps the word until the panel asks for it, like a settings section). It skips any word Hunspell en_US (`dictionary-en`, checked with `nspell`) knows, including its endings, days, places and brands, and people's names: first names from `gender-detection-from-name` (en, it, fr, de, es, tr), first names and surnames from `@cspell/dict-people-names`, and surnames from `common-surnames` (Italy, Germany, Spain and more). So only unknown words, such as product names and team jargon, are learned. The lists load once, on the first fix that gets that far (about 210 ms)

### 13. GNOME Wayland Global Hotkeys

On GNOME Wayland, Electron's `globalShortcut` API doesn't work due to Wayland's security model. only-whispers uses native GNOME shortcuts:

**Architecture**:

1. `main.js` enables `GlobalShortcutsPortal` feature flag for Wayland
2. `hotkeyManager.js` detects GNOME + Wayland and initializes `GnomeShortcutManager`
3. `gnomeShortcut.js` creates D-Bus service at `com.raythurnvoid.OnlyWhispers`
4. Shortcuts registered via `gsettings` as custom GNOME keybindings
5. GNOME triggers `dbus-send` command which calls the D-Bus `Toggle()` method

**Key Constants**:

- D-Bus service: `com.raythurnvoid.OnlyWhispers`
- D-Bus path: `/com/raythurnvoid/OnlyWhispers`
- gsettings path: `/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/only-whispers/`

**IPC Integration**:

- `get-hotkey-mode-info`: Returns `{ isUsingGnome, isUsingHyprland, isUsingNativeShortcut }` to renderer
- UI hides activation mode selector when `isUsingNativeShortcut` is true
- Forces tap-to-talk mode (push-to-talk not supported)

**Hotkey Format Conversion**:

- Electron format: `F8`, `CommandOrControl+Shift+Space`
- GNOME format: `F8`, `<Control><Shift>space`
- Backtick (`) → `grave` in GNOME keysym format
- F13-F24 bind the keysym the active keymap gives that key (`xkbcomp -xkb $DISPLAY -`, xkb keys `<FK13>`-`<FK24>`), for gsettings and the Hold portal alike: stock xkeyboard-config sends `XF86Launch7` for F16 and has no `F16` keysym, so GNOME can't grab `F16` (#1716). A key with no keysym (`keysym_missing`, e.g. stock F19/F24) or one gsd-media-keys already binds (`keysym_reserved`, e.g. F13 → `XF86Tools` opens Settings) is refused with a message. An unreadable keymap keeps the F-key name

### 14. Hyprland Wayland Global Hotkeys

On Hyprland (wlroots Wayland compositor), Electron's `globalShortcut` API and the `GlobalShortcutsPortal` feature don't work reliably. only-whispers uses native Hyprland keybindings:

**Architecture**:

1. `main.js` enables `GlobalShortcutsPortal` feature flag for Wayland (fallback)
2. `hotkeyManager.js` detects Hyprland + Wayland and initializes `HyprlandShortcutManager`
3. `hyprlandShortcut.js` creates D-Bus service at `com.raythurnvoid.OnlyWhispers` (same as GNOME)
4. Shortcuts registered via `hyprctl keyword bind` (runtime keybinding)
5. Hyprland triggers `dbus-send` command which calls the D-Bus `Toggle()` method

**Detection**:

- Primary: `HYPRLAND_INSTANCE_SIGNATURE` environment variable (set by Hyprland)
- Fallback: `XDG_CURRENT_DESKTOP` contains "hyprland"

**Hotkey Format Conversion**:

- Electron format: `Control+Super`, `CommandOrControl+Shift+Space`
- Hyprland format: `CTRL, Super_L`, `CTRL SHIFT, space`
- Modifier-only combos (e.g., `Control+Super`) → `CTRL, Super_L`

**Bind/Unbind Commands**:

- Register: `hyprctl keyword bind "ALT, R, exec, dbus-send --session ..."`
- Unregister: `hyprctl keyword unbind "ALT, R"`
- Bindings are ephemeral (don't survive Hyprland restart) but re-registered on app startup

**Limitations**:

- Push-to-talk not supported (Hyprland `bind` fires a single exec, not key-down/key-up)
- Requires `hyprctl` on PATH (ships with Hyprland)

### 15. Voice Assistant Hotkey (hidden)

Hidden in this release and kept to restore later. `main.js` does not register a saved `voiceAgent` hotkey at startup, and the Settings UI below is not mounted. This section describes the kept code.

A dedicated global hotkey that starts a dictation whose transcript is sent straight to the voice assistant as a command — no wake word ("Hey [AgentName]") needed — and that always bypasses the cleanup model. With auto-paste enabled, a caret verified as writable at capture time (an opaque `caret` session in `selectionManager.js`, revalidated before pasting) receives the completed answer and the pill returns to idle. A dormant macOS accessibility tree reports "unknown": synthetic copy can still recover selected text, but cannot establish a safe caret destination. Unknown targets therefore stay on the panel route, since they can also be integrated terminals, pages without inputs, or fields with selections hidden by clipboard capture. A verified caret whose accessibility becomes unknown before delivery falls back the same way. Terminal and secure-field checks still apply to verified targets. On Linux the caret is verified by `linux-text-monitor --probe-editable <pid>`, which answers only for the focused field in that process's active window; the pid comes from the target (its AT-SPI pid, `xdotool`/`kdotool getwindowpid`, or `hyprctl activewindow`), and a target whose pid can't be read stays on the panel route. Otherwise the answer streams into a floating assistant panel attached to the dictation pill (there is no separate assistant window) and, with auto-paste enabled, is also copied to the clipboard for manual paste (the Copy button confirms for six seconds). The pill window is content-protected while the panel is open (the panel never appears in screen shares).

**Flow**:

1. Hotkey pressed → `voiceAgent` slot callback in `main.js` → `windowManager.sendToggleVoiceAgent()` → `toggle-voice-agent` IPC to the main window → recording capsule appears
2. `useAudioRecording.js` starts a recording with `audioManager.setVoiceAgentRequested(true)` (any other start resets it to `false`)
3. On transcription, `resolveReasoningRoute` consults `resolveDictationRouteKind()` (`src/helpers/dictationRouting.js`): a voice assistant recording always takes the agent route and never falls back to cleanup. The dictation agent's reachability only gates selection edits — a selection with the dictation agent unconfigured routes to the panel with the selected text quoted instead of editing in place
4. Standalone commands (no text selected) run through the chat pipeline (`src/components/dictation/AssistantPanel.tsx`) with the tools in `src/services/tools/`: `copy_to_clipboard`, `get_snippet` (triggers listed in the tool description, body fetched on demand), `update_dictionary` and `update_snippets` (these write through the settings store, like a UI edit). The custom dictionary and snippet triggers are added to the system prompt. Conversations persist in the `agent_conversations` table
5. Response delivery: a capture with `status: "editable"` (a focused writable non-terminal field with no selection) plus auto-paste banks a `deliverySessionId`; the completed answer is pasted via `paste-at-captured-target`, which revalidates the target and fails closed to the panel + clipboard on any change (`assistantResponseDelivery.ts`, `pasteAtCapturedTarget` in `selectionManager.js`). A follow-up spoken while the panel is already open stays panel-first. Cancelled or empty responses never paste and never touch the clipboard
6. Selection edits: highlighted text goes through the `dictationAgent` scope and is safely replaced in place. When the editor judges the command a question about the selection ("explain this") rather than a change, it answers `SELECTION_QUESTION_MARKER` (`selectionEditing.js`) and the command goes to the panel with the selection quoted, leaving the selection untouched

**Storage & IPC**:

- Env var: `VOICE_AGENT_KEY` (persisted via `environment.js`), store key: `voiceAgentKey` (no default — user opt-in)
- IPC handlers: `update-voice-agent-hotkey`, `get-voice-agent-key`
- Hotkey slot: `voiceAgent` (tap-to-toggle; GNOME-native slot via `ToggleVoiceAgent` D-Bus method, KDE via KGlobalAccel, otherwise `globalShortcut`)

**Panel**:

- Esc collapses the panel; a Copy button copies the answer; a follow-up input takes typed questions. Esc while the command is still thinking cancels it; a command whose stream ends without content settles as `agentMode.chat.emptyResponse`
- Pressing the hotkey again while the panel is open records a follow-up into the same conversation

**UI**:

- Settings → Hotkeys → "Voice Assistant Hotkey" (with cross-slot conflict validation)
- Panel conversations and in-place selection edits both run on the Voice Assistant scope (Settings → AI Models → Voice Assistant; `dictationAgent`/`dictationAgentVision`), resolved by `resolveChatStreamingInference`; the panel falls back to the `chatIntelligence` scope while the Voice Assistant scope is unreachable

**Screen Context (opt-in)**:

When "Share screen context" is enabled (Settings → AI Models → Voice Assistant → Screen Context, store key `voiceAgentScreenContext`, default off), each voice-assistant recording start captures the display the cursor is on and attaches it to the request as a base64 JPEG (long edge ≤ 1568 px).

- Capture: `src/helpers/screenContextCapture.js` (main process; `screen.getCursorScreenPoint` + `desktopCapturer`). macOS requires the Screen Recording TCC permission (`useScreenRecordingPermission` hook + `PermissionCard` in `DictationAgentSettings`); Windows/Linux X11 need no permission; Linux Wayland is unsupported (capture silently skipped)
- Encoding: `encodeWithinBudget()` walks a JPEG quality ladder (82 → 70 → 55), then falls back to a 1024 px resize, keeping the payload under `MAX_ENCODED_BYTES` (1.5 MB ≈ 2.05M base64 chars, inside the API's 2.8M cap). Each rung re-encodes the original bitmap, so quality drops never compound. A screen that still won't fit is dropped
- Trigger: `useAudioRecording.js` calls `audioManager.beginScreenContextCapture()` at recording start (fire-and-forget); `consumeScreenContext()` (3s guard) is awaited when the request is built. The dictation overlay gets `setContentProtection` while the setting is on so the pill never appears in captures
- Routing: the press-time screenshot is re-decided against the model that will actually answer. It attaches only when the chat model's provider client is image-wired (`supportsImages` on the `InferenceProvider`) and the model has `supportsVision` in `modelRegistryData.json`. Dropping the image never fails the command
- Privacy: screenshots live only in renderer memory for one request — never written to disk, stored in history, or logged (loggers emit `hasScreenContext` booleans only)
- IPC: `capture-screen-context`, `check-screen-recording-access`, `request-screen-recording-access`, `screen-context-set-enabled`

**Tests**: `test/helpers/dictationRouting.test.js`, `test/helpers/screenContextCapture.test.js` (run with `node --test`)

### 16. Tone & Style (hidden)

Hidden in this release and kept to restore later. `useAudioRecording` never starts the app capture, and `ToneStyleSection.tsx` is not mounted. This section describes the kept code.

Dictation cleanup writes in the tone the user picked for the kind of app they are dictating into: personal messages (formal, casual, very casual), work messages, email and everything else (formal, casual, excited). Off by default (cleanup keeps the speaker's own tone); turned on by the Tones & voices switch in Settings > Tone & Style. The assistant also writes drafts in the tone of the kind of text the request is for. Translation keeps its source's tone.

- **Detection** (main, at dictation start): `capture-dictation-app-category` reads the captured target through `selectionManager.getTargetAppContext()` and classifies it with `toneAppCategories.js`. macOS: `macos-text-monitor --app-context <pid>` prints the app name, bundle id, focused window title (accessibility, no Screen Recording needed) and, for a browser page, the URL host. Windows: `windows-fast-paste --detect-only` also prints `WINDOW_TITLE` (an older helper without it classifies by exe only). Linux: the window title is read on demand (`xdotool`/`kdotool getwindowname`) or taken from Hyprland's active window; an AT-SPI target's comes from `linux-fast-paste --atspi-target` (`WINDOW_TITLE_B64`, the active window's accessible name; an older helper prints none). Titles are kept beside the captured target (`_targetTitles`), never on it, since capture results reach the renderer. A browser (and a Windows UWP frame) is judged by its page or app title (its host, else the site name the title ends with; on a host not listed, only a site name the host carries, so a Notion page titled "Hey" stays `other`); native apps by whole-token app identity. Titles and hosts never leave the main process or reach the logs; only the category does
- **Cleanup**: `audioManager.beginToneStyleCapture()` starts the app capture (no caller in this release; `useAudioRecording` called it at recording start); the cleanup route's `consumeToneStyle()` (1.5 s guard, unknown app reads as `other`) puts `toneStyle` on the reasoning config, and the cleanup prompt gets `appendToneStyleSuffix` (`src/config/prompts/toneStyle.ts`) after the dictionary suffix (English in every locale)
- **Assistant and chat**: `getAgentSystemPrompt`'s `writingStyle` option adds a WRITING STYLE block (`buildWritingStyleBlock`) to every chat surface's prompt while Tone & Style is on: the model works out from the request, the recipient and the tool (an `email_draft` body is an email) which kind of text it writes, and uses the user's tone for it; its own answers keep its voice, a tone the user asks for wins, and code is never restyled. A voice-assistant answer pasted at a verified caret writes its reply for that app (text written through a tool, such as an `email_draft` body, still takes its own kind's style): `processAgentCommand` consumes the capture and banks `deliveryAppCategory`, which reaches the send as `destinationAppCategory` through the paste delivery. Before pasting, `deliverAssistantResponse` replaces the answer's em dashes, except in ranges (which take an en dash), code, links and non-Latin scripts. Selection edits get one sentence (`selectionEditToneSentence`) that applies the selection's app style only to a prose rewrite asked for without a tone. The desktop builds every agent prompt itself, so the API needs nothing here
- **UI**: Settings > Tone & Style (`settings/ToneStyleSection.tsx`) has a Tones & voices switch (`toneStyleEnabled`); while it's off, the picks and Save Changes are grayed out. App badges live in `src/assets/icons/apps/`

### 17. Plugins

A plugin is a folder in `userData/plugins` with `only-whispers-plugin.json` and a JavaScript file. The user turns it on in Settings → Plugins. A dictation made with the plugin's own hotkey goes to the plugin and is not pasted. The guide for authors is `docs/plugins.md`; keep it true when you change the API. The example is `examples/plugins/t3code`, which also comes with the app.

- **State** (`pluginManager.js`, `userData/plugins.json`): the picked keys and, while a plugin is on, the SHA-256 of its files. Before each start of the process and each time Settings lists the plugins, the hash is checked. A changed file turns the plugin off, with one message (`plugin-files-changed`). `data`, `.git`, `node_modules`, `.DS_Store`, `Thumbs.db` and `desktop.ini` don't count. Main shows the Turn on dialog itself, so no page can click it. The files that the app wrote (`written`, below) need no dialog
- **The T3 Code plugin** (`_writeAppPlugin` in `pluginManager.js`): the app ships `examples/plugins/t3code` and at each start writes it to `userData/plugins/t3code` when that folder is missing. There it is a plugin like any other, off until the user turns it on, and an example that people copy, so keep its files easy to read. `written` in `plugins.json` is the hash of the files the app wrote. An app update replaces the files (`replaceFiles`) only while they still have that hash; then the plugin stays on and `data` stays. A folder that the user changed or made is never touched. A replace that was cut is undone at the next start (`cleanUp`). When `plugins.json` is lost, a `t3code` folder with exactly the shipped files counts as the app's one, turned off. When another program holds `plugins.json` at a start (`isStateHeld`), nothing is saved until the next start, since a save would replace the state of all plugins. Up to 0.1.65 the plugin ran from the app's folder with the id `app-t3code` and its data in `userData/plugin-data`; the first start moves its state and data. If the user has an own `plugins/t3code`, the app's one goes to `plugins/app-t3code`. The shipped folder is in `asarUnpack`, and `afterPack.js` fails a build without it
- **Process** (`pluginHost.js`): one `fork` of the app's Electron as Node per plugin, running `pluginRunner.mjs` (in `asarUnpack`). Main holds the API keys in `process.env`, so the plugin gets only the variables in `ENV_NAMES`. Never pass the whole environment on. Limits: 10 s to load, 60 s per dictation; then the process and its programs are killed. A call from the plugin's page has 30 s and never kills the process, which can be sending a text. A new process waits for the end of the old one
- **Order**: dictations wait in one queue per plugin. Turn off and changed files end all of them: the running one gives `stopped` (the text may have arrived), the waiting ones `off` (not sent). Each Turn on has a new `run` number, which travels with the recording, so a text from before a Turn off is never sent
- **Targets**: the places a text can go. The plugin gives the list with `app.setTargets`; the app keeps it and the chosen one in `plugins.json` and does the switch itself, so it works while the plugin is busy, loads or crashed. The words go to the target on the pill when the user stops speaking: `useAudioRecording.js` fixes it at the first request to stop (`openPluginRef`), and `onDictation` gets its id
- **Hotkeys**: slots `plugin:<plugin id>:<hotkey id>`. `_findSlotConflict` also refuses a pair with a plugin key when one has all keys of the other (`F9` and `Control+F9`), since the key listener ignores extra modifiers. The start calls in `windowManager.js` carry `{ slot, run, name, title, type, target }` to the pill window. With Hold on, only the key that started a recording ends it when a plugin key is involved (`isOtherHotkeyRecording`). On GNOME, KDE, Hyprland and for a single key on macOS, a plugin hotkey is press to start, press to stop. A `next-target` hotkey goes one target on per press (`pressNextTarget`), never starts or stops a recording, and works during one. On Windows and Linux the native key listener watches it in Hold and in Tap, and then `globalShortcut` ignores it, so one press is one step. While no listener runs, `globalShortcut` counts. Both listeners must know every key in `HotkeyInput.tsx`: with an unknown one they watch only its modifiers (a test compares the names). Plugin changes emit `plugin-hotkeys-changed`, never `hotkey-changed`, which would cut a running Hold
- **Delivery** (`useAudioRecording.js`): the plugin is kept by `recordingId`, so a normal dictation can't go to a plugin. The text goes to the clipboard and Home first, then to the plugin. The dictation doesn't wait for the answer, since the recording's safety copy stays until it ends. A failure shows a normal toast (a red one goes only to Logs) that says where the text is. Retry, Upload, recovery and paste last never reach a plugin
- **Page** (`settings/PluginPage.tsx`, `src/utils/pluginPage.ts`): the plugin's `page` is one HTML file, shown in Settings in a frame with `srcdoc` and `sandbox="allow-scripts"`, so it can't reach the app. The two only send messages, and only messages from that frame count. `buildPluginPage` adds the CSP, the font, the colors and `window.plugin`. The CSP stops the page from loading anything, and `will-frame-navigate` in `windowManager.js` stops the frame from opening a website. Don't promise more: WebRTC still works in the frame, and the plugin's own code has full internet access. While a frame loads, `webContents.isLoading()` is true and `did-finish-load` doesn't come, so use `isLoadingMainFrame()` for the control panel
- **IPC**: `get-plugins`, `turn-on-plugin`, `turn-off-plugin`, `set-plugin-hotkey`, `get-plugin-page`, `choose-plugin-target`, `call-plugin-page` and `open-plugins-folder` only from the control panel's top frame, `send-to-plugin` only from the pill's. `plugin-target` goes to both windows

### 18. Phone dictation

The user speaks into the keyboard of our phone app (its own repo, `only-whispers-mobile`). The phone sends the sound to this PC, and this PC sends the clean text back. Off until the user turns it on in Settings → Phone. `CONTRACT.md` in the phone repo has the messages and the rules. Change both sides together.

- **Network** (`phoneReceiver.js`): iroh (`@number0/iroh`), direct in the local network, with no servers of the iroh company. Our own build of it asks no router to open the port to the internet (see "Own iroh build"). Only IPv4 devices in the networks of this PC can connect (`isNear`), and the QR code has only its addresses there. A VPN is not such a network, since strangers are in it (`phoneNetworks.js`: no MAC address, or one of the TAP driver). Known limit: some company VPNs have a normal MAC address and count as a network of this PC. Some VPN programs, for example NordVPN, can block all local devices while they are on, and the app can’t see that. Wi-Fi and a USB cable to the phone can be there at once: both count, and the phone goes on over the one that is left. But a dictation is lost when its network goes away while the user speaks, since iroh does not switch. Others get only a short answer (55 to 79 bytes) to each packet with an unknown version, which iroh sends before our code runs. This rule holds only for the first packet: iroh then tells each connected device all addresses of this PC, also the one in a VPN and also when we refuse the device, and it can move an open connection to that way. iroh 2.0.0 has no switch for it. The data stays encrypted, and only a paired phone can dictate. UDP port 42158, or the first free one of 42160–42167. Port 42159 answers a phone that searches for this PC, also only from its own networks. Known limit: with two Windows accounts signed in at once, the app that starts second does not get this port, and Settings don't say so. iroh checks the key of the other device before our code runs. A phone that is not on the list gets 403 before anything is read. Removing a phone closes its open connections. One address can have 3 connections without a known ID, all together 20. A phone can have 10 connections (then `too many`), 2 dictations at once (then `busy`) and one stream for each connection (then `one stream`). So 7 strange addresses in the same network can keep paired phones out as long as they go on (accepted). When many are open, iroh first asks for a proof of the sender's address (`retry`), since a false one is easy to send. Never ask each phone: with two networks at once its connect then fails now and then. A packet that `isNear` refuses ends the whole connect, also when the phone tries a good address at the same moment. So the phone app makes a new iroh endpoint for each connection, since an old one tries all old addresses too, and tests must do the same. `relay` in the state file is for later and has no UI
- **Windows Firewall** (`phoneFirewall.js`): Windows lets a phone in only with a rule. The ports open only when a rule for exactly this program fits: our own ("Only Whispers phone"), or another Allow rule without any limit, for example the one that Windows makes after its own question. Such a rule is often only for one type of network (Public or Private), so it must have the type of every network where a phone can be now (not a VPN; the network of WSL has no type in Windows). Without a network the next type is not known: closed ports then open only with a rule for private and public networks, and open ones stay open. Windows can change the type of the same network. So every 10 s `checkNetwork` looks for a new line in the network log of Windows (`wevtutil`, 0.06 s), which also comes after sleep. After one, the rules are checked again, and the ports close or open by themselves. A wide rule also lets the internet in, and then `isNear` is the only limit to the home network. The order matters: an open port without a rule makes Windows show its own question, and a Cancel there makes a Block rule, which wins over ours. Each start reads the rules from the registry (no administrator, 0.15 s, the same words in every language). Without a rule that fits, Settings shows a row with Allow, and only that click starts one `netsh` as administrator. A Block rule for the program shows "Windows blocks Only Whispers"; the app never deletes a rule. A read that fails is tried again every 5 s, with one line in Logs. Our rule: UDP 42158–42167, only from the same network, private and public networks. The check looks only at its name. So in a company network (Domain), or after somebody changed the rule, the app thinks that phones can connect (accepted). The uninstaller can delete it only when it is elevated. Tests never run `netsh`
- **Notice when Windows keeps the phone out** (`checkCutOff` in `phoneDictation.js`): one notice above the pill, "Your phone can't reach this computer", with a button to Settings → Phone. It comes only with a paired phone, and only when two checks in a row (5 s apart) find no rule that fits or a Block rule: after sleep Windows needs some seconds to know the type of the network. Without a network nothing changes. It stays until the user closes it or a phone can connect again (two checks too), and after a close it does not come back for the same problem. Main holds it back while a dictation runs (`_showPhoneCutOff` in `ipcHandlers.js`), since it changes the size of the pill's window
- **Process** (`phoneReceiverProcess.js`): the network part runs in its own process, only while the switch is on, since iroh frees its ports only when its process ends. It gets the short environment of the plugins (`pluginEnv`), so no API keys. When off, iroh is not loaded and no port is open. After a crash it starts again in 5 s. A start that fails or takes over 60 s is tried again after 5 s, 1 minute and then every 5 minutes, with one line in Logs. Settings does not say that it waits, and a start that hangs locks the switch for up to 60 s. Without a safe place for the key it is not tried again, since a Mac would ask for the keychain each time
- **Lost port** (`watchPort` in `phoneReceiver.js`): after a larger network change iroh closes its port and opens it again. When Windows still holds the port, that fails, and iroh tries again only after the next larger change (net-tools issue 200). The search on port 42159 still answers then, but no phone can connect. So every 15 s the process sends iroh one packet with an unknown version. After 3 questions without an answer in 2 s each, it ends (a question that this PC can't send doesn't count), and the restart after a crash opens a new port. This never happens while a phone is connected or pairs, or while the QR code is valid. So then a lost port stays for up to 5 minutes. Don't check by opening the port for a moment: that can cause the same fault
- **State** (`phoneDictation.js`, `userData/phone-dictation.json`): the switch, the paired phones (ID, name, date) and the secret key, encrypted with `safeStorage`. A key that can't be read means a new key and an empty list, so the phones pair again
- **Pairing**: Settings shows a QR code with the ID, the addresses and a random 128-bit code. It works once, for 5 minutes, and only while it is on the screen (the panel in the tray sends `control-panel-hidden`)
- **Pairing nearby** (`pairNear` in `phoneReceiver.js`): the way without the camera, on exactly as long as the QR code is valid. The phone finds this PC with an open search, both screens show the same 6 digits, and the user confirms on both. The digits are a hash of both IDs and two random numbers. The phone sends a hash of its number first and the number itself only after it has the one of this PC, so nobody can choose a number that fits. Never change the order of these messages. Limits against a stranger in the same network: 5 tries for each QR code (counted before the digits), one phone at a time, the name of the phone comes to the list only after the click here, a click counts only for the digits that were on the screen, and "Codes match" waits a second after new digits. The phone is saved first and then gets the last message. A Cancel after it, or a connection that ended before it, brings the old list back (`takeBackPhone`). So does "They don't match" here, until the last word of the phone: somebody in the middle confirms at once and can then hold the connection for 35 s. So the digits stay on the page until that word, also when the code is used up. When the connection is lost there, the phone stays on the list and the page says so. With somebody in the middle, a user who confirms on the phone too early saves a false computer there. So the page says only that this computer saved nothing, and after "They don't match" also to look at the phone. When the 5 tries are used up, the page says that only the QR code works (`isOff`), next to the last result. A stranger who holds the one place shows nothing (accepted). The digits go only to the control panel (`phone-near-changed`), never to a log
- **Dictation**: the text goes only to the phone. No paste, clipboard, pill or sound. It can hold control characters, since nothing here removes them, so the phone must. The sound is cut at pauses into pieces of at most 28 s, which are written while the user speaks, one at a time for all phones. They are WAV files of the app, which `parakeetWorker.js` reads without FFmpeg (`readOwnWav`): on a busy PC its start alone took 1 to 3 s. The files are in `userData/phone-pieces`, which is deleted at each start and quit. A dictation on this PC goes first: before each piece and before the cleanup the phone waits, and a running phone cleanup stops and starts again later. The phone waits 120 s after Stop, so the answer goes out after 100 s at the latest: the text without cleanup, `busy` or `failed`
- **Cleanup**: runs in the pill window (`usePhoneCleanup.ts`), with the same function as Retry and Upload (`cleanSavedText.ts`). `background` in the reasoning config keeps it off the sockets that a normal dictation has warmed up. `cancel` in `localCleanup.js` ends one Gemma request without a restart
- **History**: a phone dictation is saved like a normal one, with its sound (`_savePhoneDictation` in `ipcHandlers.js`, the only place). After Stop a lost connection keeps it, and one without a text (also `no_speech`) stays in Home for Retry. Cancel on the phone deletes the row and the sound. Only close code 1 with `cancelled` is a Cancel. It can come right after the answer, so the receiver waits up to 5 s until the phone closes the connection
- **Always read to the end**: the phone reads the answer only after Stop, and it hangs after about 39 s of sound that nobody takes. So the receiver also reads on after `busy`, `too_long` or a bad header, and keeps nothing. When the app closes, the last answers still go out (1 s at most)
- **Log**: `userData/logs/phone-dictation.jsonl` has events, times and sizes, never text, names, IDs or addresses. After Stop: `speechMs`, `cleanupMs`, and `answerMs` until the phone has the text. `no_speech`: no words were heard. `failed`: any other error
- **Speech model**: the same as for Retry and Upload, so with a Mistral key the sound goes to Mistral. With a ChatGPT sign-in the text can go to Luna. The page says both. English only for now
- **Own iroh build**: iroh asks the router to open its port to the internet (UPnP), and that entry stays for up to 2 hours after a stop. JavaScript has no switch for it (iroh-ffi issue 305), so we build the native file ourselves with one more line (`resources/iroh/no-router-port.patch`). The Windows file also works without `VCRUNTIME140.dll`, which a new Windows does not have. The files are in the GitHub release `iroh-v2.0.0-1` of our repo. `scripts/download-iroh.js` has their SHA-256 and puts the right one in the place of the npm file, in each `compile:platform` (dev mode, builds and the Test workflow). `afterPack.js` fails a build with any other file. We have files for Windows x64, Mac arm64 and Linux x64. Other systems keep the npm file in dev mode and can't be packed
  - Update: change the version in `package.json`, the commit in `build-iroh.yml` (and the patch, if it no longer fits), and push. The workflow "Build iroh" makes the three files and prints their SHA-256. Publish them as a new release (`gh release create iroh-v<version>-<number> --latest=false`, and the same flag with `gh release edit --draft=false`, since installed apps look for updates in the latest release), and put the version, the release and the SHA-256 into `download-iroh.js`. Until then `pnpm run compile:platform` stops with an error
  - When issue 305 is solved, turn the router off in `phoneReceiver.js` and delete the patch, the workflow, the script and the check. Test the npm file on a Windows without `VCRUNTIME140.dll` first
- **Packing**: the native part of iroh, `phoneReceiver.js` and `phoneNetworks.js` are in `asarUnpack`, and `afterPack.js` fails a build without them. Without the native file, or on Linux without a keyring, the app still starts, and Settings shows an error
- **IPC**: `get-phone-dictation`, `set-phone-dictation-enabled`, `allow-phone-in-firewall`, `remove-phone`, `start-phone-pairing`, `stop-phone-pairing` and `answer-phone-digits` only from the control panel's top frame, `phone-text-cleaned` only from the pill's. `phone-dictation-changed` goes to all windows

## Development Guidelines

### Internationalization (i18n) — REQUIRED

All user-facing strings **must** use the i18n system. Never hardcode UI text in components.

**Setup**: react-i18next (v15) with i18next (v25). Translation files in `src/locales/{lang}/translation.json`.

**Supported languages**: en, es, fr, de, pt, it, ru, ja, ar, zh-CN, zh-TW

**How to use**:

```tsx
import { useTranslation } from "react-i18next";

const { t } = useTranslation();
// Simple: t("sidebar.home")
// With interpolation: t("some.key", { model: "Voxtral" })
```

**Rules**:

1. Every new UI string must have a translation key in `en/translation.json` and all other language files
2. Use `useTranslation()` hook in components and hooks
3. Keep `{{variable}}` interpolation syntax for dynamic values
4. Keep brand names, technical terms, format names, and the shared assistant `fullPrompt` in English. Edit the default `cleanupPrompt` in the English bundle only. Keep its former translations so upgrades can recognize saved copies. Translate `translatePrompt`, `dictionarySuffix`, and `screenContextSuffix` per locale. Update `CURRENT_DEFAULT_PROMPT_HASHES` in `src/config/retiredPrompts.js` when a tracked default changes.
5. Group keys by feature area (e.g., `settingsPage.*`, `sidebar.*`)

### Image and Icon Assets — REQUIRED

Raster UI assets live in `src/assets/`. Vector provider/brand marks live in `src/assets/icons/`.

UI icons come from `src/components/icons/` (vendored Nucleo core outline components behind lucide-style names, e.g. `import { Check, Loader2 } from "../icons"`). To add one, map a name to a Nucleo label in `src/components/icons/nucleo-map.json` and run `node scripts/sync-nucleo-icons.js`; never import from `lucide-react` or a machine-local Nucleo path. Icons outside that set are drawn by hand in `src/components/icons/primitives.tsx`, which the generated `index.ts` re-exports.

**Typography**: `--font-family-sans` is the bundled Noto Sans; `--font-family-display` uses the same stack.

**Rules**:

1. **Always `import` the asset**; never write a literal path like `/assets/foo.webp`. Packaged builds load the renderer from a `file://` origin, so root-relative paths resolve to nothing. Importing lets Vite fingerprint the file and rewrite the URL:

   ```tsx
   import appIcon from "@/assets/icon.png";
   <img src={appIcon} ... />;
   ```

2. **WebP, lossless** for UI art with hard edges or alpha — `cwebp -lossless -z 9 -alpha_q 100 in.png -o out.webp` (roughly 40–55% smaller than PNG). Reserve lossy for photographic art.
3. **Author at 2x the CSS slot** and no larger (a 44px slot gets an 88px asset). Retina-sharp without paying for pixels that get downscaled away.
4. **Bake rounded corners into the artwork as transparency** rather than adding a CSS `rounded-*` on the `<img>` — CSS rounding on top of already-rounded art clips the corners twice.
5. **Decorative images take `alt=""` plus `aria-hidden="true"`.** Most icons sit beside a visible label that already names them (e.g. the permission rows), so a descriptive `alt` makes screen readers announce the same thing twice. Only write real `alt` text when the image is the _only_ source of that information.
6. **Always set explicit `width`/`height`** matching the CSS size, to reserve layout space before decode. Add `decoding="async"` and `draggable={false}` (in Electron a draggable image can be dragged out of the window).
7. **Assets under 4 KB are inlined** by Vite as base64 data URIs, so they will not appear in `dist/assets/`. Grep the JS chunks for `data:image/webp;base64,` before concluding an asset went missing.

### Adding New Features

1. **New IPC Channel**: Add to both ipcHandlers.js and preload.js
2. **New Setting**: Update useSettings.ts and SettingsPage.tsx
3. **New UI Component**: Follow shadcn/ui patterns in src/components/ui
4. **New Manager**: Create in src/helpers/, initialize in main.js
5. **New UI Strings**: Add translation keys to all 11 language files (see i18n section above)
6. **New Sidecar Binary**: For a bundled runner, add the download to the build scripts. For an optional runner, download it from Settings. For Unix, give the child its own process group with `detached: process.platform !== "win32"`. Write the PID with `sidecarPidFile.write(name, child.pid)` after spawn and clear it on close. Add its name to `EXPECTED_BINARY_FRAGMENTS` in `sidecarReaper.js` and register its shutdown in `main.js`. The Windows GPU speech and local cleanup runners use this pattern.

### Testing Checklist

- [ ] Ctrl+Win dictation pastes into the focused app (hold, and the double-tap lock), and its text stays on the clipboard
- [ ] The pill shows the right states, and its cancel X works
- [ ] With mic access off or no mic, the microphone screen shows and dictation stays off
- [ ] Retry and Upload work from Home
- [ ] Custom dictionary words are recognized
- [ ] Cleanup runs on the ChatGPT plan, and the raw transcript is pasted when it fails or you are signed out
- [ ] Test GNOME / Hyprland / KDE Wayland hotkeys (Linux)
- [ ] A plugin's hotkey sends the text to the plugin, and the normal hotkey still pastes
- [ ] Phone dictation: pair with the QR code, and nearby with the 6 digits, dictate, and the text comes back to the phone. A removed phone is refused
- [ ] Before a release, on Windows: `test/helpers/phoneReceiver.test.js` passes, above all "only devices in the networks of this PC get an answer" (`isNear`)
- [ ] The T3 Code plugin: add a chat in Settings, switch with Next chat before and during a recording, and the text goes to the chat on the pill
- [ ] No errors in the Logs view

Hidden features (the voice assistant, Tone & Style) are not in this list. Test them when they come back.

### Speed and Accuracy Work

- For any work on how fast or how accurate a dictation is (Mistral delay, Luna cleanup, early send, paste), use the `measure-dictation-speed` skill (`.claude/skills/measure-dictation-speed/`). Read its `FINDINGS.md` first: it has every result measured so far and the ideas already ruled out.
- Measure before and after a change, on the user's real recordings (`userData/audio/`), and report medians with the number of runs.
- The main test for a change after key release is the skill's replay (section 4 of `SKILL.md`): it streams the user's recordings to Mistral at real-time speed through the app's own socket code, with and without the change, one run after the other. It needs no mic and no help from the user, only a ChatGPT token less than an hour old.
- Keep the skill current: when you measure or learn something new, update `FINDINGS.md` and `SKILL.md` in the same task. Commit them with `git add -f` (`.gitignore` keeps `.claude/` local).
- Never commit the user's recordings or transcripts, and never refresh the ChatGPT token from a script (the app would be signed out).

### Common Issues and Solutions

1. **No Audio Detected**:
   - Check FFmpeg path resolution
   - Verify microphone permissions
   - Check audio levels in debug logs

2. **Transcription Fails**:
   - Check the local model in Settings. For live transcription, also check the optional Mistral key
   - Check the network, and the Logs view for the provider error
   - Upload refuses files over 25 MB

3. **Clipboard Not Working**:
   - macOS: Check accessibility permissions (required for AppleScript paste)
   - Linux: Native `linux-fast-paste` binary (XTest) is tried first, works for X11 and XWayland apps
     - X11: xdotool fallback if native binary unavailable
     - Hyprland Wayland: wtype → sendshortcut → uinput/ydotool
     - Sway/wlroots Wayland: wtype → uinput/ydotool
     - COSMIC Wayland: wtype for a detected terminal → uinput/ydotool
     - GNOME/KDE Wayland: portal keysyms (Shift+Insert on KDE, except Warp) → uinput/ydotool
     - Physical Wayland fallbacks use Shift+Insert to avoid layout-sensitive KEY_V
   - Windows: native windows-fast-paste, then PowerShell SendKeys (built-in)

4. **Build Issues**:
   - Local Windows builds must use `electron-builder.unsigned-win.json` (see Development process)
   - ASAR unpacking needed for FFmpeg

5. **Windows Push-to-Talk Binary**:
   - Compiled from `resources/windows-key-listener.c` whenever `compile:native` runs on a Windows host (`prebuild:win`, `predev:main`, …); the prebuilt binary download from GitHub releases is the fallback
   - If neither compiling nor the download produces it, `afterPack.js` fails the Windows build; an unpackaged dev run starts without it, with Hold and modifier-only hotkeys unavailable and `F8` as the default hotkey
   - To compile locally: install Visual Studio Build Tools or MinGW-w64
   - CI workflow (`.github/workflows/build-windows-key-listener.yml`) rebuilds the prebuilt binary when `resources/windows-key-listener.c` changes on main

### Platform-Specific Notes

**macOS**:

- Requires accessibility permissions for clipboard (auto-paste)
- Requires microphone permission (prompted by system)
- Uses AppleScript for reliable pasting
- Notarization needed for distribution
- Shows in dock with indicator dot when running (LSUIElement: false)
- System settings accessible via `x-apple.systempreferences:` URL scheme
- **Launch at login**: `setLoginItemSettings()`, which routes through `SMAppService` on macOS 13+. `openAsHidden` is deprecated and does nothing, so `wasOpenedAtLogin` is what sends a login launch to the tray. An item can register and still report `status: "requires-approval"` until the user allows it under System Settings → General → Login Items

**Windows**:

- No special accessibility permissions needed
- **Window buttons**: the control panel has no title bar (`titleBarStyle: "hidden"`), and Windows draws its own minimize, maximize and close buttons over the page's top bar (`titleBarOverlay` in `windowManager.js`, also on Linux), so the snap layouts menu works. The bar stops before them with `env(titlebar-area-*)` (`ControlPanelTopBar.tsx`)
- Microphone privacy settings at `ms-settings:privacy-microphone`
- Sound settings at `ms-settings:sound`
- NSIS installer for distribution
- **Installed name**: the Start menu and desktop shortcuts and the Apps list say "Only Whispers" (`nsis.shortcutName`, `nsis.uninstallDisplayName`). Keep `productName` as `only-whispers`: Electron names the user data folder after it, so changing it would lose every user's keys, settings and history. An update renames the old `only-whispers` shortcuts
- **Launch at login**: `HKCU\...\Run` entry written by Electron, named after the AppUserModelId, carrying `--hidden` so a login launch goes to the tray
  - Read the state from `executableWillLaunchAtLogin`; `openAtLogin` misses a startup app disabled from Task Manager or Settings
  - `resources/nsis/installer.nsh` removes the `Run` and `StartupApproved\Run` values on uninstall (but not on update), which Electron itself never cleans up
- **Tray identity**: signed production builds pass a permanent GUID to `new Tray()` (`tray.js`) so Windows keeps the user's tray placement across updates. Never change the GUID
  - Windows binds an unsigned executable's GUID to its path, so the GUID is gated on the `windowsTrayIdentity` marker in `extraMetadata`
  - Today both `electron-builder.json` and `electron-builder.unsigned-win.json` set the marker to `false`, so no build uses the GUID yet. Set it to `true` in `electron-builder.json` only once every Windows build is signed. Unsigned Windows builds use `electron-builder.unsigned-win.json`, which keeps it `false` and turns off forced signing
- **Push-to-Talk**: Native key listener binary (`windows-key-listener.exe`) enables true push-to-talk
  - Uses Windows Low-Level Keyboard Hook (`WH_KEYBOARD_LL`)
  - Supports compound hotkeys (e.g., `Ctrl+Shift+F11`)
  - Compiled from source during the build, with the prebuilt GitHub release binary as fallback (see section 12, Binary Distribution)
  - `afterPack.js` fails a Windows package without it

**Linux**:

- Multiple package manager support
- Standard XDG directories
- AppImage for distribution
- No standardized URL scheme for system settings (user must open manually)
- Privacy settings button hidden in UI (not applicable on Linux)
- Recommend `pavucontrol` for audio device management
- **GPU compositing**: on, as on Windows, except whenever an NVIDIA kernel module (proprietary or open, any version) is loaded (`linuxGpuCompositing.js`, `/proc/driver/nvidia/version`): it flickered transparent windows in #203, Chromium's blocklist doesn't catch it, and explicit sync (driver 555+, Xwayland 24.1+, compositor support) can't be checked before app ready. Anyone else can turn it off with `--disable-gpu-compositing` in `only-whispers-flags.conf`, read by the packaged launcher (`scripts/lib/linux-launcher.js`). The mode is logged at startup, which only reaches the log file at `--log-level=debug`
- **Backdrop blurs**: Linux can still composite on the CPU, where a large blur is redrawn on every repaint above it (#2298):
  - On Linux (`ui/overlayBlur.ts`), the full-window dialog overlays (shared `Dialog`, Settings) skip their default backdrop blur; a blur passed through `overlayClassName` still applies
  - Settings cards (`SettingsPanel`), the Settings selects and the `LanguageSelector` trigger sit on an opaque pane, so they carry no blur on any platform
- **Launch at login**: XDG autostart entry at `~/.config/autostart/only-whispers.desktop` (see `linuxAutostart.js`), since Electron's `setLoginItemSettings()` does nothing on Linux
  - `isAutostartEnabled()` sees an entry disabled from GNOME Tweaks or KDE's autostart editor (there is no Settings toggle today)
  - "Start minimized" is handled app-side by the `startMinimized` setting, not by the desktop entry
- **Clipboard paste tools** (at least one required for auto-paste):
  - **X11**: `xdotool` (recommended)
  - **Hyprland Wayland**: `wtype`, then `hyprctl` sendshortcut (avoids the sendshortcut stuck-modifier bug when wtype is installed)
  - **Sway/wlroots Wayland**: `wtype` (requires the virtual keyboard protocol)
  - **COSMIC Wayland**: `wtype` for terminals (Warp has no Shift+Insert paste); other windows paste with uinput Shift+Insert. Settings asks for `wtype` there once something else pastes (`needsWtype` in `src/utils/linuxPasteTools.ts`), but `checkPasteTools` never reports it as the method
  - **GNOME/KDE Wayland**: RemoteDesktop portal keysyms (Shift+Insert on KDE, except Warp), then uinput/ydotool
  - **Wayland physical fallback**: Shift+Insert avoids layout-sensitive KEY_V; `ydotool` requires the `ydotoold` daemon
  - Terminal detection: Auto-detects terminal emulators and uses Ctrl+Shift+V
  - Fallback: Text copied to clipboard with manual paste instructions
- **GNOME Wayland global hotkeys**:
  - Uses native GNOME shortcuts via D-Bus and gsettings (no special permissions needed)
  - Hotkeys visible in GNOME Settings → Keyboard → Shortcuts → Custom
  - Default fallback: `F8` when `Control+Super` cannot be registered
  - Push-to-talk unavailable (GNOME shortcuts only fire single toggle event)
  - Falls back to X11/globalShortcut if GNOME integration fails
  - D-Bus transport: `@homebridge/dbus-native` (pure JavaScript, no native addons)

## Code Style and Conventions

- Use TypeScript for new React components
- Follow existing patterns in helpers/
- Descriptive error messages for users
- Comprehensive debug logging
- Clean up resources (files, listeners)
- Handle edge cases gracefully

## Performance Considerations

- Audio blob size limits for IPC (10MB)
- Temporary file cleanup
- Process timeout protection (5 minutes)

## Security Considerations

- API keys and the ChatGPT login are encrypted at rest via Electron `safeStorage` → OS keychain (Keychain / DPAPI / libsecret), stored as per-key files in `userData/secure-keys/`. Linux without a keyring falls back to plaintext (Electron default).
- Context isolation enabled
- No remote code execution
- Sanitized file paths
- Limited IPC surface area
