const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { parseDbTimestamp } = require("./dbTimestamp");
const { removeSound } = require("./phoneSound");

class AudioStorageManager {
  constructor() {
    this.audioDir = path.join(app.getPath("userData"), "audio");
    this.ensureAudioDir();
    // A quit during compressAudio can leave its temp files. They hold the
    // user's audio, and no other cleanup sees them.
    try {
      for (const file of fs.readdirSync(this.audioDir)) {
        if (file.endsWith(".tmp")) this._removeTemp(path.join(this.audioDir, file));
        if (/^retry-[a-zA-Z0-9]{6}$/.test(file)) {
          const dir = path.join(this.audioDir, file);
          try {
            if (!fs.lstatSync(dir).isDirectory()) continue;
            for (const name of ["audio.wav", "audio.webm"]) this._removeTemp(path.join(dir, name));
            fs.rmdirSync(dir);
          } catch (error) {
            debugLogger.warn(
              "Failed to remove a Retry folder",
              { code: error.code },
              "audio-storage"
            );
          }
        }
      }
    } catch (error) {
      debugLogger.warn("Failed to list audio temp files", { code: error.code }, "audio-storage");
    }
  }

  ensureAudioDir() {
    try {
      fs.mkdirSync(this.audioDir, { recursive: true });
    } catch (error) {
      debugLogger.error("Failed to create audio directory", { code: error.code }, "audio-storage");
    }
  }

  _buildFilename(transcriptionId, timestamp) {
    if (timestamp) {
      // Named in the user's own wall clock, so the stored instant has to be
      // resolved before it is read -- a bare SQLite timestamp is UTC, not local.
      const d = parseDbTimestamp(timestamp);
      if (d) {
        const pad = (n) => String(n).padStart(2, "0");
        const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
        return `only-whispers-${date}-${time}-${transcriptionId}.webm`;
      }
    }
    return `only-whispers-${transcriptionId}.webm`;
  }

  saveAudio(transcriptionId, audioBuffer, timestamp) {
    try {
      const filename = this._buildFilename(transcriptionId, timestamp);
      const filePath = path.join(this.audioDir, filename);
      fs.writeFileSync(filePath, audioBuffer);
      return { success: true, path: filePath };
    } catch (error) {
      debugLogger.error("Failed to save audio", { code: error.code }, "audio-storage");
      return { success: false };
    }
  }

  // The mic records the same signal on both channels at about 130 kbps. Mono
  // 32k Opus from 16 kHz audio is about a quarter of the size. Against Wispr
  // Flow's text, Parakeet's word errors on 509 clips grew by less than 5% on
  // the GPU and the CPU (measure-dictation-speed FINDINGS, 2026-12-17). Runs
  // one file at a time and never rejects.
  compressAudio(filePath) {
    this.compressQueue = (this.compressQueue || Promise.resolve()).then(() =>
      this._compressAudio(filePath)
    );
    return this.compressQueue;
  }

  async _compressAudio(filePath) {
    // Not .webm, so no reader picks up a half-written file.
    const inputPath = `${filePath}.in.tmp`;
    const tempPath = `${filePath}.tmp`;
    try {
      const before = fs.statSync(filePath);
      // FFmpeg reads a copy: on Windows a file it has open can't be deleted.
      fs.copyFileSync(filePath, inputPath);
      // A hung ffmpeg must not block every later recording.
      await require("./ffmpegUtils").convertToWebm(inputPath, tempPath, {
        signal: AbortSignal.timeout(5 * 60 * 1000),
      });
      const size = fs.statSync(tempPath).size;
      // The original may be deleted while ffmpeg runs. The check and the rename
      // are sync, so no delete can run between them.
      if (size >= before.size || !fs.existsSync(filePath)) return;
      const current = fs.lstatSync(filePath);
      if (before.ino !== current.ino || before.ctimeMs !== current.ctimeMs) return;
      // Retention deletes audio by its modified time.
      fs.utimesSync(tempPath, before.atime, before.mtime);
      fs.renameSync(tempPath, filePath);
      debugLogger.debug("Audio compressed", { before: before.size, after: size }, "audio-storage");
    } catch (error) {
      debugLogger.warn(
        "Audio compression failed, keeping the original",
        { code: error.code },
        "audio-storage"
      );
    } finally {
      this._removeTemp(inputPath);
      this._removeTemp(tempPath);
    }
  }

