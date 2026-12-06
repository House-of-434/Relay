/**
 * Slack OpenUI cards: model-authored and display-only.
 *
 * These are the cards a model writes in its reply. They never carry buttons,
 * because an OpenUI program is untrusted model output and Slack would be
 * executing it. The one interactive card Relay posts is the server-authored
 * proposal card (shared/proposal-card.ts, server/slack-proposal-card.ts),
 * which is built from a typed proposal and resolved server-side. Do not add
 * actions to a model-authored card.
 */
import { createEngine } from "@openuidev/channels";
import { slackChannel, systemPrompt, type SlackBlock } from "@openuidev/channels/slack";

const STATIC_RULES = [
  "For this Slack surface, a card is optional: use one only when visual structure makes the answer easier to read. Otherwise answer in plain text with no openui block.",
  "When you use a card, wrap the program in exactly one fenced ```openui code block. Put at most one sentence of prose outside the block.",
  "This Slack surface is display-only: do not use Actions, Button, LinkButton, Form, inputs, $state, Query, or Mutation.",
  "Use at most 2 charts per card.",
].join("\n");

/** The package prompt assumes the model's entire reply is a program because
 * its transport consumes the whole stream. Relay replies are prose plus an
 * optional fenced block, so override that one sentence. */
const basePrompt = systemPrompt.replace(
  "Your ENTIRE response must be valid openui-lang code — no markdown, no explanations, just openui-lang.",
  "When a card helps, respond with valid openui-lang in a single fenced ```openui block. Otherwise answer in plain text with no openui block.",
);

export const slackOpenUIPrompt = `${basePrompt}\n\n${STATIC_RULES}`;

export function extractOpenUIBlocks(text: string): { prose: string; programs: string[] } {
  const fence = /```(?:openui-lang|openui|dil)\b[^\n]*\n([\s\S]*?)```/gi;
  const programs: string[] = [];
  const prose = text.replace(fence, (_match, program: string) => {
    const trimmed = program.trim();
    if (trimmed) programs.push(trimmed);
    return "";
  })
  .trim();
  if (programs.length === 0 && /^\s*root\s*=/m.test(text)) {
    return { prose: "", programs: [text.trim()] };
  }
  return { prose, programs };
}

const engine = createEngine(slackChannel, { quiet: true });
const failure = slackChannel.errorMessage();

export async function renderSlackCard(
  program: string,
): Promise<{ blocks: SlackBlock[]; fallbackText: string } | null> {
  try {
    const result = await engine.renderState(program);
    if (result.text === failure.text || result.output.length === 0) return null;
    return { blocks: result.output, fallbackText: result.text };
  } catch {
    return null;
  }
}

