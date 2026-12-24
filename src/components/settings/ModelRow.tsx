import type { ReactNode } from "react";
import { SettingsPanelRow } from "../ui/SettingsSection";
import { useSettingsLayout } from "../ui/useSettingsLayout";
import { cn } from "../lib/utils";

/**
 * One model: a title, one status line and a button when it helps. In Settings,
 * Speech also has a badge that says what the model does now.
 */
export default function ModelRow({
  title,
  status,
  percent,
  note,
  badge,
  setup = false,
  children,
}: {
  title: string;
  status?: string;
  percent?: number;
  note?: string;
  badge?: { label: string; active?: boolean } | null;
  // In the first setup, which is narrow: the button stays beside the title.
  setup?: boolean;
  children?: ReactNode;
}) {
  const { isCompact } = useSettingsLayout();

  return (
    <SettingsPanelRow className="space-y-2">
      <div
        className={cn("flex items-center justify-between gap-x-4 gap-y-2", !setup && "flex-wrap")}
      >
        <div className={cn("flex-1", setup ? "min-w-24" : "min-w-0 basis-48")}>
          <p className="text-base font-medium text-foreground">{title}</p>
          {/* Always there, so a screen reader also reads the first status. */}
          <p role="status" className="text-sm break-words text-muted-foreground not-empty:mt-0.5">
            {status}
          </p>
        </div>
        {/* In a narrow window, the badge and the button share one line. */}
        <div
          className={
            isCompact
              ? "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 has-[button]:w-full"
              : "contents"
          }
        >
          {badge && (
            <span className="pz-badge" data-active={!!badge.active}>
              {badge.label}
            </span>
          )}
          <div
            className={cn(
              "flex flex-wrap justify-end gap-2 empty:hidden",
              !setup && !isCompact && "min-w-36"
            )}
          >
            {children}
          </div>
        </div>
      </div>
      {percent !== undefined && (
        <progress
          className="block h-1.5 w-full appearance-none overflow-hidden rounded-xs border border-border [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
          aria-label={title}
          max={100}
          value={percent}
        />
      )}
      {note && <p className="text-sm text-muted-foreground">{note}</p>}
    </SettingsPanelRow>
  );
}
