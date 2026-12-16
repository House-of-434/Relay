// Thread switcher for the chat header: the "Bot / thread" title is the
// trigger, and the dropdown lists every thread the bot owns, newest first.
// Bot-opened subthreads (a Scout deep-research report, a delegated follow-up)
// sit in the same list, tagged with the bot that opened them — they are
// ordinary threads the person can continue in, not a separate kind.
// Switching only moves the VIEW (switchTask); a turn running elsewhere keeps
// running. The entries arrive pre-sorted from the snapshot's tasks array, so
// the panel is a plain scrollable list, not a virtualized one.
import { useEffect, useRef, useState } from "react";
import { Check, CheckCheck, ChevronDown, Trash2 } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { useMenuMotion } from "./MenuMotion";

export interface ThreadSwitcherEntry {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  unread?: boolean;
  /** Name of the bot that opened this thread, when it wasn't the person. */
  openedByName?: string;
  /** Routine-internal, closed, or archived threads never list. */
  hidden?: boolean;
  /** False hides the row's delete action. Defaults to true; callers own the
      policy (GroupView clears it when one thread remains, which the server keeps). */
  deletable?: boolean;
}

function entryTime(entry: ThreadSwitcherEntry): number {
  return entry.updatedAt ?? entry.createdAt;
}

/** A bot-opened conversation is titled `@<opener>` (or `@<opener> · <label>`
 * for parallel work) on the server, which reads as a bare mention rather than
 * a thread name. The header wants the whole attribution ("<opener>'s
 * Conversation"); a dropdown row names the thread plainly ("Conversation") and
 * leans on the opener pill beside it. A work thread keeps its label in both.
 * Any name a person chose is returned unchanged. */
export function threadTitles(title: string, openedByName?: string): { header: string; row: string } {
  const opener = openedByName?.trim();
  if (!opener) return { header: title, row: title };
  if (title.trim() === `@${opener}`) {
    return {
      header: t("thread.switcher.pairTitle", { name: opener }),
      row: t("thread.switcher.pairName"),
    };
  }
  const workPrefix = `@${opener} · `;
  if (title.startsWith(workPrefix)) {
    const label = title.slice(workPrefix.length) || title;
    return { header: label, row: label };
  }
  return { header: title, row: title };
}

