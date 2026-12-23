import type { ReactNode } from "react";
import { SettingsPanel } from "../ui/SettingsSection";

// A title, then a hairline filling the row.
export default function ModelSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="group">
      {/* The close button sits beside the first title. */}
      <div className="mb-2.5 flex items-center gap-3 group-first:pe-7">
        <h3 className="text-[13px] uppercase text-foreground">{title}</h3>
        <span className="pz-rule" />
      </div>
      <SettingsPanel>{children}</SettingsPanel>
    </section>
  );
}
