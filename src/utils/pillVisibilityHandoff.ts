import { waitForVisualFrames } from "./visualFrame";

interface PillVisibilityHandoffOptions {
  onSuppressedChange: (suppressed: boolean) => void;
  waitForFrames?: () => Promise<void>;
}

/**
 * Hide the persistent pill root across a risky native resize, independently of
 * React renders. Wait for the panel resize and compositor frames before revealing it.
 */
export function createPillVisibilityHandoff({
  onSuppressedChange,
  waitForFrames = waitForVisualFrames,
}: PillVisibilityHandoffOptions) {
  let generation = 0;
  let suppressed = false;
  let disposed = false;

  const publish = (next: boolean) => {
    if (suppressed === next) return;
    suppressed = next;
    onSuppressedChange(next);
  };

  return {
    suppress() {
      generation += 1;
      publish(true);
    },

    async releaseAfter(settleBounds: () => Promise<unknown>) {
      const releaseGeneration = ++generation;
      try {
        await settleBounds();
        if (disposed || releaseGeneration !== generation) {
          return { released: false, superseded: true };
        }

        await waitForFrames();
      } catch {
        // A destroyed native window should not strand the next renderer mount
        // in a permanently suppressed state.
      }

      if (disposed || releaseGeneration !== generation) {
        return { released: false, superseded: true };
      }
      publish(false);
      return { released: true, superseded: false };
    },

    dispose() {
      disposed = true;
      generation += 1;
    },
  };
}
