/** Stale Chrome profile-lock cleanup.
 *
 * A killed container leaves `SingletonLock/Cookie/Socket` symlinks in the
 * persistent profile pointing at the dead hostname/PID. The next
 * `launchPersistentContext` then exits immediately ("Target page, context or
 * browser has been closed") even though no Chrome is running.
 *
 * Cleanup is safe-only: it removes the three lock symlinks **iff** no live
 * Chrome process references this profile dir. It never touches profile data.
 */
import { lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const LOCK_NAMES = ["SingletonLock", "SingletonCookie", "SingletonSocket"] as const;

/** True when any process under `procRoot` has this profile dir in its cmdline
 *  and looks like a Chrome/Chromium process. A missing/unreadable proc root
 *  (non-Linux dev machines) reads as "no Chrome". */
export function chromeRunningForProfile(profileDir: string, procRoot = "/proc"): boolean {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline: string;
    try {
      cmdline = readFileSync(join(procRoot, entry, "cmdline"), "utf8");
    } catch {
      continue;
    }
    if (!cmdline.includes(profileDir)) continue;
    if (/chrom/i.test(cmdline) || cmdline.includes("chrome")) return true;
  }
  return false;
}

/** Remove stale Singleton* locks from `profileDir` when no Chrome is using
 *  it. Returns the names removed. Logs each removal (and the skip decision). */
export function cleanupStaleChromeLocks(
  profileDir: string,
  procRoot = "/proc",
  log: (msg: string) => void = (m) => console.log(m),
): string[] {
  if (chromeRunningForProfile(profileDir, procRoot)) {
    log(`chrome profile locks kept (live Chrome using ${profileDir})`);
    return [];
  }
  const removed: string[] = [];
  for (const name of LOCK_NAMES) {
    const path = join(profileDir, name);
    try {
      lstatSync(path); // broken symlinks count: lstat does not follow
    } catch {
      continue;
    }
    try {
      unlinkSync(path);
      removed.push(name);
      log(`removed stale chrome profile lock ${path}`);
    } catch {
      /* best effort: launch will surface a real failure */
    }
  }
  return removed;
}