  // One locked file must not stop the next removal or the queue. A file left
  // here is removed at the next startup.
  _removeTemp(filePath) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch (error) {
      debugLogger.warn(
        "Failed to remove an audio temp file",
        { code: error.code },
        "audio-storage"
      );
    }
  }

  getAudioPath(transcriptionId) {
    try {
      const files = fs.readdirSync(this.audioDir);
      const match = files.find(
        (f) => f.endsWith(`-${transcriptionId}.webm`) || f === `${transcriptionId}.webm`
      );
      if (match) return path.join(this.audioDir, match);
    } catch {}
    return null;
  }

  getAudioBuffer(transcriptionId) {
    const filePath = this.getAudioPath(transcriptionId);
    if (!filePath) return null;
    try {
      return fs.readFileSync(filePath);
    } catch (error) {
      debugLogger.error(
        "Failed to read audio",
        { transcriptionId, error: error.message },
        "audio-storage"
      );
      return null;
    }
  }

  deleteAudio(transcriptionId) {
    try {
      removeSound(this, transcriptionId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Failed to delete audio", { code: error.code }, "audio-storage");
      return { success: false };
    }
  }

  cleanupExpiredAudio(retentionDays, databaseManager) {
    try {
      const cutoffMs = Date.now() - retentionDays * 86400000;
      const files = fs.readdirSync(this.audioDir).filter((f) => f.endsWith(".webm"));
      const expiredIds = [];
      let kept = 0;

      for (const file of files) {
        const filePath = path.join(this.audioDir, file);
        try {
          const stats = fs.statSync(filePath);
          if (stats.mtimeMs < cutoffMs) {
            fs.unlinkSync(filePath);
            // Extract ID from "only-whispers-...-{id}.webm" or legacy "{id}.webm"
            const basename = path.basename(file, ".webm");
            const lastDash = basename.lastIndexOf("-");
            const id = lastDash !== -1 ? basename.slice(lastDash + 1) : basename;
            expiredIds.push(Number(id));
          } else {
            kept++;
          }
        } catch (error) {
          debugLogger.error(
            "Failed to process audio file during cleanup",
            { code: error.code },
            "audio-storage"
          );
        }
      }

      if (expiredIds.length > 0 && databaseManager) {
        databaseManager.clearAudioFlags(expiredIds);
      }

      debugLogger.info(
        "Audio cleanup complete",
        { deleted: expiredIds.length, kept, retentionDays },
        "audio-storage"
      );
      return { deleted: expiredIds.length, kept, expiredIds };
    } catch (error) {
      debugLogger.error("Audio cleanup failed", { code: error.code }, "audio-storage");
      return { deleted: 0, kept: 0, expiredIds: [] };
    }
  }

  deleteAllAudio() {
    try {
      const files = fs.readdirSync(this.audioDir).filter((f) => f.endsWith(".webm"));
      for (const file of files) {
        try {
          fs.unlinkSync(path.join(this.audioDir, file));
        } catch (error) {
          debugLogger.error("Failed to delete audio file", { code: error.code }, "audio-storage");
        }
      }
      debugLogger.info("All audio deleted", { count: files.length }, "audio-storage");
      return { deleted: files.length };
    } catch (error) {
      debugLogger.error("Failed to delete all audio", { code: error.code }, "audio-storage");
      return { deleted: 0 };
    }
  }

  getStorageUsage() {
    try {
      const files = fs.readdirSync(this.audioDir).filter((f) => f.endsWith(".webm"));
      let totalBytes = 0;
      for (const file of files) {
        try {
          const stats = fs.statSync(path.join(this.audioDir, file));
          totalBytes += stats.size;
        } catch {
          // Skip files that can't be stat'd
        }
      }
      return { fileCount: files.length, totalBytes };
    } catch (error) {
      debugLogger.error("Failed to get storage usage", { error: error.message }, "audio-storage");
      return { fileCount: 0, totalBytes: 0 };
    }
  }
}

module.exports = AudioStorageManager;
