import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmDialog } from "./ConfirmDialog";
import { ThreadSwitcher, type ThreadSwitcherEntry } from "./ThreadSwitcher";

const fixture = vi.hoisted(() => ({ confirm: null as ComponentProps<typeof ConfirmDialog> | null }));

vi.mock("./MenuMotion", () => ({
  useMenuMotion: () => ({ shown: true, closing: false, className: "", exitProps: {} }),
}));
vi.mock("./ConfirmDialog", () => ({
  ConfirmDialog: (props: ComponentProps<typeof ConfirmDialog>) => {
    fixture.confirm = props;
    return createElement("span", { "data-test-confirm": true });
  },
}));

const entries: ThreadSwitcherEntry[] = [
  { threadId: "alpha", title: "Alpha", createdAt: 2 },
  { threadId: "locked", title: "Locked", createdAt: 1, deletable: false },
  { threadId: "hidden", title: "Hidden", createdAt: 3, hidden: true },
];

beforeEach(() => {
  fixture.confirm = null;
});

describe("ThreadSwitcher", () => {
  it("has a fixed width shared by the thread name and the dropdown", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "A very long thread title that must not resize the dropdown",
      entries,
      onSelect: vi.fn(),
    }));

    expect(markup).toContain("w-[238px]");
    expect(markup).not.toContain("min-w-[13rem]");
    expect(markup).not.toContain("w-fit min-w-0 max-w-full");
  });

  it("offers deletion only for visible threads that can be removed", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries,
      onSelect: vi.fn(),
      onDelete: vi.fn(),
    }));

    expect(markup).toContain('aria-label="Delete thread: Alpha"');
    expect(markup).not.toContain('aria-label="Delete thread: Locked"');
    expect(markup).not.toContain('aria-label="Delete thread: Hidden"');
    expect(markup).toContain('title="Delete this thread and its conversation"');
    expect(markup).toContain('aria-current="true"');
  });

  it("does not render deletion when the owner has no delete path", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries,
      onSelect: vi.fn(),
    }));

    expect(markup).not.toContain("Delete thread:");
  });

  it("renders a bot-opened pair conversation as a readable thread name with an opener pill", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "curator",
      currentTitle: "@curator",
      entries: [
        { threadId: "curator", title: "@curator", createdAt: 2, openedByName: "curator" },
        { threadId: "digest", title: "Weekly digest", createdAt: 1 },
      ],
      onSelect: vi.fn(),
    }));

    // The header reads "curator's Conversation" with no pill; the dropdown row
    // names the thread plainly ("Conversation") with the opener pill on the
    // left.
    expect(markup).toContain("curator&#x27;s Conversation");
    expect(markup).toContain("rounded-full border border-hairline/30");
    expect(markup).toContain(">curator<");
    expect(markup).toContain(">Conversation<");
    // The pill precedes the row name.
    expect(markup.indexOf(">curator<")).toBeLessThan(markup.indexOf(">Conversation<"));
    expect(markup).toContain("Weekly digest");
  });

  it("keeps a parallel work thread's label and a person's own title", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "work",
      currentTitle: "@curator · parallel work",
      entries: [
        { threadId: "work", title: "@curator · parallel work", createdAt: 3, openedByName: "curator" },
        { threadId: "mine", title: "My research", createdAt: 1 },
      ],
      onSelect: vi.fn(),
    }));

    expect(markup).toContain("parallel work");
    expect(markup).not.toContain("@curator ·");
    expect(markup).toContain("My research");
  });

  it("keeps the scroll lane inside one even gutter", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries,
      onSelect: vi.fn(),
    }));

    // The list reserves the scrollbar lane on its right; the row highlight
    // sits flush left and the card keeps one even gutter around it.
    expect(markup).toContain("p-1");
    expect(markup).toContain("pl-1.5");
    expect(markup).toContain("thread-menu-scroll");
    expect(markup).not.toContain("scroll-thin-autohide");
    // The list ends where the card's padding ends.
    expect(markup).not.toContain("pb-3");
  });

  it("offers mark as read for unread threads and all unread threads, without marking the open thread", () => {
    const markup = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries: [
        { threadId: "alpha", title: "Alpha", createdAt: 2, unread: true },
        { threadId: "waiting", title: "Waiting on you", createdAt: 1, unread: true },
        { threadId: "read", title: "Read", createdAt: 0, unread: false },
      ],
      onSelect: vi.fn(),
      onMarkRead: vi.fn(),
      onMarkAllRead: vi.fn(),
    }));

    expect(markup).toContain("Mark all as read");
    expect(markup).toContain('aria-label="Mark Waiting on you as read"');
    expect(markup).not.toContain('aria-label="Mark Alpha as read"');
    expect(markup).not.toContain('aria-label="Mark Read as read"');
  });

  it("omits mark-as-read affordances without a handler or unread threads", () => {
    const withoutHandler = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries: [{ threadId: "waiting", title: "Waiting", createdAt: 1, unread: true }],
      onSelect: vi.fn(),
    }));
    expect(withoutHandler).not.toContain("Mark all as read");
    expect(withoutHandler).not.toContain("as read");

    const allRead = renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries: [{ threadId: "waiting", title: "Waiting", createdAt: 1, unread: false }],
      onSelect: vi.fn(),
      onMarkRead: vi.fn(),
      onMarkAllRead: vi.fn(),
    }));
    expect(allRead).not.toContain("Mark all as read");
    expect(allRead).not.toContain("as read");
  });

  it("wires the confirmation dialog copy and dangerous tone", () => {
    renderToStaticMarkup(createElement(ThreadSwitcher, {
      currentThreadId: "alpha",
      currentTitle: "Alpha",
      entries,
      onSelect: vi.fn(),
      onDelete: vi.fn(),
    }));

    expect(fixture.confirm).toMatchObject({
      open: false,
      title: "Delete thread?",
      body: "This permanently deletes every transcript and session in this thread. Its files stay in All Files. This cannot be undone.",
      confirmLabel: "Delete",
      tone: "danger",
    });
  });
});
