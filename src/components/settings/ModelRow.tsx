import type { ReactNode } from "react";
import { SettingsPanelRow } from "../ui/SettingsSection";
import { useSettingsLayout } from "../ui/useSettingsLayout";
import { cn } from "../lib/utils";

export type ModelBadge = { label: string; active?: boolean };

/**
 * One model: a title, one status line and a button when it helps. Settings also
 * gives a badge that says what the model does now (null: not known).
 */
export default function ModelRow({
  title,
  description,
  status,
  percent,
  note,
  badge,
  children,
}: {
  title: string;
  description?: string;
  status: string;
  percent?: number;
  note?: string;
  badge?: ModelBadge | null;
  children?: ReactNode;
}) {
  const inSettings = badge !== undefined;
  const { isCompact } = useSettingsLayout();

  return (
    <SettingsPanelRow className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className={cn("min-w-0 flex-1", inSettings ? "basis-48" : "basis-56")}>
          <p className="text-base font-medium text-foreground">{title}</p>
          {description && (
            <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{description}</p>
          )}
          <p
            role="status"
            className={`text-sm break-words ${
              inSettings ? "mt-0.5 text-muted-foreground" : "mt-1 text-foreground"
            }`}
          >
            {status}
          </p>
        </div>
        {/* In a narrow window, the badge and the button share one line. */}
        <div
          className={
            inSettings && isCompact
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
              "flex flex-wrap gap-2 empty:hidden",
              inSettings && "justify-end",
              inSettings && !isCompact && "min-w-36"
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
