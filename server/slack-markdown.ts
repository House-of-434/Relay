/** Slack renders mrkdwn, not CommonMark: *bold*, <url|label>, and escaped
 * &/</>. Relay writes CommonMark, so this is the boundary conversion. */
const LINK = /!?\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/g;

function escapeSlack(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function convertProse(value: string): string {
  const links: string[] = [];
  let out = value.replace(LINK, (_match, label: string, url: string) => {
    links.push(`<${url}|${label}>`);
    return `\uE000${links.length - 1}\uE000`;
  });
  out = escapeSlack(out);
  out = out.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
  out = out.replace(/\*\*([^*]+)\*\*/g, "*$1*");
  out = out.replace(/__([^_]+)__/g, "*$1*");
  out = out.replace(/~~([^~]+)~~/g, "~$1~");
  out = out.replace(/\uE000(\d+)\uE000/g, (_match, index: string) => links[Number(index)] ?? "");
  return out;
}

/** Convert Relay's Markdown to Slack mrkdwn. Fenced and inline code are left
 * alone; everything outside them is escaped before link syntax is restored. */
export function toSlackMarkdown(markdown: string): string {
  return markdown
    .split(CODE)
    .map((part, index) => (index % 2 === 1 ? part : convertProse(part)))
    .join("");
}

/** Split a Slack message without cutting a line unless it is itself too long. */
export function chunkSlackText(text: string, max = 3_500): string[] {
  if (!text) return [];
  const limit = Math.max(1, max);
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current) chunks.push(current);
    current = "";
  };
  for (const line of text.split("\n")) {
    const pieces = line.length > limit ? line.match(new RegExp(`.{1,${limit}}`, "gs")) ?? [line] : [line];
    for (const piece of pieces) {
      const next = current ? `${current}\n${piece}` : piece;
      if (next.length > limit) {
        push();
        current = piece;
      } else {
        current = next;
      }
    }
  }
  push();
  return chunks;
}
