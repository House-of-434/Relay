// Soul + Spirit: the shipped, read-only instructions a Relay agent runs on,
// and the person's editable additions appended after them. Edits go to the
// record as `spirit` through the normal bot patch; the server writes the
// SOUL.md mirror. A draft over the cap stays local and is never sent.
import { useEffect, useState } from "react";

import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";
import { cn } from "@/lib/cn";
import { firstSentence, spiritPatchFor, utf8Bytes } from "@/lib/soul";
import { useStore, type Bot } from "@/state/store";
import { useBotEditor } from "./bot-settings/BotEditorContext";
import { inputCls } from "./bot-settings/field";

type SoulRead = {
  soul: string;
  spirit: string;
  revision: string;
  bytes: number;
  limit: number;
  file: string;
  drift: boolean;
  fileText?: string;
};
type Tab = "soul" | "spirit";

const tabCls = "relative px-2.5 py-1.5 text-[13px] font-medium transition-colors";

export function SoulField({
  bot,
  onPatch,
}: {
  bot: Bot;
  onPatch: (patch: { spirit?: string; description?: string }) => void;
}) {
  const { dispatch, flushBotPatches } = useStore();
  const { request: api } = useBotEditor();
  const limit = BOT_PROFILE_LIMITS.spirit;
  const base = (bot.soul ?? "").trim();
  const hasSoul = base !== "";
  const [tab, setTab] = useState<Tab>("spirit");
  const [draft, setDraft] = useState(bot.spirit ?? "");
  const [info, setInfo] = useState<SoulRead | null>(null);
  const [resolving, setResolving] = useState(false);

  // A new bot, or a server-side change (drift resolved, another client),
  // replaces the draft. While the user types, the draft leads.
  useEffect(() => {
    setDraft(bot.spirit ?? "");
  }, [bot.id, bot.spirit]);

  // Mirror path, drift state, and file text don't depend on the spirit text
  // itself, so this must not key off bot.spirit: onPatch updates it
  // optimistically on every keystroke, which would refetch on every
  // keystroke. bot.soulDrift changes whenever the server's drift state
  // changes, and resolve() below already calls refresh() explicitly after
  // Apply/Discard, so nothing is lost by dropping bot.spirit here.
  const refresh = () => {
    return flushBotPatches(bot.id)
      .then(() => api(`/api/bots/${bot.id}/soul`))
      .then((read: SoulRead) => setInfo(read))
      .catch(() => setInfo(null));
  };
  useEffect(() => { void refresh(); }, [bot.id, bot.soulDrift, flushBotPatches]);

  const bytes = utf8Bytes(draft);
  const over = bytes > limit;
  const change = (value: string) => {
    setDraft(value);
    const patch = spiritPatchFor(value, limit);
    if (patch) onPatch(patch);
  };
  const resolve = async (action: "apply-file" | "discard-file") => {
    if (resolving || !info?.revision || typeof info.fileText !== "string") return;
    setResolving(true);
    try {
      await flushBotPatches(bot.id);
      await api(`/api/bots/${bot.id}/soul/${action}`, {
        method: "POST",
        body: JSON.stringify({ fileText: info.fileText, expectedRevision: info.revision }),
      });
    } catch (error: unknown) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      await refresh();
      setResolving(false);
    }
  };
  const canMigrate = bot.description.length > 400 && !draft.trim();

  return (
    <div className="block">
      <div role="tablist" aria-label="Instructions" className="mb-2 flex gap-4 border-b border-hairline">
        {hasSoul && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "soul"}
            onClick={() => setTab("soul")}
            className={cn(tabCls, tab === "soul" ? "border-b-2 border-accent text-ink" : "text-ink-secondary hover:text-ink")}
          >
            Soul
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={tab === "spirit"}
          onClick={() => setTab("spirit")}
          className={cn(tabCls, tab === "spirit" ? "border-b-2 border-accent text-ink" : "text-ink-secondary hover:text-ink")}
        >
          Spirit
        </button>
        {tab === "spirit" && canMigrate && (
          <button
            type="button"
            disabled={resolving}
            onClick={() => onPatch({ spirit: bot.description, description: firstSentence(bot.description) })}
            className="ml-auto rounded-md px-1.5 py-1 text-[11.5px] font-medium text-accent-text hover:bg-accent/10"
          >
            Move description here
          </button>
        )}
      </div>

      {tab === "soul" && hasSoul ? (
        <div>
          <p className="mb-1.5 text-[12px] text-ink-secondary">
            Relay's instructions for this bot. Read-only.
          </p>
          <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline bg-control p-3 font-mono text-[12px] leading-relaxed text-ink">
            {info?.soul ?? bot.soul}
          </pre>
        </div>
      ) : (
        <div>
          {info?.drift && (
            <div className="mb-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-[12px] text-ink">
              <div className="font-medium">SOUL.md on disk was edited outside the app.</div>
              <div className="mt-1 text-ink-secondary">
                The bot keeps using the saved version until you choose. File: <span className="break-all">{info.file}</span>
              </div>
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-control p-2 text-[11.5px]">{info.fileText}</pre>
              <div className="mt-2 flex gap-2">
                <button type="button" disabled={resolving} onClick={() => void resolve("apply-file")} className="rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50">
                  Use the file
                </button>
                <button type="button" disabled={resolving} onClick={() => void resolve("discard-file")} className="rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover disabled:opacity-50">
                  Keep the saved version
                </button>
              </div>
            </div>
          )}
          <label htmlFor={`bot-spirit-${bot.id}`} className="mb-1.5 block text-[13px] text-ink-secondary">
            Your additions, appended after Relay's instructions
          </label>
          <textarea
            id={`bot-spirit-${bot.id}`}
            className={cn(inputCls, "min-h-[220px] resize-y font-mono leading-relaxed", over && "ring-2 ring-red-500/60")}
            placeholder="Anything you want this bot to keep in mind. Keep it short; put step-by-step procedure into a skill."
            aria-invalid={over || undefined}
            disabled={resolving}
            value={draft}
            onChange={(e) => change(e.target.value)}
          />
          <div className="mt-1.5 flex items-start justify-end text-[11px] text-ink-secondary">
            <span className={cn("shrink-0 tabular-nums", over && "font-medium text-red-500")}>
              {bytes.toLocaleString()} / {limit.toLocaleString()} bytes{over ? " — not saved" : ""}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
