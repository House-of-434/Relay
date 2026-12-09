import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import type { RelayActor } from "./actor-assertion.ts";
import { verifyInternalRequest } from "./internal-request.ts";
import { GOOGLE_API_SCOPE_CATALOG, GoogleApiGateway, MissingGoogleApiScopesError } from "./google-api.ts";
import type { GoogleConnectionMetadata } from "./google-connections.ts";

export const INTERNAL_CALENDAR_EVENTS_LIST = "/api/internal/calendar/events/list";
/** Monitor-only projection: same route auth, but it carries the join surface
 *  (hangoutLink/conferenceData/recurringEventId/originalStartTime) the capture
 *  pipeline needs and tolerates the skeletal rows a sync stream returns for
 *  cancelled events. The agent route never returns these fields. */
export const INTERNAL_CALENDAR_EVENTS_LIST_JOIN = "/api/internal/calendar/events/list-join";
export const INTERNAL_CALENDAR_EVENTS_CREATE = "/api/internal/calendar/events/create";
export const INTERNAL_CALENDAR_EVENTS_UPDATE = "/api/internal/calendar/events/update";
export const INTERNAL_CALENDAR_EVENTS_DELETE = "/api/internal/calendar/events/delete";

const INTERNAL_CALENDAR_PATHS = [
  INTERNAL_CALENDAR_EVENTS_LIST,
  INTERNAL_CALENDAR_EVENTS_LIST_JOIN,
  INTERNAL_CALENDAR_EVENTS_CREATE,
  INTERNAL_CALENDAR_EVENTS_UPDATE,
  INTERNAL_CALENDAR_EVENTS_DELETE,
] as const;

/** Events are always addressed on the owner's primary calendar. A caller can
 * never name another calendar, and a request may not move an event between
 * calendars, so one connection cannot reach the owner's other schedules. */
const PRIMARY = "primary";

const MAX_TITLE = 500;
const MAX_DESCRIPTION = 8_000;
const MAX_LOCATION = 500;
const MAX_ATTENDEES = 50;
const MAX_LIST_RESULTS = 250;
const MAX_RANGE_DAYS = 366;

const rfc3339 = z.string().datetime({ offset: true });
const eventId = z.string().min(1).max(512);
const attendeeEmail = z.string().email().max(320);
const attendees = z.array(attendeeEmail).max(MAX_ATTENDEES);

/**
 * Notification intent, not Google's vocabulary. The caller states whether the
 * user wants guests told; this decides the provider parameter. Omitted means
 * "whatever is normal", which is to notify whenever guests are involved — a
 * silent reschedule is the failure this replaces.
 */
const notify = z.enum(["default", "yes", "no"]);

function sendUpdatesFor(intent: z.infer<typeof notify> | undefined, guestsInvolved: boolean): "all" | "none" {
  if (intent === "no") return "none";
  return guestsInvolved || intent === "yes" ? "all" : "none";
}

/**
 * An attendee change is a partial edit of one guest, never a replacement of the
 * whole list. Google replaces the array wholesale, so the connector merges by
 * email: a guest the model did not name must survive the edit.
 */
const attendeeChange = z.object({
  email: attendeeEmail,
  responseStatus: z.enum(["accepted", "tentative", "declined"]).optional(),
  comment: z.string().max(MAX_DESCRIPTION).optional(),
}).strict();

/** Mirrors the MCP tool schema exactly: a timed event may carry its own time
 * zone, and an all-day event is a bare date. A mismatch here rejects a call the
 * model was explicitly told it could make. */
const eventTime = z.union([
  z.object({ dateTime: rfc3339, timeZone: z.string().min(1).max(64).optional() }).strict(),
  z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict(),
]);

const listRangeSchema = z.object({
  timeMin: rfc3339,
  timeMax: rfc3339,
  maxResults: z.number().int().min(1).max(MAX_LIST_RESULTS).optional(),
  pageToken: z.string().min(1).max(2048).optional(),
}).strict();

/** A sync listing returns only changes since the token and cannot be combined
 *  with timeMin/timeMax/orderBy. It is accepted on the monitor route only. */
