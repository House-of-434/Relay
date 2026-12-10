// One About me per person, stored beside that person's workspace.
//
// The hosted workspace has many accounts; a bot must read the profile of the
// account that owns it, never one shared by the deployment. Desktop keeps a
// single local profile. There is deliberately no migration of the old global
// `config.profile.aboutMe`: it was shared by every account and was wrong for
// everyone but its author, so it is ignored and left on disk untouched.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { canonicalUserId, isCanonicalUserId, userRoot } from "./user-paths.ts";

export type ProfileOwner =
  | { kind: "user"; userId: string }
  | { kind: "local" }
  | null;

export type ResolvedProfileOwner = Exclude<ProfileOwner, null>;

const TEXT_MAX = 24_000;

export function localProfileOwner(): ResolvedProfileOwner {
  return { kind: "local" };
}

/** A canonical account owner, or null when the id cannot name one. */
export function userProfileOwner(userId: unknown): ResolvedProfileOwner | null {
  if (!isCanonicalUserId(userId)) return null;
  return { kind: "user", userId: canonicalUserId(userId) };
}

function ownerRoot(owner: ResolvedProfileOwner): string {
  return owner.kind === "local" ? DATA_DIR : userRoot(owner.userId);
}

export function profileFilePath(owner: ResolvedProfileOwner): string {
  return join(ownerRoot(owner), "profile.json");
}

export function learnedFilePath(owner: ResolvedProfileOwner): string {
  return join(ownerRoot(owner), "profile-learned.json");
}

function ensureOwnerDir(owner: ResolvedProfileOwner): void {
  const root = ownerRoot(owner);
  mkdirSync(root, { recursive: true, mode: 0o700 });
}

/** What this owner wrote about themselves, or "" when they have not. */
export function readAboutMe(owner: ResolvedProfileOwner): string {
  try {
    const parsed = JSON.parse(readFileSync(profileFilePath(owner), "utf8")) as { aboutMe?: unknown };
    return typeof parsed.aboutMe === "string" ? parsed.aboutMe : "";
  } catch {
    return "";
  }
}

/** Save one owner's About me. The caller has already resolved the owner; a
 * malformed owner never reaches this function. */
export function writeAboutMe(owner: ResolvedProfileOwner, aboutMe: string): void {
  if (aboutMe.length > TEXT_MAX) throw new Error(`About me is limited to ${TEXT_MAX} characters`);
  ensureOwnerDir(owner);
  writeFileAtomic(profileFilePath(owner), `${JSON.stringify({ aboutMe }, null, 2)}\n`, { mode: 0o600 });
}

/** What the execution resolver needs from the store, injected so the resolver
 * can be tested without booting a server. */
export interface ProfileOwnerLookup {
  bot(id: string): { id: string; ownerUserId?: string } | null | undefined;
  botByThread(threadId: string): { id: string; ownerUserId?: string } | null | undefined;
  groupByThread(threadId: string): { memberIds: string[]; ownerUserId?: string } | null | undefined;
  group(id: string): { memberIds: string[]; ownerUserId?: string } | null | undefined;
}

export interface ProfileOwnerContext {
  botId?: string;
  threadId?: string;
  groupId?: string;
}

/**
 * The account whose About me a turn uses.
 *
 * A persisted thread owner is authoritative; a supplied bot id that disagrees
 * with it is logged and ignored rather than silently changing the profile.
 * An unknown thread fails closed in a hosted workspace. The sender is never an
 * input: the person talking must not change which profile a bot receives.
 */
export function resolveProfileOwner(
  context: ProfileOwnerContext,
  lookup: ProfileOwnerLookup,
  hosted: boolean,
): ProfileOwner {
  const fromPersisted = (userId: unknown, where: string): ProfileOwner => {
    if (userId === undefined || userId === null || userId === "") {
      if (!hosted) return localProfileOwner();
      console.warn(`[profile-owner] ${where} has no owner account; no About me`);
      return null;
    }
    const owner = userProfileOwner(userId);
    if (!owner) {
      console.warn(`[profile-owner] ${where} has an invalid owner account; no About me`);
      return null;
    }
    return owner;
  };

  if (context.threadId) {
    const threadBot = lookup.botByThread(context.threadId);
    if (threadBot) {
      if (context.botId && context.botId !== threadBot.id) {
        console.warn(
          `[profile-owner] thread ${context.threadId} belongs to bot ${threadBot.id}, not ${context.botId}; using the thread's owner`,
        );
      }
      return fromPersisted(threadBot.ownerUserId, `thread ${context.threadId}`);
    }
    const group = lookup.groupByThread(context.threadId);
    if (group) {
      if (context.botId) {
        const executing = lookup.bot(context.botId);
        if (!executing || !group.memberIds.includes(context.botId)) {
          console.warn(
            `[profile-owner] bot ${context.botId} is not a member of the room on thread ${context.threadId}; no About me`,
          );
          return null;
        }
        return fromPersisted(executing.ownerUserId, `bot ${context.botId} in a room`);
      }
      return fromPersisted(group.ownerUserId, `room on thread ${context.threadId}`);
    }
    console.warn(`[profile-owner] unknown thread ${context.threadId}; no About me`);
    return hosted ? null : localProfileOwner();
  }

  if (context.botId) {
    const bot = lookup.bot(context.botId);
    if (!bot) {
      console.warn(`[profile-owner] unknown bot ${context.botId}; no About me`);
      return hosted ? null : localProfileOwner();
    }
    return fromPersisted(bot.ownerUserId, `bot ${context.botId}`);
  }

  if (context.groupId) {
    const group = lookup.group(context.groupId);
    if (!group) {
      console.warn(`[profile-owner] unknown room ${context.groupId}; no About me`);
      return hosted ? null : localProfileOwner();
    }
    return fromPersisted(group.ownerUserId, `room ${context.groupId}`);
  }

  return hosted ? null : localProfileOwner();
}

/** The owner used by HTTP profile routes: the signed-in account, never a
 * thread or bot. Loopback on a desktop is the local owner; loopback on a
 * hosted workspace is not a person and gets no profile. */
export function profileOwnerForRequest(
  auth: { kind: "loopback" } | { kind: "session"; session: { userId?: string } },
  hosted: boolean,
): ProfileOwner {
  if (auth.kind === "session") return userProfileOwner(auth.session.userId);
  return hosted ? null : localProfileOwner();
}
