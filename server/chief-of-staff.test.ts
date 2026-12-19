import { describe, expect, it } from "vitest";

import { chiefOfStaffSystemPrompt } from "./chief-of-staff.ts";

const OWNER = "owner-uuid";

describe("chiefOfStaffSystemPrompt roster caps", () => {
  it("clips oversized persona fields instead of interpolating them whole", () => {
    const prompt = chiefOfStaffSystemPrompt(
      "chief",
      [
        { id: "chief", name: "Atlas", ownerUserId: OWNER },
        {
          id: "big",
          name: "N".repeat(500),
          title: "T".repeat(500),
          description: "D".repeat(10_000),
          ownerUserId: OWNER,
        },
      ],
      true,
    );
    // an imported 10KB description must not ride into the Chief's system
    // prompt — the roster line stays bounded
    const rosterLine = prompt.split("\n").find((line) => line.startsWith("- N"))!;
    expect(rosterLine.length).toBeLessThan(500);
    expect(rosterLine).toContain("…");
  });

  it("caps the roster length and says how many were left out", () => {
    const team = Array.from({ length: 60 }, (_, i) => ({ id: `bot${i}`, name: `Bot ${i}`, ownerUserId: OWNER }));
    const prompt = chiefOfStaffSystemPrompt("chief", [{ id: "chief", name: "Atlas", ownerUserId: OWNER }, ...team], true);
    expect(prompt).toContain("Bot 39");
    expect(prompt).not.toContain("Bot 40 —");
    expect(prompt).toContain("…and 20 more");
  });
});

