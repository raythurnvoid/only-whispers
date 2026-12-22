import type { ReactNode } from "react";
import { SettingsPanelRow } from "../ui/SettingsSection";

/** Speech, Cleanup or ChatGPT: a title, one status line and a button when it helps. */
export default function ModelRow({
  title,
  description,
  status,
  percent,
  note,
  children,
}: {
  title: string;
  description?: string;
  status: string;
  percent?: number;
  note?: string;
  children?: ReactNode;
}) {
  return (
    <SettingsPanelRow className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-base font-medium text-foreground">{title}</p>
          {description && (
            <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{description}</p>
          )}
          <p role="status" className="mt-1 text-sm break-words text-foreground">
            {status}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 empty:hidden">{children}</div>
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
