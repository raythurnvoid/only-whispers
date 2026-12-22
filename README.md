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

For long local dictations, the selected model transcribes on your computer while you speak. When you let go, it finishes the last part. If cleanup is on, the app then sends the transcript to the cleanup model. If the microphone changes or early processing fails, the app uses the saved recording.

## Install

1. Download the app for your platform from the [website](https://only-whispers.bonobo-senate.com) or the [latest release](https://github.com/raythurnvoid/only-whispers/releases/latest).
2. On the setup screen:
   - Download **Parakeet** for speech recognition on your computer.
   - Click **Sign in with ChatGPT**.

Open **Settings → Preferences → Updates** to see your installed version and check for an update. When an update is ready, choose **Restart to update** or let it install the next time you quit. When a release changes the local model, the app downloads the new version.
For live transcription, you can add a paid Mistral API key in Settings. Mistral takes priority while configured. If it reaches its limit, the app uses your selected local model.

The default local model is [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Only Whispers downloads the [8-bit sherpa-onnx conversion](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8).

On Windows x64, open **Settings → AI Models → GPU speech** for the optional 1,437 MB download. It includes the [Vulkan runner](https://github.com/NVIDIA/NeMo-Speech.cpp/releases/tag/v0.3.1), Parakeet v3 and a [Q8 conversion](https://huggingface.co/opragmatico/parakeet-tdt-0.6b-v2-nemo-speech-gguf) of [NVIDIA Parakeet v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2). v3 handles dictation. If it writes Cyrillic or Greek letters, v2 retries that part in English. Existing GPU installs download the extra 700 MB in the background. Remove deletes both models. Parakeet can use the CPU if the GPU is unavailable.

On Windows x64 with an NVIDIA card and a CUDA 12.4 compatible driver, **Settings → AI Models** also offers two English speech models.

- [Cohere Nano 2.0 Clean Q8](https://huggingface.co/ggml-org/cohere-transcribe-2.0-nano-GGUF) is the fast option.
- [Kiita Nano 1.7 r2 Strict Q5](https://huggingface.co/cattworks/kiita-nano-gguf) checks your saved Dictionary for words that sound like your speech. It can suggest up to eight matches for each part of a recording. Long recordings split near a pause every 26 to 30 seconds. A match does not guarantee a spelling.

Both are speech models: they only write what you say. Choose one to download and start it. They share the CUDA files. Switching keeps the files for later. If one fails, retry it or select Parakeet.

After any speech model, a cleanup model removes filler words, fixes punctuation and applies your custom instructions. If you are signed in to ChatGPT and have custom instructions, Luna cleans up every dictation. If you are signed out, the local cleanup model (Windows with an NVIDIA card) tries to follow them but can miss some.

For development on Windows x64, install the Visual Studio 2022 C++ tools and run `pnpm run compile:cuda-speech` before using these models. The Windows package build runs this step automatically.

**macOS** (preview, Apple Silicon only): open the `.dmg` and drag the app to Applications. The app is not checked by Apple, so macOS blocks the first open: go to System Settings → Privacy & Security and click **Open Anyway**. You do this once; updates open normally.

## Privacy

Your words stay yours.

- We never see your voice or your text. There is no account with us.
- Parakeet, Cohere Nano and Kiita process audio on your computer. Adding a Mistral key sends audio to Mistral for transcription.
- When cleanup is enabled, ChatGPT receives the transcript.
- Your history stays on your computer.
- A plugin is code that you copy to your computer and turn on yourself. It gets the text you say with its own hotkey. See [Write a plugin](docs/plugins.md).

You can review a recording in History and use it to compare speech models on the same audio. [Run a local comparison](scripts/evaluate-stt.md)

With local history enabled, open **Logs → Open logs folder** and look for `dictionary-edits.jsonl`. Events with the same `pasteId` belong to one dictation. If the same candidate ID appears in `undone` and then `repeat-suppressed`, the app saw that word again and respected your Undo. The log leaves out the words and the text you typed.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- Committers and reviewers: [raythurnvoid](https://github.com/raythurnvoid)
- Approvers: [raythurnvoid](https://github.com/raythurnvoid)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Only Whispers is open source under the [MIT License](LICENSE).

Made by Daniele Loreto ([GitHub](https://github.com/raythurnvoid), [LinkedIn](https://www.linkedin.com/in/ray-thurn-void), [X](https://x.com/raythurnvoid)).

Based on [OpenWhispr](https://github.com/OpenWhispr/openwhispr) by Gabriel Stein ([LinkedIn](https://www.linkedin.com/in/gabrielste1n)). The "Sign in with ChatGPT" flow is based on [OpenCode](https://github.com/anomalyco/opencode).