const listSyncSchema = z.object({
  syncToken: z.string().min(1).max(4096),
  maxResults: z.number().int().min(1).max(MAX_LIST_RESULTS).optional(),
  pageToken: z.string().min(1).max(2048).optional(),
}).strict();

const listSchema = z.union([listRangeSchema, listSyncSchema]);

const createSchema = z.object({
  summary: z.string().min(1).max(MAX_TITLE),
  start: eventTime,
  end: eventTime,
  description: z.string().max(MAX_DESCRIPTION).optional(),
  location: z.string().max(MAX_LOCATION).optional(),
  attendees: attendees.optional(),
  timeZone: z.string().min(1).max(64).optional(),
  /** Ask Google to attach a Meet link to the new event. */
  createMeet: z.boolean().optional(),
  notify: notify.optional(),
}).strict();

/** Patch-shaped on purpose: a caller who only moves a meeting should not have
 * to reconstruct the fields it is not changing. */
const updateSchema = z.object({
  eventId,
  summary: z.string().min(1).max(MAX_TITLE).optional(),
  start: eventTime.optional(),
  end: eventTime.optional(),
  description: z.string().max(MAX_DESCRIPTION).optional(),
  location: z.string().max(MAX_LOCATION).optional(),
  attendees: z.array(attendeeChange).max(MAX_ATTENDEES).optional(),
  /** Organizer-only: named guests to remove from the event. */
  removeAttendees: z.array(attendeeEmail).max(20).optional(),
  timeZone: z.string().min(1).max(64).optional(),
  notify: notify.optional(),
}).strict();

const deleteSchema = z.object({ eventId, notify: notify.optional() }).strict();

export interface InternalCalendarOptions {
  googleApi: GoogleApiGateway;
  listAccounts: (userId: string) => Promise<GoogleConnectionMetadata[]>;
  capability: string;
  actorSecret: string | undefined;
  now?: () => number;
}

export function isInternalCalendarPath(pathname: string): boolean {
  return (INTERNAL_CALENDAR_PATHS as readonly string[]).includes(pathname);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function safeSummary(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_TITLE) : "";
}

function safeEventTime(value: unknown): { dateTime?: string; date?: string; timeZone?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.dateTime === "string") {
    return typeof record.timeZone === "string" ? { dateTime: record.dateTime, timeZone: record.timeZone } : { dateTime: record.dateTime };
  }
  if (typeof record.date === "string") return { date: record.date };
  return undefined;
}

function safeAttendees(raw: unknown): Array<{ email: string; responseStatus?: string; self?: boolean; organizer?: boolean }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const attendee = entry as Record<string, unknown>;
    if (typeof attendee.email !== "string" || !attendee.email.includes("@")) return [];
    return [{
      email: attendee.email.slice(0, 320),
      ...(typeof attendee.responseStatus === "string" ? { responseStatus: attendee.responseStatus } : {}),
      // Ownership facts Google computes and forbids the caller from setting.
      // Without them the assistant cannot tell whose meeting it is looking at.
      ...(typeof attendee.self === "boolean" ? { self: attendee.self } : {}),
      ...(typeof attendee.organizer === "boolean" ? { organizer: attendee.organizer } : {}),
    }];
  });
}

/** Identity of whoever created or organizes the event, used to refuse actions
 * the connected account has no standing to take. */
function safePrincipal(raw: unknown): { email?: string; self?: boolean } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const principal = raw as Record<string, unknown>;
  const shaped: { email?: string; self?: boolean } = {};
  if (typeof principal.email === "string" && principal.email.includes("@")) shaped.email = principal.email.slice(0, 320);
  if (typeof principal.self === "boolean") shaped.self = principal.self;
  return shaped.email || shaped.self !== undefined ? shaped : undefined;
}

const MAX_URI = 2048;
const MAX_LABEL = 256;

/**
 * The join surface the capture pipeline needs: dial-in entry points with
 * their URIs and passcodes, bounded like every other field. The passcode
 * travels only as far as the join descriptor the monitor builds — it is
 * never logged and never persisted (see plans/scribe-stt.md §6.4).
 */
