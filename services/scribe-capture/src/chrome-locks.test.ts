import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { chromeRunningForProfile, cleanupStaleChromeLocks } from "./chrome-locks.js";

function fakeProfile(withLocks = true): string {
  const dir = mkdtempSync(join(tmpdir(), "chrome-profile-"));
  if (withLocks) {
    symlinkSync("deadhost-123", join(dir, "SingletonLock"));
    symlinkSync("12345", join(dir, "SingletonCookie"));
    symlinkSync("/nonexistent/SingletonSocket", join(dir, "SingletonSocket"));
  }
  return dir;
}

function fakeProc(profileDir: string, withChrome: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "fake-proc-"));
  const pidDir = join(root, "4242");
  mkdirSync(pidDir, { recursive: true });
  const cmdline = withChrome
    ? `/ms-playwright/chromium/chrome\0--user-data-dir=${profileDir}\0`
    : `/usr/bin/unrelated\0`;
  writeFileSync(join(pidDir, "cmdline"), cmdline);
  return root;
}

test("stale locks are removed when no Chrome uses the profile", () => {
  const profile = fakeProfile();
  const proc = fakeProc(profile, false);
  const logs: string[] = [];
  const removed = cleanupStaleChromeLocks(profile, proc, (m) => logs.push(m));
  assert.deepEqual(removed.sort(), ["SingletonCookie", "SingletonLock", "SingletonSocket"]);
  assert.ok(logs.some((l) => l.includes("SingletonLock")));
});

test("locks are kept while a Chrome process uses the profile", () => {
  const profile = fakeProfile();
  const proc = fakeProc(profile, true);
  assert.equal(chromeRunningForProfile(profile, proc), true);
  assert.deepEqual(cleanupStaleChromeLocks(profile, proc, () => {}), []);
});

test("absent locks are a no-op", () => {
  const profile = fakeProfile(false);
  const proc = fakeProc(profile, false);
  assert.deepEqual(cleanupStaleChromeLocks(profile, proc, () => {}), []);
});

test("missing proc root reads as no Chrome (dev machines)", () => {
  const profile = fakeProfile();
  assert.equal(chromeRunningForProfile(profile, "/nonexistent-proc"), false);
  assert.equal(cleanupStaleChromeLocks(profile, "/nonexistent-proc", () => {}).length, 3);
});
