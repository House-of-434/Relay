// A small non-native select for compact control rows. It reuses the popover
// menu the sidebar rows use: same trigger gesture, keyboard close, outside
// click and item styling, without the browser's native select chrome.
import { Check, ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";

export interface CompactSelectOption {
  value: string;
  label: string;
}

export function CompactSelectMenu({
  ariaLabel,
  value,
  options,
  onChange,
  className,
  menuWidthClass = "w-full",
}: {
  ariaLabel: string;
  value: string;
  options: readonly CompactSelectOption[];
  onChange: (value: string) => void;
  className?: string;
  menuWidthClass?: string;
}) {
  const current = options.find((option) => option.value === value) ?? options[0];
  return (
    <SidebarPopoverMenu
      ariaLabel={ariaLabel}
      menuWidthClass={menuWidthClass}
      menuAlignmentClass="right-0"
      menuClassName="thread-menu-scroll max-h-[148px] overflow-y-auto p-1 [&_button]:min-h-0 [&_button]:px-2 [&_button]:py-1.5 [&_button]:text-[11px] [&_button]:leading-4"
      items={options.map((option) => ({
        key: option.value,
        label: option.label,
        active: option.value === value,
        trailing: option.value === value ? <Check size={13} className="shrink-0 text-accent" aria-hidden="true" /> : undefined,
        onSelect: () => onChange(option.value),
      }))}
      renderTrigger={({ open }) => (
        <span
          className={cn(
            "flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-hairline/40 bg-inset px-1.5 py-1 text-left text-[11px] text-ink",
            className,
          )}
        >
          <span className="truncate">{current?.label ?? ""}</span>
          <ChevronDown size={13} className={cn("shrink-0 text-ink-secondary transition-transform", open && "rotate-180")} aria-hidden="true" />
        </span>
      )}
    />
  );
}
