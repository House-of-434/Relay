// Decides what first run looks like for whoever opened the app. The desktop
// app's own window is the owner of its own server and gets the welcome flow
// exactly as before, without waiting on anything new. Any other page (a
// browser, or a hosted workspace the desktop app opened with its reduced
// bridge) asks its server who it is first. A hosted workspace's admin gets
// the hosted beats and a hosted member a quiet note. A Cloud home opens on
// its engine sign-in (CloudEngineSignIn) rather than this flow. A session
// that cannot save the workspace config is not shown a tour it could not
// finish, except in Relay's shared workspace, whose members all sign in with
// client scope and keep their first-run state in the browser instead.
import { useEffect, useState } from "react";
import { emailGateDone } from "@/lib/first-run";
import { hostedMember, LOCAL_VIEWER, welcomeDue, welcomeViewer, type BeatId, type WelcomeViewer } from "@/lib/onboarding";
import { api, useStore } from "@/state/store";
import { SharedWorkspaceHint } from "./SharedWorkspaceHint";
import { WelcomeFlow } from "./WelcomeFlow";

/** Null while the answer is on its way. A failed answer keeps the old behaviour. */
export function useWelcomeViewer(): WelcomeViewer | null {
  const [viewer, setViewer] = useState<WelcomeViewer | null>(null);
  useEffect(() => {
    let active = true;
    void api("/api/auth/session", { timeoutMs: 10_000 })
      .then((session) => {
        if (active) setViewer(welcomeViewer(session));
      })
      .catch(() => {
        if (active) setViewer(LOCAL_VIEWER);
      });
    return () => {
      active = false;
    };
  }, []);
  return viewer;
}

/** Opens the welcome flow on a fresh workspace (the server's onboarding
 * record says so) or on request from Settings. The decision waits for the
 * config to arrive, so a returning user never sees the tour flash. */
export function WelcomeGate({ viewer }: { viewer: WelcomeViewer | null }) {
  const { state, dispatch } = useStore();
  const [dismissed, setDismissed] = useState(false);
  // Set when the engines beat's organisation row opened Settings, so closing
  // Settings brings the person back to that beat rather than the greeting.
  const [resumeAt, setResumeAt] = useState<BeatId | undefined>(undefined);
  const sharedWorkspace = state.config?.sharedWorkspace === true;
  if (!viewer) return null;
  // OMB hosted membership is a team's by definition, and its members cannot
  // write the config that would close the tour. Relay's shared workspace is
  // not that: its members are colleagues who sign in with Google and get the
  // flow below, closed per browser by the legacyDone gate.
  if (hostedMember(viewer)) {
    return (
      <SharedWorkspaceHint
        replay={state.welcomeOpen}
        onClose={() => {
          if (state.welcomeOpen) dispatch({ type: "toggleWelcome", open: false });
        }}
      />
    );
  }
  const due =
    !dismissed &&
    welcomeDue(state.config, {
      legacyDone: emailGateDone(),
      hosted: viewer.hosted,
      canSave: viewer.canSave,
      cloudHome: viewer.cloudHome,
      sharedWorkspace,
    });
  if (!state.welcomeOpen && !due) return null;
  const bot = state.bots.find((b) => !b.hidden) ?? null;
  const replay = state.welcomeOpen && !due;
  return (
    <WelcomeFlow
      bot={bot}
      hosted={viewer.hosted}
      sharedWorkspace={sharedWorkspace}
      initialBeat={resumeAt}
      onDone={() => {
        setDismissed(true);
        setResumeAt(undefined);
        dispatch({ type: "toggleWelcome", open: false });
        // the first real finish hands over to the guided tour; a replay does not
        if (!replay) dispatch({ type: "toggleTour", open: true });
      }}
    />
  );
}
