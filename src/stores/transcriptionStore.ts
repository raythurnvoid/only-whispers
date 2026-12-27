import { create } from "zustand";
import type { TranscriptionItem } from "../types/electron";

interface TranscriptionState {
  transcriptions: TranscriptionItem[];
  includeDiscarded: boolean;
  retryingIds: number[];
}

const useTranscriptionStore = create<TranscriptionState>()(() => ({
  transcriptions: [],
  includeDiscarded: false,
  retryingIds: [],
}));

let hasBoundIpcListeners = false;
const DEFAULT_LIMIT = 50;
let currentLimit = DEFAULT_LIMIT;
let revision = "";
let loading = 0;
let mode = false;

export function historyRevision() {
  return revision;
}

function refresh() {
  void initializeTranscriptions(currentLimit, mode).catch(() => {});
}

// A publication, deletion or recovery can change which 50 rows belong on screen.
export function historyChanged(event: { revision?: string } = {}) {
  if (event.revision && revision && BigInt(event.revision) <= BigInt(revision)) return;
  refresh();
}

function ensureIpcListeners() {
  if (hasBoundIpcListeners || typeof window === "undefined") {
    return;
  }

  const disposers: Array<() => void> = [];

  if (window.electronAPI?.onTranscriptionAdded) {
    const dispose = window.electronAPI.onTranscriptionAdded(historyChanged);
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionDeleted) {
    const dispose = window.electronAPI.onTranscriptionDeleted(historyChanged);
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionUpdated) {
    const dispose = window.electronAPI.onTranscriptionUpdated(historyChanged);
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  if (window.electronAPI?.onTranscriptionsCleared) {
    const dispose = window.electronAPI.onTranscriptionsCleared(historyChanged);
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }

  hasBoundIpcListeners = true;
  window.addEventListener("focus", refresh);

  window.addEventListener("beforeunload", () => {
    window.removeEventListener("focus", refresh);
    disposers.forEach((dispose) => dispose());
  });
}

export async function initializeTranscriptions(limit = currentLimit, includeDiscarded = mode) {
  currentLimit = limit;
  mode = includeDiscarded;
  const sequence = ++loading;
  ensureIpcListeners();
  const snapshot = await window.electronAPI.getTranscriptionSnapshot(limit, includeDiscarded);
  if (sequence !== loading || (revision && BigInt(snapshot.revision) < BigInt(revision))) return;
  revision = snapshot.revision;
  const items = snapshot.transcriptions;
  useTranscriptionStore.setState({ transcriptions: items, includeDiscarded });
  return items;
}

export function updateTranscription(item: TranscriptionItem) {
  if (!item) return;
  const { transcriptions } = useTranscriptionStore.getState();
  const next = transcriptions.map((existing) =>
    existing.id === item.id && existing.desktop_rev <= item.desktop_rev ? item : existing
  );
  useTranscriptionStore.setState({ transcriptions: next });
}

// Kept here, since a retry goes on when the microphone screen replaces the page.
export function setRetryingIds(update: (ids: number[]) => number[]) {
  useTranscriptionStore.setState(({ retryingIds }) => ({ retryingIds: update(retryingIds) }));
}

export function useRetryingIds() {
  return useTranscriptionStore((state) => state.retryingIds);
}

export function useTranscriptions() {
  return useTranscriptionStore((state) => state.transcriptions);
}

export function useShowDiscarded() {
  return useTranscriptionStore((state) => state.includeDiscarded);
}
