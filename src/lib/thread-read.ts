import type { Bot, BotAnnouncement } from "@/state/store";

type ReadBot = Pick<Bot, "id" | "threadId" | "unread" | "tasks">;
type ReadTask = NonNullable<Bot["tasks"]>[number];

function taskUnread(bot: ReadBot, task: ReadTask): boolean {
  return task.unread ?? (task.threadId === bot.threadId && bot.unread);
}

/** Every unread thread on this bot, including hidden routine runs, so the
 * bot's aggregated unread badge clears in one action. */
export function botUnreadThreadIds(bot: ReadBot): string[] {
  return (bot.tasks ?? [])
    .filter((task) => taskUnread(bot, task))
    .map((task) => task.threadId);
}

export function folderUnreadThreadIds(bot: ReadBot, projectId: string): string[] {
  return (bot.tasks ?? [])
    .filter((task) => task.projectId === projectId && taskUnread(bot, task))
    .map((task) => task.threadId);
}

/** Reading changes only unread state; never navigate to, answer, or dismiss a
 * conversation. Keep each confirmed response in order, including partial success. */
export async function markThreadsRead(
  botId: string,
  threadIds: readonly string[],
  request: (path: string, init?: RequestInit) => Promise<{ bot: BotAnnouncement }>,
  onRead: (bot: BotAnnouncement) => void,
): Promise<void> {
  for (const threadId of threadIds) {
    const result = await request(`/api/bots/${botId}/read`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    });
    onRead(result.bot);
  }
}

export function markBotRead(
  bot: ReadBot,
  request: (path: string, init?: RequestInit) => Promise<{ bot: BotAnnouncement }>,
  onRead: (bot: BotAnnouncement) => void,
): Promise<void> {
  return markThreadsRead(bot.id, botUnreadThreadIds(bot), request, onRead);
}

export function markFolderRead(
  bot: ReadBot,
  projectId: string,
  request: (path: string, init?: RequestInit) => Promise<{ bot: BotAnnouncement }>,
  onRead: (bot: BotAnnouncement) => void,
): Promise<void> {
  return markThreadsRead(bot.id, folderUnreadThreadIds(bot, projectId), request, onRead);
}
