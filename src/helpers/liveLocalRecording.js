// Without a ready GPU, keep the old start just before the first 30-second decode.
const START_AFTER_MS = 24000;
const WRITE_BYTES = 256 * 1024;
const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
// 30 s of audio, as long as a recording waits for Kiita. A busy PC can take
// seconds to start the worker, and a dropped recording is decoded after the release.
const MAX_GPU_WRITES = 120;
// Main remembers the last ID for this renderer to reject late writes after cancel.
let lastRecordingId = 0;

export function createLiveLocalRecording(chunks, startedAt, api, recordingId) {
  let nextChunk = 0;
  let queuedBytes = 0;
  let queuedWrites = 0;
  let pending = Promise.resolve();
  let id = null;
  let closed = false;
  let started = false;
  let drafts = false;
  const cancelled = Promise.withResolvers();

  function cancel() {
    if (closed) return;
    closed = true;
    cancelled.resolve(null);
    if (id) void api.cancelLocalRecording(id).catch(() => {});
  }

  return {
    cancel,
    start() {
      started = true;
      this.update(chunks);
    },
    enableDrafts() {
      drafts = true;
    },
    get draftId() {
      return drafts && !closed ? id : null;
    },
    update(source, recording = false) {
      // A cancelled MediaRecorder can still emit a last chunk after a new start.
      if (closed || source !== chunks) return;
      // Only new audio wakes the card. No timer survives a cancel or crash.
      if (recording && performance.now() < this.wakeUntil) void api.wakeLocalSpeech();
      if (!started && nextChunk === 0 && Date.now() - startedAt < START_AFTER_MS) return;
      if (nextChunk === chunks.length) return;
      const audio = new Blob(chunks.slice(nextChunk));
      nextChunk = chunks.length;
      queuedBytes += audio.size;
      if (++queuedWrites > (started ? MAX_GPU_WRITES : 16) || queuedBytes > MAX_QUEUED_BYTES) {
        cancel();
        return;
      }
      pending = pending.then(async () => {
        try {
          for (let offset = 0; !closed && offset < audio.size; offset += WRITE_BYTES) {
            const bytes = await audio.slice(offset, offset + WRITE_BYTES).arrayBuffer();
            if (closed) return;
            id ??= ++lastRecordingId;
            if (!(await api.writeLocalRecordingChunk(id, bytes, started, recordingId))) cancel();
          }
        } catch {
          cancel();
        } finally {
          queuedBytes -= audio.size;
          queuedWrites--;
        }
      });
    },
    async finish(stopEpochMs) {
      drafts = false;
      if (closed || !nextChunk) return null;
      // A stalled renderer-to-worker call must still release to the saved file.
      // Only the last window normally remains, even for a long recording.
      const timeout = setTimeout(cancel, 15000);
      try {
        const finish = pending.then(() =>
          closed ? null : api.finishLocalRecording(id, stopEpochMs)
        );
        const result = await Promise.race([finish, cancelled.promise]);
        if (result) closed = true;
        return result;
      } catch {
        return null;
      } finally {
        clearTimeout(timeout);
        cancel();
      }
    },
  };
}
