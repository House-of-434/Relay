// A compact message-level gallery. Image pixels keep the existing attachment
// path validation; local files and videos only load after an explicit action
// through the server's exact-message file authorization.
import { useEffect, useMemo, useRef, useState } from "react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ChevronDown, ChevronUp, Download, Film, Music, Play, X } from "lucide-react";
import { attachmentBasename, type TranscriptFileAttachment, type TranscriptImageAttachment } from "@/lib/composer-attachments";
import { isAudioAttachment, isVideoAttachment } from "@/lib/composer-attachments";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { windowsPathDestinations } from "../../shared/markdown-windows-paths";
import { localFilePath } from "./ChatMarkdown";
import {
  AttachedFileChip,
  AttachmentPreviewDialog,
  AttachmentThumbnail,
  messageFileDownloadUrl,
  messageFileStreamUrl,
  previewImage,
  safeDownloadFilename,
  type MessageAttachmentContext,
  type PreviewImage,
} from "./AttachmentPreview";

export { isAudioAttachment, isVideoAttachment };

export interface GalleryFile extends TranscriptFileAttachment {
  /** The file came from a rendered Markdown link rather than a user upload. */
  linked?: boolean;
}

type MarkdownNode = {
  type: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
};

function fileIdentity(path: string): string {
  // This is only presentation deduplication, never an authorization check.
  // localFilePath has already decoded file:// once, including literal #/?
  // characters in filenames. Only raw Markdown paths have suffixes to strip.
  if (/^file:\/\//i.test(path)) return localFilePath(path) ?? path;
  try { return decodeURIComponent(path.split(/[?#]/, 1)[0]!); }
  catch { return path; }
}

/** Real Markdown links only: prose, examples, images, and remote URLs don't
 * turn into host file cards. The server independently validates every click. */
export function collectMessageFiles(text: string, existingPaths: readonly string[] = []): GalleryFile[] {
  const tree: MarkdownNode = fromMarkdown(text, { mdastExtensions: [windowsPathDestinations] });
  const definitions = new Map<string, string>();
  const links: MarkdownNode[] = [];
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    } else if (node.type === "link" || node.type === "linkReference") {
      // Linked images already have a thumbnail in the Markdown renderer.
      if (!node.children?.some((child) => child.type === "image" || child.type === "imageReference")) links.push(node);
    }
    if (node.children) pending.push(...[...node.children].reverse());
  }
  const seen = new Set(existingPaths.map(fileIdentity));
  return links.flatMap((node) => {
    const href = node.url ?? (node.identifier ? definitions.get(node.identifier) : undefined);
    const path = localFilePath(href);
    if (!path || !href) return [];
    const identity = fileIdentity(href);
    if (seen.has(identity)) return [];
    seen.add(identity);
    // Send the authored spelling, not the decoded display path: the server
    // owns the one decode at its authorization/file-opening boundary.
    return [{ path: href, name: safeDownloadFilename(attachmentBasename(identity)), linked: true }];
  });
}

type MessageAttachmentEntry = { path: string; kind?: string; name?: string };
const NO_GENERATED_ATTACHMENTS: readonly MessageAttachmentEntry[] = [];

/** A bot message's stored attachments as the gallery wants them: image paths,
 * plus documents, audio and video attached with attach_file as private files
 * (authorized by the message itself, like a user's own upload). */
export function splitMessageAttachments(attachments: readonly MessageAttachmentEntry[] = NO_GENERATED_ATTACHMENTS): { images: string[]; files: GalleryFile[] } {
  const images: string[] = [];
  const files: GalleryFile[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === "file") files.push({ path: attachment.path, name: attachment.name || attachmentBasename(attachment.path), private: true });
    else if (attachment.kind === "image" || attachment.kind === undefined) images.push(attachment.path);
  }
  return { images, files };
}

/** Group/room rows can share the gallery without parsing every old message
 * on unrelated state updates. Preserve the message's original attachment array. */
export function MessageAttachmentGallery({ text, attachments = NO_GENERATED_ATTACHMENTS, message, eager, className }: {
  text: string;
  attachments?: readonly MessageAttachmentEntry[];
  message: MessageAttachmentContext;
  eager?: boolean;
  className?: string;
}) {
  const attached = useMemo(() => splitMessageAttachments(attachments), [attachments]);
  const files = useMemo(
    () => [...attached.files, ...collectMessageFiles(text, [...attached.images, ...attached.files.map((file) => file.path)])],
    [text, attached],
  );
  return <AttachmentGallery images={attached.images} files={files} message={message} eager={eager} className={className} />;
}

/** A message's attachments as a standalone block under the message, never
 * inside its bubble or the "Worked for" fold: the turn's narration
 * attachments are hoisted onto the terminal answer (ChatView's transcript),
 * and an attachments-only message is exactly this block with no bubble. */
export function MessageAttachments(props: (
  { images?: Array<string | TranscriptImageAttachment>; files?: GalleryFile[] }
  | { text: string; attachments?: readonly MessageAttachmentEntry[] }
) & {
  message: MessageAttachmentContext;
  eager?: boolean;
  className?: string;
}) {
  const { message, eager, className } = props;
  if ("text" in props) {
    return (
      <MessageAttachmentGallery
        text={props.text}
        attachments={props.attachments}
        message={message}
        eager={eager}
        className={className}
      />
    );
  }
  return (
    <AttachmentGallery
      images={props.images}
      files={props.files}
      message={message}
      eager={eager}
      className={className}
    />
  );
}

/** Video and audio stream straight from the message grant. The server serves
 * GET with Range, so a large source video seeks without the page ever holding
 * it in memory. */
function VideoAttachment({ file, message }: { file: GalleryFile; message: MessageAttachmentContext }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState("");
  const playButton = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (src) videoRef.current?.focus();
  }, [src]);

  const play = () => {
    setError("");
    setSrc(messageFileStreamUrl(file.path, message));
  };
  const close = () => {
    setSrc(null);
    setError("");
    // The button is hidden while the preview is mounted.
    requestAnimationFrame(() => playButton.current?.focus());
  };

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-hairline/40 bg-inset/40">
      <div className="relative flex aspect-[4/3] items-center justify-center bg-inset">
        {src && !error ? (
          <video
            ref={videoRef}
            src={src}
            tabIndex={0}
            controls
            playsInline
            preload="metadata"
            aria-label={t("attach.previewVideo", { name: file.name })}
            className="max-h-full max-w-full"
            onError={() => setError(t("attach.videoUnavailable"))}
          />
        ) : (
          <button
            ref={playButton}
            type="button"
            onClick={play}
            aria-label={t("attach.previewVideo", { name: file.name })}
            className="flex size-full flex-col items-center justify-center gap-2 p-3 text-center text-ink-secondary transition-colors hover:bg-raised/60 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
          >
            <Play size={24} />
            <span className="text-[12px]">{error ? t("chat.retry") : t("attach.loadVideo")}</span>
            {!error && <span className="text-[10.5px]">{t("attach.videoHint")}</span>}
          </button>
        )}
        {(src || error) && (
          <button type="button" aria-label={t("attach.closeVideo")} onClick={close} className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-panel/90 text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
            <X size={14} />
          </button>
        )}
        {!src && <Film size={13} className="pointer-events-none absolute left-2 top-2 text-ink-secondary/50" />}
      </div>
      {error && (
        <div className="space-y-1 px-3 py-2">
          <p role="alert" className="text-[11px] text-danger">{error}</p>
          <p className="text-[10.5px] text-ink-secondary">{t("attach.mediaExpired")}</p>
        </div>
      )}
      <AttachedFileChip bare file={file} linked={file.linked} message={message} className="border-t border-hairline/30" />
    </div>
  );
}

