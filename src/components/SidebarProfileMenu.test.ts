import { describe, expect, it } from "vitest";

import {
  appSettingsLabels,
  profileInitials,
  profileLabel,
  sessionIdentity,
  sidebarIdentity,
} from "./SidebarProfileMenu";
import { APP_REPOSITORY, DOCS_URL, platformLabel } from "@/lib/app-links";
import type { SessionState } from "@/lib/session";


describe("profileInitials", () => {
  it("takes the first letter of the first two words", () => {
    expect(profileInitials({ name: "Milind Soni" })).toBe("MS");
    expect(profileInitials({ name: "Ada Byron Lovelace" })).toBe("AB");
  });

  it("falls back to the email, then to a placeholder", () => {
    expect(profileInitials({ email: "you@x.dev" })).toBe("Y");
    expect(profileInitials({})).toBe("?");
    expect(profileInitials(undefined)).toBe("?");
  });

  it("ignores whitespace-only names", () => {
    expect(profileInitials({ name: "   ", email: "you@x.dev" })).toBe("Y");
  });
});

describe("profileLabel", () => {
  it("prefers the name, then the email, then You", () => {
    expect(profileLabel({ name: "Omkar", email: "o@x.dev" })).toBe("Omkar");
    expect(profileLabel({ email: "o@x.dev" })).toBe("o@x.dev");
    expect(profileLabel(undefined)).toBe("You");
  });
});

describe("sidebarIdentity", () => {
  const photo = "https://lh3.googleusercontent.com/a";
  it("keeps an intentional Relay name ahead of the login name", () => {
    expect(sidebarIdentity({ name: "Bubbles", email: "b@x.dev" }, { displayName: "Ada Lovelace", avatarUrl: photo }))
      .toEqual({ name: "Bubbles", person: "Bubbles", avatarUrl: photo });
  });

  it("falls back to the login name, then email, then You", () => {
    expect(sidebarIdentity({ email: "b@x.dev" }, { displayName: "Ada Lovelace", avatarUrl: photo }))
      .toEqual({ name: "Ada Lovelace", person: "Ada Lovelace", avatarUrl: photo });
    expect(sidebarIdentity({ email: "b@x.dev" }, null)).toEqual({ name: "b@x.dev", person: "b@x.dev" });
    expect(sidebarIdentity(undefined, null)).toEqual({ name: "You", person: null });
  });
});

// the icons-density tile shows the photo but no name, so its labels are the
// only place the person is said out loud — and they say who and what together
describe("appSettingsLabels", () => {
  const photo = "https://lh3.googleusercontent.com/a";

  it("names the signed-in person and the action they get", () => {
    expect(appSettingsLabels(sidebarIdentity({ email: "b@x.dev" }, { displayName: "Ada Lovelace", avatarUrl: photo })))
      .toEqual({ title: "Ada Lovelace — App settings", ariaLabel: "App settings for Ada Lovelace" });
  });

  it("still announces the action when nobody is signed in", () => {
    expect(appSettingsLabels(sidebarIdentity(undefined, null)))
      .toEqual({ title: "App settings", ariaLabel: "App settings" });
  });
});

describe("sessionIdentity", () => {
  const photo = "https://lh3.googleusercontent.com/a";
  const session = (claims: { displayName?: string; avatarUrl?: string }): SessionState =>
    ({ kind: "session", id: "s1", label: "Mac", scopes: ["client"], expiresAt: 1, ...claims }) as SessionState;

  // what the sidebar renders comes from the read main.tsx already made
  it("carries the login's claims out of a signed-in session", () => {
    expect(sessionIdentity(session({ displayName: "  Ada Lovelace  ", avatarUrl: photo })))
      .toEqual({ displayName: "Ada Lovelace", avatarUrl: photo });
  });

  it("keeps whichever claim the login did give", () => {
    expect(sessionIdentity(session({ avatarUrl: photo }))).toEqual({ avatarUrl: photo });
    expect(sessionIdentity(session({ displayName: "Ada Lovelace" }))).toEqual({ displayName: "Ada Lovelace" });
  });

  // an owner on their own machine, a claim-less session and an unanswered
  // server all leave the row on the typed name and initials
  it("has nothing to show without a signed-in Google session", () => {
    expect(sessionIdentity(session({}))).toBeNull();
    expect(sessionIdentity({ kind: "loopback" })).toBeNull();
    expect(sessionIdentity({ kind: "loopback", trust: "service" })).toBeNull();
    expect(sessionIdentity({ kind: "unreachable", error: "500" })).toBeNull();
    expect(sessionIdentity(null)).toBeNull();
    expect(sessionIdentity(undefined)).toBeNull();
  });
});

describe("platformLabel", () => {
  it("names the platforms we ship, and stays quiet otherwise", () => {
    expect(platformLabel("darwin")).toBe("macOS");
    expect(platformLabel("win32")).toBe("Windows");
    expect(platformLabel("linux")).toBe("Linux");
    expect(platformLabel("freebsd")).toBeNull();
    expect(platformLabel(undefined)).toBeNull();
  });
});

describe("outward links", () => {
  // every outward link lives under the House of 434 repo; pin them so a
  // future tidy-up does not quietly send one back to a fork or Discord
  it("points GitHub, docs, releases and license at the House of 434 repo", () => {
    expect(APP_REPOSITORY).toBe("https://github.com/House-of-434/Relay");
    expect(DOCS_URL).toBe("https://github.com/House-of-434/Relay/tree/main/docs");
  });
});
