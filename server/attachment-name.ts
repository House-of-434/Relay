import { posix } from "node:path";

/** A display name safe to put in chat for a file the user or a bot supplied.
 * Directory parts are dropped rather than trusted, control and reserved
 * characters are replaced, leading dots and runs of whitespace are cleaned,
 * and the result is bounded. The fallback is used when nothing usable is
 * left. Shared by bot attach_file and Slack input so both surfaces agree on
 * what a name may contain. */
export function safeAttachmentName(requested: string | undefined, fallback: string): string {
  const cleaned = (requested ?? "").trim().replace(/\\/g, "/");
  const base = cleaned ? posix.basename(cleaned) : "";
  const safe = Array.from(base, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || "<>:\"|?*".includes(character) ? "_" : character;
  }).join("");
  const name = safe
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(name).slice(0, 180).join("") || fallback;
}