/** A clip is a name and a play button; the stream mounts on that click. */
function AudioAttachment({ file, message }: { file: GalleryFile; message: MessageAttachmentContext }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState("");
  const play = () => {
    setError("");
    setSrc(messageFileStreamUrl(file.path, message));
  };

  return (
    <div className="inline-flex w-72 max-w-full flex-col gap-1.5 rounded-2xl border border-hairline/30 bg-inset/60 px-3 py-2.5 text-left">
      <div className="flex items-center gap-2">
        {src ? <Music size={14} className="shrink-0 text-accent" aria-hidden="true" />
          : (
            <button type="button" onClick={play} aria-label={t("attach.previewAudio", { name: file.name })}
              className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent transition-colors hover:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
              <Play size={13} fill="currentColor" />
            </button>
          )}
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink" title={file.name}>{file.name}</span>
        {src && <a href={messageFileDownloadUrl(file.path, message)} download={file.name} aria-label={t("attach.saveAria", { name: file.name })} title={t("attach.saveAria", { name: file.name })}
          className="shrink-0 rounded-lg p-1 text-ink-secondary hover:bg-raised hover:text-ink"><Download size={14} /></a>}
      </div>
      {src && !error && <audio src={src} controls autoPlay preload="metadata" aria-label={t("attach.previewAudio", { name: file.name })} onError={() => { setSrc(null); setError(t("attach.audioUnavailable")); }} className="h-9 w-full" />}
      {error && <p role="alert" className="text-[11px] text-danger">{error}</p>}
    </div>
  );
}