function safeConferenceData(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  if (!Array.isArray(data.entryPoints)) return undefined;
  const entryPoints = data.entryPoints.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const point = entry as Record<string, unknown>;
    if (typeof point.uri !== "string") return [];
    return [{
      ...(typeof point.entryPointType === "string" ? { entryPointType: point.entryPointType.slice(0, MAX_LABEL) } : {}),
      uri: point.uri.slice(0, MAX_URI),
      ...(typeof point.label === "string" ? { label: point.label.slice(0, MAX_LABEL) } : {}),
      ...(typeof point.passcode === "string" ? { passcode: point.passcode.slice(0, MAX_LABEL) } : {}),
    }];
  });
  return entryPoints.length > 0 ? { entryPoints } : undefined;
}

interface SafeEventOptions {
  /** Emit the join surface (hangoutLink/conferenceData/recurringEventId/
   *  originalStartTime). Monitor route only; the agent route omits all four. */
  includeJoin?: boolean;
  /** Keep events that lack start/end. A sync stream returns skeletal rows for
   *  cancelled events, and cancellation -> /stop depends on seeing them. */
  allowSkeletal?: boolean;
}

function safeEvent(raw: unknown, accountEmail: string, options: SafeEventOptions = {}): Record<string, unknown> | undefined {
  const { includeJoin = false, allowSkeletal = false } = options;
  if (!raw || typeof raw !== "object") return undefined;
  const event = raw as Record<string, unknown>;
  const start = safeEventTime(event.start);
  const end = safeEventTime(event.end);
  if (typeof event.id !== "string") return undefined;
  if (!allowSkeletal && (!start || !end)) return undefined;
  const conferenceData = safeConferenceData(event.conferenceData);
  const originalStart = event.originalStartTime;
  const originalStartTime = originalStart && typeof originalStart === "object" &&
    typeof (originalStart as Record<string, unknown>).dateTime === "string"
    ? (originalStart as Record<string, unknown>).dateTime as string
    : undefined;
  return {
    id: event.id,
    accountEmail,
    summary: safeSummary(event.summary),
    description: typeof event.description === "string" ? event.description.slice(0, MAX_DESCRIPTION) : undefined,
    location: typeof event.location === "string" ? event.location.slice(0, MAX_LOCATION) : undefined,
    status: event.status === "cancelled" ? "cancelled" : event.status === "tentative" ? "tentative" : "confirmed",
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    htmlLink: typeof event.htmlLink === "string" ? event.htmlLink.slice(0, 1024) : undefined,
    updated: typeof event.updated === "string" ? event.updated : undefined,
    ...(includeJoin && typeof event.hangoutLink === "string" ? { hangoutLink: event.hangoutLink.slice(0, MAX_URI) } : {}),
    ...(includeJoin && conferenceData ? { conferenceData } : {}),
    ...(includeJoin && typeof event.recurringEventId === "string" ? { recurringEventId: event.recurringEventId.slice(0, 512) } : {}),
    ...(includeJoin && originalStartTime ? { originalStartTime } : {}),
    ...(safePrincipal(event.organizer) ? { organizer: safePrincipal(event.organizer) } : {}),
    ...(safePrincipal(event.creator) ? { creator: safePrincipal(event.creator) } : {}),
    attendees: safeAttendees(event.attendees),
  };
}

/** The video join URL of a freshly created event, if Google attached one.
 * Only the URL crosses back — never dial-in passcodes. */
function safeMeetLink(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const event = raw as Record<string, unknown>;
  if (typeof event.hangoutLink === "string" && /^https?:\/\//.test(event.hangoutLink)) {
    return event.hangoutLink.slice(0, MAX_URI);
  }
  const conference = event.conferenceData;
  if (!conference || typeof conference !== "object") return undefined;
  const points = (conference as Record<string, unknown>).entryPoints;
  if (!Array.isArray(points)) return undefined;
  for (const point of points) {
    if (!point || typeof point !== "object") continue;
    const entry = point as Record<string, unknown>;
    if (entry.entryPointType === "video" && typeof entry.uri === "string" && /^https?:\/\//.test(entry.uri)) {
      return entry.uri.slice(0, MAX_URI);
    }
  }
  return undefined;
}

/** Google answers an invalid/expired syncToken with 410 Gone; the monitor drops
 *  the token and re-lists from scratch. */