export function ThreadSwitcher({
  currentThreadId,
  currentTitle,
  entries,
  onSelect,
  onDelete,
  onMarkRead,
  onMarkAllRead,
}: {
  currentThreadId: string;
  currentTitle: string;
  entries: readonly ThreadSwitcherEntry[];
  onSelect: (threadId: string) => void;
  onDelete?: (threadId: string) => void;
  onMarkRead?: (threadId: string) => void;
  onMarkAllRead?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pendingDeleteThreadId, setPendingDeleteThreadId] = useState<string | null>(null);
  const motion = useMenuMotion(open);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open ]);

  const visible = entries
    .filter((entry: ThreadSwitcherEntry) => !entry.hidden)
    .sort((a: ThreadSwitcherEntry, b: ThreadSwitcherEntry) => entryTime(b) - entryTime(a));
  const currentEntry = entries.find((entry) => entry.threadId === currentThreadId);
  const headerTitle = threadTitles(currentTitle, currentEntry?.openedByName).header;
  const hasUnread = visible.some((entry) => entry.unread);

  const choose = (threadId: string) => {
    setOpen(false);
    if (threadId !== currentThreadId) onSelect(threadId);
  };

  const requestDelete = (threadId: string) => {
    setOpen(false);
    setPendingDeleteThreadId(threadId);
  };

  return (
    // Fixed width, matching the dropdown below: the thread name occupies the
    // same 238px in the header as the selector opens to, so switching threads
    // never shifts the header layout, and long names truncate at that width.
    // The trigger itself hugs the title plus the chevron, so the hover
    // highlight covers only the visible name, not the whole 238px.
    <div className="relative -ml-2 w-[238px] max-w-full shrink-0" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("thread.switcher.label")}
        title={headerTitle}
        className="flex w-fit max-w-full items-center gap-1 rounded-md py-0.5 pl-2 text-[15px] text-ink-secondary hover:bg-raised hover:text-ink"
      >
        <span className="min-w-0 truncate font-medium">{headerTitle}</span>
          <ChevronDown size={15} className={cn("tactile-trigger-chevron shrink-0")} />
      </button>

      {motion.shown && (
        // The card owns one even gutter: the list reserves the scrollbar
        // lane on its right, so the row highlight does not need extra
        // padding to keep its left and right edges in balance.
        <div
          className={cn("tactile-menu absolute left-0 top-full z-40 mt-1.5 flex max-h-[min(20rem,50vh)] w-full flex-col overflow-hidden p-1", motion.className)} {...motion.exitProps}
        >
        <div
          role="menu"
          aria-label={t("thread.switcher.label")}
          className="thread-menu-scroll min-h-0 flex-1 overflow-y-auto"
        >
          {onMarkAllRead && hasUnread && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onMarkAllRead();
              }}
              className="tactile-menu-item mb-0.5 flex w-full items-center gap-2 pl-1.5 text-left text-[12px] text-ink-secondary hover:text-ink"
            >
              <CheckCheck size={13} aria-hidden="true" />
              {t("thread.switcher.markAllRead")}
            </button>
          )}
          {visible.length === 0 ? (
            <div className="px-2 py-2 text-[12px] text-ink-secondary">
              {t("thread.switcher.empty")}
            </div>
          ) : (
            visible.map((entry) => {
              const current = entry.threadId === currentThreadId;
              const opener = entry.openedByName?.trim() ? entry.openedByName.trim() : null;
              const rowTitle = threadTitles(entry.title, entry.openedByName).row;
              const canMarkRead = Boolean(entry.unread && !current && onMarkRead);
              const hasDelete = Boolean(onDelete && entry.deletable !== false);
              const actionCount = Number(canMarkRead) + Number(hasDelete);
              return (
                <div
                  key={entry.threadId}
                  className="tactile-menu-item group/thread relative w-full p-0"
                  data-chosen={current || undefined}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-current={current || undefined}
                    onClick={() => choose(entry.threadId)}
                    className={cn(
                      "flex min-w-0 w-full items-center gap-2 self-stretch pl-1.5 text-left text-[13px] text-ink",
                      actionCount === 0 ? "pr-2" : actionCount === 1 ? "pr-8" : "pr-14",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      {opener && (
                        <span
                          title={opener}
                          className="max-w-[8rem] shrink-0 truncate rounded-full border border-hairline/30 bg-raised px-1.5 py-px text-[10.5px] leading-4 text-ink-secondary"
                        >
                          <span aria-hidden="true">{opener}</span>
                          <span className="sr-only">{t("thread.switcher.openedBy", { name: opener })}</span>
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">
                        {rowTitle}
                      </span>
                    </span>
                    {entry.unread && !current && (
                      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-accent" />
                    )}
                  </button>
                  {actionCount > 0 && (
                    <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
                      {canMarkRead && (
                        <button
                          type="button"
                          role="menuitem"
                          aria-label={t("thread.switcher.markReadThread", { title: rowTitle })}
                          title={t("thread.switcher.markReadThread", { title: rowTitle })}
                          onClick={() => {
                            setOpen(false);
                            onMarkRead?.(entry.threadId);
                          }}
                          className="tactile-round-button pointer-events-none flex size-[22px] items-center justify-center rounded text-ink-secondary opacity-0 transition-opacity hover:text-accent focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/thread:pointer-events-auto group-hover/thread:opacity-100 group-focus-within/thread:pointer-events-auto group-focus-within/thread:opacity-100 touch:pointer-events-auto touch:opacity-70"
                        >
                          <Check size={14} aria-hidden="true" />
                        </button>
                      )}
                      {hasDelete && (
                        <button
                          type="button"
                          role="menuitem"
                          aria-label={`${t("task.deleteAria")}: ${entry.title}`}
                          title={t("task.deleteTitle")}
                          onClick={() => requestDelete(entry.threadId)}
                          className="tactile-round-button pointer-events-none flex size-[22px] items-center justify-center rounded text-ink-secondary opacity-0 transition-opacity hover:text-danger focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/thread:pointer-events-auto group-hover/thread:opacity-100 group-focus-within/thread:pointer-events-auto group-focus-within/thread:opacity-100 touch:pointer-events-auto touch:opacity-70"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        </div>
      )}

      <ConfirmDialog
        open={pendingDeleteThreadId !== null}
        title={t("task.deleteConfirm")}
        body={t("thread.deleteBody")}
        confirmLabel={t("thread.delete")}
        tone="danger"
        returnFocusRef={triggerRef}
        onCancel={() => setPendingDeleteThreadId(null)}
        onConfirm={() => {
          const threadId = pendingDeleteThreadId;
          setPendingDeleteThreadId(null);
          if (threadId && onDelete) onDelete(threadId);
        }}
      />
    </div>
  );
}