type GalleryItem = { key: string } & (
  | { kind: "image"; image: PreviewImage }
  | { kind: "video" | "audio" | "file"; file: GalleryFile }
);

export function AttachmentGallery({ images = [], files = [], message, eager = false, className }: {
  images?: Array<string | TranscriptImageAttachment>;
  files?: GalleryFile[];
  message?: MessageAttachmentContext;
  eager?: boolean;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<PreviewImage | null>(null);
  const items = useMemo(() => {
    const seen = new Set<string>();
    const result: GalleryItem[] = [];
    for (const reference of images) {
      const path = typeof reference === "string" ? reference : reference.path;
      const key = fileIdentity(path);
      if (seen.has(key)) continue;
      seen.add(key);
      const image = typeof reference === "string" || reference.private
        ? previewImage(path, typeof reference === "string" ? undefined : reference.name)
        : null;
      if (image) result.push({ key, kind: "image", image });
      else result.push({ key, kind: "file", file: typeof reference === "string" ? { path, name: attachmentBasename(path) } : reference });
    }
    for (const file of files) {
      const key = fileIdentity(file.path);
      if (seen.has(key)) continue;
      seen.add(key);
      const trusted = Boolean(message && (file.private || file.linked));
      result.push({ key, kind: trusted && isVideoAttachment(file.path) ? "video" : trusted && isAudioAttachment(file.path) ? "audio" : "file", file });
    }
    return result;
  }, [images, files, message]);
  if (!items.length) return null;
  const shown = expanded ? items : items.slice(0, 4);
  const media = shown.filter((item) => item.kind === "image" || item.kind === "video");
  const audio = shown.filter((item) => item.kind === "audio");
  const fileRows = shown.filter((item) => item.kind === "file");
  const previews = items.flatMap((item) => item.kind === "image" ? [item.image] : []);

  return (
    <section aria-label={items.length === 1 ? t("attach.gallerySingle") : t("attach.galleryCount", { count: items.length })} className={cn("mb-1.5 w-[min(34rem,70vw)] max-w-full space-y-1.5 text-left whitespace-normal", className)}>
      {media.length > 0 && (
        <div className={cn("grid gap-2", media.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
          {media.map((item) => item.kind === "image" ? (
            <div key={item.key} className="min-w-0" title={item.image.name}>
              <AttachmentThumbnail key={item.image.src} image={item.image} eager={eager} onPreview={() => setSelected(item.image)} className="max-h-72 rounded-2xl border-0 bg-transparent" />
            </div>
          ) : item.kind === "video" && message ? (
            <VideoAttachment key={`${message.threadId}:${message.messageId}:${item.key}`} file={item.file} message={message} />
          ) : null)}
        </div>
      )}
      {audio.length > 0 && (
        <div className="flex flex-col items-start gap-1.5">
          {audio.map((item) => item.kind === "audio" && message
            ? <AudioAttachment key={`${message.threadId}:${message.messageId}:${item.key}`} file={item.file} message={message} />
            : null)}
        </div>
      )}
      {fileRows.length > 0 && (
        <div className="w-full max-w-[259px] divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-inset">
          {fileRows.map((item) => item.kind === "file" && (
            <AttachedFileChip key={item.key} bare file={item.file} linked={item.file.linked} message={message} />
          ))}
        </div>
      )}
      {items.length > 4 && (
        <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className="flex min-h-8 items-center gap-1 rounded-lg px-1 py-1 text-[11px] text-ink-secondary transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {expanded ? t("attach.showLess") : t("attach.showMore", { count: items.length - 4 })}
        </button>
      )}
      {selected && previews.some((image) => image.src === selected.src) && (
        <AttachmentPreviewDialog image={selected} images={previews} initialIndex={previews.findIndex((image) => image.src === selected.src)} onClose={() => setSelected(null)} />
      )}
    </section>
  );
}