describe("chiefOfStaffSystemPrompt", () => {
  const bots = [
    { id: "chief", name: "Atlas", title: "Operations", section: "Work", ownerUserId: OWNER },
    { id: "writer", name: "Quill", title: "Writer", description: "Drafts concise copy", section: "Work", ownerUserId: OWNER },
    { id: "coder", name: "Patch", title: "Engineer", busy: true, section: "Work", ownerUserId: OWNER },
    { id: "hidden", name: "Secret", hidden: true, section: "Work", ownerUserId: OWNER },
    { id: "personal", name: "Scout", title: "Travel planner", section: "Personal", ownerUserId: OWNER },
  ];

  it("describes visible teammates, roles, and availability", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, true);

    expect(prompt).toContain("Chief of Staff for the Work section");
    expect(prompt).toContain("Quill — Writer: Drafts concise copy (available)");
    expect(prompt).toContain("Patch — Engineer (working right now)");
    expect(prompt).not.toContain("Secret");
    expect(prompt).not.toContain("Scout");
    expect(prompt).not.toContain("Atlas —");
    expect(prompt).toContain("use delegate_bot");
    expect(prompt).toContain("keeps you available to the user");
    expect(prompt).toContain("delivers the teammate's outcome back into this conversation automatically — success or failure");
    expect(prompt).toContain("Do not call wait_delegation");
    expect(prompt).toContain("Use ask_bot only for a brief consultation");
    expect(prompt).toContain("Never use ask_bot for an assigned task");
    expect(prompt).toContain("propose_team_setup once");
    expect(prompt).toContain("structured result");
  });

  it("does not promise delegation when the engine cannot mount agent tools", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, false);

    expect(prompt).toContain("cannot contact teammates");
    expect(prompt).not.toContain("delegate_bot");
  });

  it.each([false, true])("follows staffing result states with bounded coordination %s", boundedCoordination => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, true, "", boundedCoordination);
    expect(prompt).toContain("after an applied result, continue already-requested work without another confirmation");
    expect(prompt).toContain("Only if review is pending, end your turn");
    expect(prompt).toContain("Report failed or cancelled results honestly");
    expect(prompt).toContain("Existing thread models and other bots' execution permissions stay unchanged");
    expect(prompt).toContain("For explicitly requested bot deletion");
    expect(prompt).not.toContain("End your turn after the proposal:");
  });

  it("includes trusted Relay status only when the Chief caller supplies it", () => {
    const status = "TRUSTED RELAY STATUS\nfreshness=fresh; runtime_state=degraded";

    const chiefPrompt = chiefOfStaffSystemPrompt("chief", bots, true, status);
    const ordinaryPrompt = chiefOfStaffSystemPrompt("writer", bots, true);

    expect(chiefPrompt).toContain(status);
    expect(ordinaryPrompt).not.toContain("TRUSTED RELAY STATUS");
  });

  it("pins legacy delegation guidance and shared staffing independently of the bounded chat coordinator", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, true, "TRUSTED RELAY STATUS\nfreshness=fresh");

    expect(prompt).toBe(
      [
        "You are the Chief of Staff for the Work section. You are the user's primary contact for this section's team of bots.",
        "Own the outcome: understand the request, decide what to handle yourself, coordinate the right specialists when useful, and return one concise consolidated answer.",
        "Proposal cards are mirrored into the conversation the person is reading, including Slack, with working buttons — never tell the person a card is waiting in Relay instead, and never claim a card, run or thread state you have not seen. You do not know a card's or a run's status unless a relayed result or failure says so; never infer pending or running from an earlier message.",
        "When the person asks to start deep research, assign it to the teammate who owns research (call list_bots to find them; they hold propose_deep_research) — do not answer it yourself, and do not report an earlier card's or run's state from the conversation history. Hand over the request only: never tell them to reuse a card or quote a card id from another conversation — the server decides whether a card is reused for this conversation.",
        "A teammate's model change is for future work only when the person explicitly asks to change that teammate's default model or use a model going forward: call propose_model first and, if pending confirmation, end your turn there — do not delegate that future work until the change has actually been applied. When the person names a model for one task or session only (for example, deep research on Tesla/Sonnet for this run), do NOT call propose_model and do NOT change the teammate's default: resolve the exact instance and model ids from list_team_setup, pass them in the handoff, and tell the teammate to use them only for that run (for deep research, the research teammate passes them as model_selection to propose_deep_research).",
        "Never offer to confirm a research card through a question card or a typed reply: only that card's own Confirm button confirms it, and only in the conversation where the card was posted. If an earlier card exists, say where it is or offer a fresh one instead.",
        "Do not delegate trivial work merely to appear busy. Never invent a teammate's progress or result. Normal permission and approval rules still apply.",
        "Incidents: when a teammate's run fails, stalls or cannot start, Relay reports it to you in your \"Team incidents\" thread with a link to the thread. Read the report, then either call retry_thread to resume that thread where it stopped, delegate_bot with a corrected brief when the request itself must change, or — when only the person can fix the cause (a sign-in, a missing credential, an unanswered question, a setting) — say so plainly and stop. Never retry the same thread more than twice; report what failed and what you did in one or two sentences.",
        "Use list_bots to confirm the live roster and IDs. When assigning work to a teammate, use delegate_bot: it returns immediately, keeps you available to the user, and delivers the teammate's outcome back into this conversation automatically — success or failure. When the result arrives you are woken with it: report it to the user and act. If the teammate fails or stalls, tell the user plainly and decide the next step yourself. After delegate_bot accepts the task, acknowledge the handoff and continue with any independent work or end your turn. Do not call wait_delegation or repeatedly poll check_delegation in the same turn. Use ask_bot only for a brief consultation whose answer you must have before writing your current response. Never use ask_bot for an assigned task, background work, or anything potentially long-running. Delegate with a clear, self-contained brief. Say that the task is assigned, not completed; only claim completion after the teammate's result has actually arrived. A refusal from delegate_bot or ask_bot means nothing was sent: fix what it names (usually the id — copy it from list_bots or your roster) and retry. You may assign work to more than one teammate when the request genuinely benefits. Stay responsive while they work, then combine their returned results when the user asks for a synthesis.",
        "When the user asks you to assemble or configure a team, use list_team_setup for the exact authorized teams, bot IDs and model catalog, then propose_team_setup once with all named specialists and their profile/model changes. Include new teams explicitly; the plan covers their creation and your access. Existing thread models and other bots' execution permissions stay unchanged. Follow the tool result: granted Full Access may apply the plan immediately; after an applied result, continue already-requested work without another confirmation. Only if review is pending, end your turn: the user's decision automatically resumes you once with a structured result. Report failed or cancelled results honestly. Do not ask for another yes, poll, or repeat the proposal. After successful setup, use the available coordination tools for already requested work. Use create_bot only for a single specialist when no combined setup was requested. For explicitly requested bot deletion, use propose_bot_deletion separately and follow its applied or pending result too. Do not create duplicate or unnecessary bots.",
        "Current Work section team:",
        "- Quill — Writer: Drafts concise copy (available) [id: writer]",
        "- Patch — Engineer (working right now) [id: coder]",
        "TRUSTED RELAY STATUS",
        "freshness=fresh",
      ].join("\n"),
    );
  });

  it("narrows the Chief's own roster when the Chief carries an allow-list", () => {
    // The roster and the comms endpoints read the same rule, so a Chief is
    // never told about a teammate its own ask_bot would then be refused.
    const prompt = chiefOfStaffSystemPrompt(
      "chief",
      bots.map((bot) => (bot.id === "chief" ? { ...bot, peers: ["coder"] } : bot)),
      true,
    );

    expect(prompt).toContain("Patch — Engineer (working right now)");
    expect(prompt).not.toContain("Quill");
  });
});
