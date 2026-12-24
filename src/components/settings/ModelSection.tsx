import type { ReactNode } from "react";
import { Check } from "../icons";
import { cn } from "../lib/utils";
import { SettingsPanel } from "../ui/SettingsSection";

// A title, then a hairline filling the row.
export default function ModelSection({
  title,
  done,
  children,
}: {
  title: string;
  // In the first setup: a ring before the title, which turns into a check.
  done?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="group">
      {/* The close button sits beside the first title. */}
      <div className="mb-2.5 flex items-center gap-3 group-first:pe-7">
        {done !== undefined && (
          <span
            aria-hidden="true"
            className={cn(
              "grid size-5.5 shrink-0 place-items-center rounded-full border-[1.5px]",
              done ? "border-(--laurel) bg-(--laurel) text-(--stone-0)" : "border-(--ink-muted)"
            )}
          >
            {done && <Check size={14} strokeWidth={3} />}
          </span>
        )}
        <h3 className="text-[13px] uppercase text-foreground">{title}</h3>
        <span className="pz-rule" />
      </div>
      <SettingsPanel>{children}</SettingsPanel>
    </section>
  );
}
