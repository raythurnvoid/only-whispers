import React, { useLayoutEffect, useRef } from "react";
import { cn } from "../lib/utils";
import {
  resolveWaveformBarHeight,
  WAVEFORM_BAR_COUNT,
  WAVEFORM_BAR_MAX_PX,
  WAVEFORM_BAR_MIN_PX,
} from "./waveformMath";

interface PillWaveformProps {
  /** Returns the current input level (0..~1) or null when no signal source exists. */
  getLevel: () => number | null;
  /** While true the bars scroll with live levels; false freezes the captured wave. */
  active: boolean;
  barCount?: number;
  /** Tallest bar height (px); smaller pills pass a shorter lane. */
  maxBarPx?: number;
  className?: string;
}

// Syllables run ~140-250ms; sampling much faster than that lands neighboring
// bars inside the same syllable, which reads as a fluid ridge. 80ms spacing
// lets adjacent bars straddle syllable onsets and gaps, so the real signal
// itself supplies the bar-to-bar variance.
const SAMPLE_INTERVAL_MS = 80;

/**
 * Level-driven waveform: bars scroll right-to-left with the live input signal.
 * Heights are written directly to the DOM from a rAF loop so recording never
 * pays React re-render cost. The bars stay flat until the mic is ready.
 */
export function PillWaveform({
  getLevel,
  active,
  barCount = WAVEFORM_BAR_COUNT,
  maxBarPx = WAVEFORM_BAR_MAX_PX,
  className,
}: PillWaveformProps) {
  const barRefs = useRef<(HTMLDivElement | null)[]>([]);
  const levelsRef = useRef<number[]>([]);

  useLayoutEffect(() => {
    if (!active) return;

    // Start flat before the first visible frame, until the mic sends sound.
    // No transition here: after a cancel the old bars are still mounted.
    levelsRef.current = new Array(barCount).fill(0);
    const bars = barRefs.current.slice(0, barCount);
    for (const bar of bars) {
      if (!bar) continue;
      bar.style.transition = "none";
      bar.style.height = `${WAVEFORM_BAR_MIN_PX}px`;
    }
    void bars[0]?.offsetHeight;
    for (const bar of bars) if (bar) bar.style.transition = "";

    let frame = 0;
    let lastSample: number | null = null;
    const paint = (now: number) => {
      frame = requestAnimationFrame(paint);
      if (lastSample !== null && now - lastSample < SAMPLE_INTERVAL_MS) return;
      const level = getLevel();
      // The analyser can return zeros before the first mic frame arrives.
      if (lastSample === null && !level) return;
      lastSample = now;
      const levels = levelsRef.current;
      levels.shift();
      levels.push(level ?? 0);
      for (let i = 0; i < levels.length; i++) {
        const bar = barRefs.current[i];
        if (bar) bar.style.height = `${resolveWaveformBarHeight(levels[i], maxBarPx)}px`;
      }
    };
    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, [active, getLevel, barCount, maxBarPx]);

  return (
    <div
      className={cn("flex h-full items-center justify-end gap-0.75", className)}
      aria-hidden="true"
    >
      {Array.from({ length: barCount }, (_, i) => (
        <div
          key={i}
          ref={(el) => {
            barRefs.current[i] = el;
          }}
          // The bars are in the middle. When space is short, the oldest ones at the left are cut off.
          className="shrink-0 first:ml-auto last:mr-auto w-0.5 rounded-full bg-current transition-[height] duration-75 ease-out motion-reduce:transition-none"
          style={{ height: WAVEFORM_BAR_MIN_PX }}
        />
      ))}
    </div>
  );
}