function isInvalidSyncToken(error: unknown): boolean {
  const candidate = error as { response?: { status?: number }; code?: number | string } | undefined;
  const code = candidate?.code;
  return candidate?.response?.status === 410 || code === 410 || code === "410";
}

async function resolveCalendar(options: InternalCalendarOptions, actor: RelayActor): Promise<GoogleConnectionMetadata | undefined> {
  const calendars = (await options.listAccounts(actor.userId)).filter((account) => account.service === "google-calendar");
  if (calendars.length === 0) return undefined;
  if (calendars.length > 1) throw new Error("multiple connected calendars");
  return calendars[0]!;
}

/**
 * Calendar is reachable only for a verified actor and only for the single
 * calendar that actor connected. Every route requires the events scope for
 * writes and the read scope for reads; no caller-supplied identity, calendar,
 * or scope is honored, and no token or provider error leaves this boundary.
 *
 * The boundary is the shared capability plus the signed actor assertion, not
 * the peer's address: in the compose deployment the Tool Layer is a separate
 * container and is never a loopback peer.
 */
export async function handleInternalCalendar(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: InternalCalendarOptions,
): Promise<void> {
  const verified = await verifyInternalRequest(req, res, pathname, {
    capability: options.capability,
    actorSecret: options.actorSecret,
    now: options.now,
  }, pathname);
  if (!verified) return;
  const actor: RelayActor = verified.actor;
  const raw: unknown = verified.body;

  let calendar: GoogleConnectionMetadata | undefined;
  try {
    calendar = await resolveCalendar(options, actor);
  } catch {
    json(res, 409, { error: "several calendars are connected for this user" });
    return;
  }
  if (!calendar) {
    json(res, 404, { error: "Google Calendar is not connected for this user" });
    return;
  }

  // Both listing routes are reads; only create/update/delete need the write scope.
  const writing = pathname !== INTERNAL_CALENDAR_EVENTS_LIST && pathname !== INTERNAL_CALENDAR_EVENTS_LIST_JOIN;
  const requiredScope = writing
    ? GOOGLE_API_SCOPE_CATALOG["google-calendar"].eventsWrite
    : GOOGLE_API_SCOPE_CATALOG["google-calendar"].read;

  try {
    if (pathname === INTERNAL_CALENDAR_EVENTS_LIST || pathname === INTERNAL_CALENDAR_EVENTS_LIST_JOIN) {
      const join = pathname === INTERNAL_CALENDAR_EVENTS_LIST_JOIN;
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid calendar range" });
        return;
      }
      const data = parsed.data;
      if ("syncToken" in data && !join) {
        json(res, 400, { error: "syncToken is not accepted on this route" });
        return;
      }
      if ("timeMin" in data) {
        const start = Date.parse(data.timeMin);
        const finish = Date.parse(data.timeMax);
        if (!Number.isFinite(start) || !Number.isFinite(finish) || finish <= start ||
            finish - start > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
          json(res, 400, { error: "invalid calendar range" });
          return;
        }
      }
      let listed: { events: Record<string, unknown>[]; nextPageToken?: string; nextSyncToken?: string };
      try {
        listed = await options.googleApi.withClient(
          actor.userId,
          "google-calendar",
          calendar.id,
          [requiredScope],
          async (client) => {
            const response = await client.events.list({
              calendarId: PRIMARY,
              singleEvents: true,
              maxResults: data.maxResults ?? MAX_LIST_RESULTS,
              ...(data.pageToken ? { pageToken: data.pageToken } : {}),
              ...("syncToken" in data
                ? { syncToken: data.syncToken }
                : { timeMin: data.timeMin, timeMax: data.timeMax, orderBy: "startTime" }),
            });
            const events = (response.data.items ?? [])
              .map((item) => safeEvent(item, calendar!.email, { includeJoin: join, allowSkeletal: join }))
              .filter((item): item is Record<string, unknown> => Boolean(item));
            return { events, nextPageToken: response.data.nextPageToken ?? undefined, nextSyncToken: response.data.nextSyncToken ?? undefined };
          },
        );
      } catch (error) {
        // An invalid/expired syncToken is not a transient provider failure: the
        // monitor must drop it and re-list. Surface it distinctly.
        if ("syncToken" in data && isInvalidSyncToken(error)) {
          json(res, 410, { error: "sync token is invalid or expired" });
          return;
        }
        throw error;
      }
      json(res, 200, {
        calendar: { email: calendar.email },
        events: listed.events,
        ...(listed.nextPageToken ? { nextPageToken: listed.nextPageToken } : {}),
        ...(join && listed.nextSyncToken ? { nextSyncToken: listed.nextSyncToken } : {}),
      });
      return;
    }

    if (pathname === INTERNAL_CALENDAR_EVENTS_CREATE) {
      const parsed = createSchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid calendar event" });
        return;
      }
      const invitees = parsed.data.attendees ?? [];
      const notification = sendUpdatesFor(parsed.data.notify, invitees.length > 0);
      const created = await options.googleApi.withClient(
        actor.userId,
        "google-calendar",
        calendar.id,
        [requiredScope],
        async (client) => {
          const response = await client.events.insert({
            calendarId: PRIMARY,
            sendUpdates: notification,
            // conferenceData is only honored (and returned) when the caller
            // asks for version 1 explicitly.
            ...(parsed.data.createMeet ? { conferenceDataVersion: 1 } : {}),
            requestBody: {
              summary: parsed.data.summary,
              start: parsed.data.start,
              end: parsed.data.end,
              ...(parsed.data.description === undefined ? {} : { description: parsed.data.description }),
              ...(parsed.data.location === undefined ? {} : { location: parsed.data.location }),
              ...(invitees.length === 0 ? {} : { attendees: invitees.map((email) => ({ email })) }),
              ...(parsed.data.timeZone === undefined ? {} : { timeZone: parsed.data.timeZone }),
              ...(parsed.data.createMeet ? {
                conferenceData: {
                  createRequest: {
                    requestId: randomUUID(),
                    conferenceSolutionKey: { type: "hangoutsMeet" },
                  },
                },
              } : {}),
            },
          });
          return {
            event: safeEvent(response.data, calendar!.email),
            meetLink: parsed.data.createMeet ? safeMeetLink(response.data) : undefined,
          };
        },
      );
      json(res, 200, {
        calendar: { email: calendar.email },
        event: created.event,
        invited: notification === "none" ? [] : invitees,
        notifications: notification,
        ...(created.meetLink ? { meetLink: created.meetLink } : {}),
      });
      return;
    }

    if (pathname === INTERNAL_CALENDAR_EVENTS_UPDATE) {
      const parsed = updateSchema.safeParse(raw);
      if (!parsed.success || !parsed.data.eventId) {
        json(res, 400, { error: "invalid calendar event update" });
        return;
      }
      const { eventId: target, notify: intent, attendees: changes, removeAttendees, ...patch } = parsed.data;
      const connectedEmail = calendar.email.toLowerCase();
      // A response is personal. Even the organizer cannot answer on another
      // guest's behalf, so refuse that before reading or writing anything.
      if (changes?.some((entry) =>
        entry.email.toLowerCase() !== connectedEmail &&
        (entry.responseStatus !== undefined || entry.comment !== undefined)
      )) {
        json(res, 409, { error: "you can only change your own response" });
        return;
      }
      let rejection: string | undefined;
      const updated = await options.googleApi.withClient(
        actor.userId,
        "google-calendar",
        calendar.id,
        [requiredScope],
        async (client) => {
          // Google replaces the attendee array wholesale, so applying a guest
          // patch or a removal needs the current event first.
          let merged: Array<Record<string, unknown>> | undefined;
          if (changes !== undefined || removeAttendees !== undefined) {
            const current = await client.events.get({ calendarId: PRIMARY, eventId: target });
            const list = Array.isArray(current.data.attendees) ? current.data.attendees : [];
            const self = list.find((entry) => (entry as { self?: boolean }).self === true);
            const organizer = current.data.organizer as { self?: boolean; email?: string } | undefined;
            const isOrganizer = organizer?.self === true ||
              (typeof organizer?.email === "string" && organizer.email.toLowerCase() === connectedEmail);
            const byEmail = new Map<string, Record<string, unknown>>();
            for (const entry of list) {
              const record = entry as Record<string, unknown>;
              const key = typeof record.email === "string" ? record.email.toLowerCase() : "";
              if (key) byEmail.set(key, { ...record });
            }
            if (isOrganizer) {
              // The organizer patches the guest list: new emails are added,
              // named entries are updated, unmentioned guests stay, and
              // removeAttendees drops named guests. An empty list is a no-op.
              for (const change of changes ?? []) {
                const key = change.email.toLowerCase();
                const entry = byEmail.get(key) ?? { email: change.email };
                if (change.responseStatus !== undefined) entry.responseStatus = change.responseStatus;
                if (change.comment !== undefined) entry.comment = change.comment;
                byEmail.set(key, entry);
              }
              for (const email of removeAttendees ?? []) byEmail.delete(email.toLowerCase());
              merged = [...byEmail.values()];
            } else {
              if (!self) {
                // Answering someone else's meeting is not a thing. Saying so is
                // clearer than letting Google reject a shared-property edit.
                rejection = "the connected account is not an attendee of this event";
                return undefined;
              }
              if (removeAttendees !== undefined || changes?.some((entry) => entry.email.toLowerCase() !== connectedEmail)) {
                // A guest may answer for themselves, never add or remove seats.
                rejection = "only the organizer can change the guest list";
                return undefined;
              }
              // Merge into the existing list so answering an invitation keeps
              // every other guest's seat.
              for (const change of changes ?? []) {
                const key = change.email.toLowerCase();
                const entry = byEmail.get(key) ?? { email: change.email };
                if (change.responseStatus !== undefined) entry.responseStatus = change.responseStatus;
                if (change.comment !== undefined) entry.comment = change.comment;
                byEmail.set(key, entry);
              }
              merged = [...byEmail.values()];
            }
          }
          // Notifying an event with no guests sends nothing, so the guest count
          // is irrelevant here and a plain edit costs one request. Only an
          // explicit "don't tell anyone" holds the notices back.
          const notification = intent === "no" ? "none" : "all";
          const response = await client.events.update({
            calendarId: PRIMARY,
            eventId: target,
            sendUpdates: notification,
            requestBody: {
              ...patch,
              ...(merged === undefined ? {} : { attendees: merged }),
            },
          });
          return { event: safeEvent(response.data, calendar!.email), notification };
        },
      );
      if (rejection) {
        json(res, 409, { error: rejection });
        return;
      }
      json(res, 200, { calendar: { email: calendar.email }, event: updated?.event, notifications: updated?.notification });
      return;
    }

    if (pathname === INTERNAL_CALENDAR_EVENTS_DELETE) {
      const parsed = deleteSchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid calendar event deletion" });
        return;
      }
      const target = parsed.data.eventId;
      const notification = parsed.data.notify === "no" ? "none" : "all";
      let rejection: string | undefined;
      await options.googleApi.withClient(
        actor.userId,
        "google-calendar",
        calendar.id,
        [requiredScope],
        async (client) => {
          if (notification === "all") {
            // Telling guests a meeting is off is the organizer's call. Anyone
            // else deleting their own copy is fine, but it must not pretend to
            // have cancelled the meeting.
            const current = await client.events.get({ calendarId: PRIMARY, eventId: target });
            const organizer = (current.data.organizer as { self?: boolean } | undefined)?.self === true;
            const hasGuests = Array.isArray(current.data.attendees) && current.data.attendees.length > 0;
            if (!organizer && hasGuests) {
              rejection = "the connected account does not organize this event, so attendees cannot be notified";
              return;
            }
          }
          await client.events.delete({ calendarId: PRIMARY, eventId: target, sendUpdates: notification });
          return true;
        },
      );
      if (rejection) {
        json(res, 409, { error: rejection });
        return;
      }
      json(res, 200, { calendar: { email: calendar.email }, deleted: target, notifications: notification });
      return;
    }
  } catch (error) {
    // A read-only grant cannot write. Say so plainly: the owner has to
    // reconnect, and an opaque provider failure would read as a transient bug
    // and invite blind retries.
    if (error instanceof MissingGoogleApiScopesError) {
      json(res, 409, {
        error: writing
          ? "Google Calendar is connected read-only. Reconnect Calendar to allow changes."
          : "Google Calendar is not connected with the required permission. Reconnect Calendar.",
      });
      return;
    }
    json(res, 502, { error: "Google Calendar request failed" });
  }
}