import { describe, expect, it } from "vitest";

import {
  orgCardAction,
  orgCardNotes,
  orgContentsLine,
  orgModeBadge,
  orgPublisherLine,
  packageProvenance,
  type OrgLibraryPackage,
} from "./org-library";


function entry(patch: Partial<OrgLibraryPackage> = {}): OrgLibraryPackage {
  return {
    packageId: "22222222-2222-4222-8222-222222222222",
    ref: "acme/sales-desk",
    name: "Sales desk",
    tagline: "Qualify leads, research prospects and write outreach.",
    kind: "team",
    publisher: { organizationId: "33333333-3333-4333-8333-333333333333", name: "Acme Partners", self: false },
    mode: "available",
    release: { version: "1.3.0", sha256: "a".repeat(64), sizeBytes: 10, formatVersion: 2, publishedAt: 1, notes: "" },
    contents: { bots: 3, skills: 3, presets: 1, rooms: 1, routines: 2, connections: 1, botNames: ["Morgan", "Scout", "Quill"] },
    scanFindings: 0,
    blob: "ready",
    installed: null,
    ...patch,
  };
}

describe("the shelf card", () => {
  it("offers Add only for a verified file it can read", () => {
    expect(orgCardAction(entry())).toBe("add");
    expect(orgCardAction(entry({ blob: "unavailable" }))).toBe("notReady");
    expect(orgCardAction(entry({ blob: "unsupported" }))).toBe("updateApp");
    expect(orgCardAction(entry({ release: null, blob: "unavailable" }))).toBe("noRelease");
    expect(orgCardAction(entry({ installed: { installId: "b".repeat(32), release: "1.3.0", status: "installed" } }))).toBe("added");
    expect(orgCardAction(entry({ installed: { installId: "b".repeat(32), release: "1.3.0", status: "withdrawn" } }))).toBe("added");
    // Removed locally: the person may add it again.
    expect(orgCardAction(entry({ installed: { installId: "b".repeat(32), release: "1.3.0", status: "removed" } }))).toBe("add");
  });

  it("names the publisher, the Recommended badge, a waiting release and a withdrawal", () => {
    expect(orgPublisherLine(entry())).toBe("From Acme Partners");
    expect(orgPublisherLine(entry({ publisher: { organizationId: "x", name: "Customer Co", self: true } }))).toBe("Your organization");
    expect(orgModeBadge(entry())).toBeNull();
    expect(orgModeBadge(entry({ mode: "required" }))).toBe("Recommended by Acme Partners");
    expect(orgCardNotes(entry({ installed: { installId: "b".repeat(32), release: "1.2.0", status: "installed" } }))).toEqual([
      "Version 1.3.0 available. Updates arrive automatically in an upcoming Relay update.",
    ]);
    expect(orgCardNotes(entry({ release: null, installed: { installId: "b".repeat(32), release: "1.3.0", status: "withdrawn" } }))).toEqual([
      "Withdrawn by Acme Partners",
    ]);
    expect(orgContentsLine(entry().contents)).toBe("Bots: 3 · Skills: 3 · Preset bots: 1 · Group chats: 1 · Routines: 2 · Connections: 1");
    expect(orgContentsLine({ bots: 0, skills: 2, presets: 0, rooms: 0, routines: 0, connections: 0, botNames: [] })).toBe("Skills: 2");
  });


});

describe("the preview and the provenance line", () => {
  it("says where a bot came from, and when its release was withdrawn", () => {
    expect(packageProvenance(undefined)).toBeNull();
    // A bot imported from a file (old records have no source) shows nothing
    // new: with no organization, Bot settings stays as it was.
    expect(packageProvenance({ id: "sales-desk", name: "Sales desk", release: "1.3.0", requiredApps: [] })).toBeNull();
    expect(packageProvenance({ id: "sales-desk", name: "Sales desk", release: "1.3.0", requiredApps: [], source: "file", installId: "f".repeat(32) })).toBeNull();
    const stamp = { id: "sales-desk", name: "Sales desk", release: "1.3.0", requiredApps: [], source: "org" as const, installId: "d".repeat(32),
      publisher: { organizationId: "p", slug: "acme", name: "Acme Partners" } };
    expect(packageProvenance(stamp)).toEqual({ line: "From Sales desk 1.3.0 · Acme Partners", withdrawn: null });
    expect(packageProvenance(stamp, [{ installId: "d".repeat(32), packageId: "x", name: "Sales desk", release: "1.3.0", status: "withdrawn", publisher: "Acme Partners" }]))
      .toEqual({ line: "From Sales desk 1.3.0 · Acme Partners", withdrawn: "Withdrawn by Acme Partners" });
  });
});
