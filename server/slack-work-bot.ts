import type { BotRecord } from "./store.ts";

/**
 * Who a Slack request is addressed to. Slack has one bot identity, so Relay
 * itself picks the conversation's owner: the person's Chief of Staff when
 * they have a usable one, their Mercury otherwise. Pure selection over the
 * bot list — seeding and engine capability probing stay with the caller
 * (server/index.ts), which is what makes the fallback rules testable here.
 */

const sectionOf = (bot: BotRecord): string => bot.section?.trim() ?? "";

/** The owner's own Mercury, or the ownerless one legacy workspaces carry. */
export function mercuryBotId(bots: readonly BotRecord[], relayUserId: string): string | undefined {
  return bots.find((bot) => bot.relayAgent === "mercury" && bot.ownerUserId === relayUserId)?.id ??
    bots.find((bot) => bot.relayAgent === "mercury" && bot.ownerUserId === undefined)?.id;
}

/** The Chief a Slack request lands on: the person's own active chiefs,
 * General section first, then the first active in any section (ownerless
 * legacy chiefs last). `canDelegate` is the engine probe — a chief whose
 * engine cannot mount the agent tools is skipped, never replaced: seeding
 * a second chief over it is the seeder's guard, not this one's. */
export function pickSlackChief(
  bots: readonly BotRecord[],
  relayUserId: string,
  canDelegate: (bot: BotRecord) => boolean,
): BotRecord | undefined {
  const eligible = bots.filter((bot) =>
    bot.chiefOfStaff && !bot.hidden &&
    (bot.ownerUserId === relayUserId || bot.ownerUserId === undefined) &&
    canDelegate(bot));
  const inSection = (general: boolean, owned: boolean) => eligible.find((bot) =>
    (sectionOf(bot) === "") === general &&
    (owned ? bot.ownerUserId === relayUserId : bot.ownerUserId === undefined));
  return inSection(true, true) ?? inSection(true, false) ??
    inSection(false, true) ?? inSection(false, false);
}

/** The full resolution: usable chief first, Mercury behind it. */
export function pickSlackWorkBot(
  bots: readonly BotRecord[],
  relayUserId: string,
  canDelegate: (bot: BotRecord) => boolean,
): string | undefined {
  return pickSlackChief(bots, relayUserId, canDelegate)?.id ?? mercuryBotId(bots, relayUserId);
}
