<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/logo-dark.png" />
    <img src=".github/logo-light.png" alt="Only Whispers" width="432" height="144" />
  </picture>
</h1>

<p align="center">
  <em>Hold the Key, speak, and get clean text in any app.</em><br/>
  <a href="https://only-whispers.bonobo-senate.com"><strong>Website</strong></a> ·
  <a href="https://github.com/raythurnvoid/only-whispers/releases/latest">Releases</a> ·
  <a href="#privacy">Privacy</a>
</p>

---

## How it works

1. Hold the Key and speak.
2. Let go.
3. Clean text appears where your cursor is, in any app.

For long local dictations, the speech model transcribes on your computer while you speak. When you let go, it finishes the last part. If cleanup is on, the app then sends the transcript to the cleanup model. If the microphone changes or early processing fails, the app uses the saved recording.

## Install

1. Download the app for your platform from the [website](https://only-whispers.bonobo-senate.com) or the [latest release](https://github.com/raythurnvoid/only-whispers/releases/latest).
2. The setup screen downloads **Speech**, which turns your voice into text on your computer.
3. For **Cleanup**, choose **Download** next to **Qwen 3.5** to clean up on your computer, or sign in with ChatGPT. One of them is enough. If you set up both, the app picks which one to use. You can start when Speech is ready, while Qwen still downloads.
4. You can change this later in **Settings → AI Models**. If you remove Qwen and sign out of ChatGPT, the app pastes your text without cleanup.

Open **Settings → Preferences → Updates** to see your installed version and check for an update. When an update is ready, choose **Restart to update** or let it install the next time you quit. When a release changes a local model, the app downloads the new one by itself. The old one works until the new one is ready.
For live transcription, you can add a paid Mistral API key in Settings. Mistral takes priority while configured. If it reaches its limit, the app uses Speech on your computer.

The app picks the speech model for your computer:

- **Windows x64 with an NVIDIA card** (driver 551.61 or newer): [Kiita Nano 1.7 r2 Strict Q5](https://huggingface.co/cattworks/kiita-nano-gguf), English only. It uses your Dictionary: when a word sounds like one of yours, it can write yours. A match does not guarantee a spelling. It shares files with Cleanup.
- **Other computers**: [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), as an [8-bit sherpa-onnx conversion](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8).

Check **Settings → AI Models** for download progress and any problems.

Qwen removes filler words and fixes punctuation without a ChatGPT account. It runs on Windows x64, Linux x64 and Macs with Apple silicon. It can use the CPU if there is no suitable graphics card. On slower computers, cleanup can take up to 30 seconds. If the text is too long to finish in time, you may get the original text.

If you sign in to ChatGPT, the app uses it for long dictations, custom instructions and cleanup when Qwen is unavailable or runs on the CPU or a slow graphics card. If you stay signed out, Qwen tries to follow your instructions but can miss some.

For development on Windows x64, install the Visual Studio 2022 C++ tools and run `pnpm run compile:cuda-speech` before using Kiita. The Windows package build runs this step automatically.

**macOS** (preview, Apple Silicon only): open the `.dmg` and drag the app to Applications. The app is not checked by Apple, so macOS blocks the first open: go to System Settings → Privacy & Security and click **Open Anyway**. You do this once; updates open normally.

### Share Kiita on Windows (optional)

Only Whispers uses its own speech engine by default. On Windows x64 with a supported NVIDIA card, you can share one copy of Kiita in memory with other apps on this computer. The local modelkettle service gets your audio and Dictionary words. It also uses the NVIDIA CUDA files of Only Whispers. Read word for word, NVIDIA's terms speak against sharing them between programs, and nobody asked NVIDIA yet ([details](https://github.com/raythurnvoid/modelkettle/blob/main/docs/contract.md#share-your-cuda-files)). Only Whispers never installs or updates that service.

1. If modelkettle is already installed, skip this step. Otherwise get the Windows ZIP and `update.txt` from the same [modelkettle release](https://github.com/raythurnvoid/modelkettle/releases). In PowerShell, run `Get-FileHash` with the ZIP path. Its SHA-256 must match the second value in `update.txt`. If it is missing or different, stop. Extract the ZIP into an empty folder. In that folder, run `.\modelkettle.exe connect > $null` once without administrator rights. Then you can delete the extracted folder.
2. When Speech is ready, quit Only Whispers from the tray. In PowerShell, run `New-Item -ItemType File -Path "$env:APPDATA\only-whispers\cuda-speech\use-modelkettle"`. Open Only Whispers again.
3. Check **Logs** for **Speech uses modelkettle**. If the service is missing or cannot start, Only Whispers uses its own Kiita. It also does this when you run it as administrator.

To turn sharing off, quit Only Whispers, run `Remove-Item -LiteralPath "$env:APPDATA\only-whispers\cuda-speech\use-modelkettle"` and reopen the app. Other apps can keep using modelkettle.

## Plugins

A plugin gets its own hotkey and does something else with your words. Turn it on in **Settings → Plugins**.

- **T3 Code** comes with the app, as a folder that you can read and copy. First pick one of your [T3 Code](https://t3.codes) chats in its settings. Then hold the hotkey and say a task, and the agent in that chat gets it. The text is in the clipboard too. A second hotkey switches between the chats that you added. [How it works](examples/plugins/t3code/README.md)
- **Your own:** a plugin is a folder with a small manifest and a JavaScript file. [Write a plugin](docs/plugins.md)

## Privacy

Your words stay yours.

- We never see your voice or your text. There is no account with us.
- Your computer turns your voice into text. If you add a Mistral key, your voice and your Dictionary words go to Mistral.
- If you sign in to ChatGPT, it sees the text of your dictations and a few sentences around your cursor. Without a sign-in, nothing goes to ChatGPT.
- Your computer stores your history. Phone connections are off by default. When connections are on, all paired phones get access right away, including phones you paired before this update.
- Paired phones can send your voice to this computer for dictation, read and edit transcripts and Dictionary entries, play saved audio and see discarded items. After confirmation on the phone, they can delete transcripts, Dictionary entries and recordings, including discarded recordings. To stop access, choose **Remove** next to the phone in **Settings → Phone**. Get the Android app from its [latest release](https://github.com/raythurnvoid/only-whispers-mobile/releases/latest).
- A plugin is code that you turn on yourself. It gets the text you say with its own hotkey. The T3 Code plugin comes with the app and is off until you turn it on.

You can [compare speech models locally](scripts/evaluate-stt.md) using recordings you already reviewed. Only the development app lets you add or change reviews in History.

With local history enabled, open **Logs → Open logs folder** and look for `dictionary-edits.jsonl`. Events with the same `pasteId` belong to one dictation. If the same candidate ID appears in `undone` and then `repeat-suppressed`, the app saw that word again and respected your Undo. The log leaves out the words and the text you typed.

## Code signing policy

The Windows installer has no Authenticode signature. Windows may show an unknown publisher warning.

The new Windows updater checks a signature from Only Whispers before it accepts an update. It checks the installer again before it runs. Older versions can still install the first release with this check. They cannot verify that first upgrade. The check applies to later in-app updates, not manual downloads.

See [how releases are signed](docs/windows-updates.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Only Whispers is open source under the [MIT License](LICENSE).

Made by Daniele Loreto ([GitHub](https://github.com/raythurnvoid), [LinkedIn](https://www.linkedin.com/in/ray-thurn-void), [X](https://x.com/raythurnvoid)).

Based on [OpenWhispr](https://github.com/OpenWhispr/openwhispr) by Gabriel Stein ([LinkedIn](https://www.linkedin.com/in/gabrielste1n)). The "Sign in with ChatGPT" flow is based on [OpenCode](https://github.com/anomalyco/opencode).

Dictation from a phone uses [iroh](https://github.com/n0-computer/iroh) by N0, INC., with [one change](resources/iroh/no-router-port.patch), under the MIT License ([license text](src/helpers/phoneReceiver.LICENSE.txt)).

One file has its own license: the list of words that need a capital letter, [capitalWords.json](src/helpers/capitalWords.json), is under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). We made it from counts in [Tatoeba](https://tatoeba.org) ([CC BY 2.0 FR](https://creativecommons.org/licenses/by/2.0/fr/)) and [Simple English Wikipedia](https://simple.wikipedia.org) (CC BY-SA 4.0), and from the software terms of [cSpell](https://github.com/streetsidesoftware/cspell-dicts/tree/main/dictionaries/software-terms) (MIT, Copyright (c) 2017-2025 Street Side Software). The [license note](src/helpers/capitalWords.LICENSE.txt) says what we changed.
