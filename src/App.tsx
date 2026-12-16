import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader2, Menu } from "lucide-react";
import { CLOUD_LINK_SETTINGS, StoreProvider, useStore } from "@/state/store";
import { useWelcomeViewer, WelcomeGate } from "@/components/onboarding/WelcomeGate";
import { cloudSignInDue, spotlightsQuiet, type WelcomeViewer } from "@/lib/onboarding";
import { FirstConversationTour } from "@/components/onboarding/FirstConversationTour";
import { GuidedTour } from "@/components/onboarding/GuidedTour";
import { ThreadRefsProvider } from "@/components/ThreadRefs";
import { Sidebar } from "@/components/Sidebar";
import { ChatView } from "@/components/ChatView";
import { GroupView } from "@/components/GroupView";
import { BotSettingsDialog } from "@/components/BotSettingsDialog";
import { RemoteAgentSettingsPanel } from "@/components/RemoteAgentSettingsPanel";
import { NewBotDialog } from "@/components/NewBotDialog";
import { PluginsPanel, type ConnectionAccount, type ConnectionService, type GithubConnection, type NotionConnection, type SlackConnection } from "@/components/PluginsPanel";
import { DocPane } from "@/components/DocPane";
import { FilesPanel } from "@/components/FilesPanel";
import { InspectorPanel } from "@/components/InspectorPanel";
import { SettingsModal } from "@/components/SettingsModal";
import { WorkspaceBackupRecovery } from "@/components/WorkspaceBackupSettings";
import { UpdateBanner } from "@/components/UpdateBanner";
import { DesktopCapabilitiesProvider, useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { WindowCaptionButtons } from "@/components/WindowCaptionButtons";
import { RoutinesPage } from "@/components/RoutinesPage";
import { NoEngines } from "@/components/NoEngines";
import { CloudEngineSignIn } from "@/components/CloudEngineSignIn";
import { engineReady } from "@/components/EngineLibrary";
import { CommandPalette } from "@/components/CommandPalette";
import { setLocale } from "@/lib/i18n";
import { effectiveLanguage, useLanguageChoice } from "@/lib/language-preference";
import type { SessionState } from "@/lib/session";
import { SessionIdentityProvider } from "@/components/SidebarProfileMenu";
import {
  GOOGLE_CALENDAR_CONNECTIONS_CHANGED_EVENT,
  type GoogleCalendarAccountSnapshot,
} from "../packages/relay-shared/google-calendar";

interface GoogleConnectionInventory {
  accounts: ConnectionAccount[];
  services: Partial<Record<ConnectionService["id"], boolean>>;
}

/** GitHub's and Notion's connections as the BFF reports them. */
interface GithubConnectorInventory {
  github: GithubConnection;
}

interface NotionConnectorInventory {
  notion: NotionConnection;
}

interface SlackConnectorInventory {
  slack: SlackConnection;
}

function GoogleConnectionsDialog() {
  const { state } = useStore();
  const [inventory, setInventory] = useState<GoogleConnectionInventory>({ accounts: [], services: {} });
  const [github, setGithub] = useState<GithubConnection | null>(null);
  const [notion, setNotion] = useState<NotionConnection | null>(null);
  const [slack, setSlack] = useState<SlackConnection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshConnectors = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/connectors", { credentials: "same-origin", signal });
      if (!response.ok) {
        setGithub(null);
        setNotion(null);
        setSlack(null);
        return;
      }
      const body = await response.json() as Partial<GithubConnectorInventory & NotionConnectorInventory & SlackConnectorInventory>;
      setGithub(body.github ?? null);
      setNotion(body.notion ?? null);
      setSlack(body.slack ?? null);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setGithub(null);
      setNotion(null);
      setSlack(null);
    }
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/google/connections", { credentials: "same-origin", signal });
      if (!response.ok) throw new Error(response.status === 401 ? "Sign in again to manage Google connections." : "Could not load Google connections.");
      const result = await response.json() as GoogleConnectionInventory;
      if (!Array.isArray(result.accounts) || !result.services || typeof result.services !== "object") {
        throw new Error("The Google connections response is invalid.");
      }
      setInventory(result);
      const calendarAccounts: GoogleCalendarAccountSnapshot[] = result.accounts
        .filter((account) => account.service === "google-calendar")
        .map(({ id, email }) => ({ id, email }));
      window.dispatchEvent(new CustomEvent(GOOGLE_CALENDAR_CONNECTIONS_CHANGED_EVENT, { detail: calendarAccounts }));
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(cause instanceof Error ? cause.message : "Could not load Google connections.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!state.pluginsOpen) return;
    const controller = new AbortController();
    void refresh(controller.signal);
    void refreshConnectors(controller.signal);
    return () => controller.abort();
  }, [refresh, refreshConnectors, state.pluginsOpen]);

  const connect = async (service: ConnectionService["id"]) => {
    const response = await fetch(`/api/google/connections/${encodeURIComponent(service)}/connect`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!response.ok) throw new Error(response.status === 503 ? "This Google service is not configured yet." : "Could not start Google authorization.");
    const result = await response.json() as { authorizationUrl?: unknown };
    if (typeof result.authorizationUrl !== "string") throw new Error("Google authorization did not return a sign-in URL.");
    const authorizationUrl = new URL(result.authorizationUrl);
    if (authorizationUrl.origin !== "https://accounts.google.com") throw new Error("Google authorization returned an unexpected destination.");
    window.location.assign(authorizationUrl.toString());
  };

  // One row per service, so Disconnect means the service: every grant held on
  // it is revoked. A grant that is already gone is the outcome we wanted, and
  // the list is read back either way so a partial failure cannot leave a
  // surviving account hidden behind a service the user believes is gone.
  const disconnect = async (accounts: readonly ConnectionAccount[]) => {
    const revoked = await Promise.all(accounts.map(async (account) => {
      try {
        const response = await fetch(`/api/google/connections/${encodeURIComponent(account.service)}/${encodeURIComponent(account.id)}`, {
          method: "DELETE",
          credentials: "same-origin",
        });
        return response.ok || response.status === 404;
      } catch {
        return false;
      }
    }));
    await refresh();
    if (revoked.includes(false)) throw new Error("Could not disconnect every Google account for this service.");
  };

  // Mirrors the Google connect: the BFF answers with a GitHub authorization URL and
  // the browser leaves Relay for it, so success never returns here.
  const connectGithub = async () => {
    const response = await fetch("/api/github/connection/connect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (response.status === 503) throw new Error("GitHub is not configured yet.");
    if (!response.ok) throw new Error("Could not start GitHub authorization.");
    const result = await response.json() as { authorizationUrl?: unknown };
    if (typeof result.authorizationUrl !== "string") throw new Error("GitHub authorization did not return an authorization URL.");
    const authorizationUrl = new URL(result.authorizationUrl);
    if (authorizationUrl.origin !== "https://github.com") throw new Error("GitHub authorization returned an unexpected destination.");
    window.location.assign(authorizationUrl.toString());
  };

  // One per-user token is the whole GitHub connection. Disconnect revokes it
  // and reads the state back so a partial failure cannot leave the row showing
  // a grant the teammate believes is gone.
  const disconnectGithub = async () => {
    const response = await fetch("/api/github/connection", {
      method: "DELETE",
      credentials: "same-origin",
    });
    await refreshConnectors();
    if (!response.ok && response.status !== 404) throw new Error("Could not disconnect GitHub.");
  };

  // Mirrors the GitHub connect: the BFF answers with a Notion authorization URL
  // and the browser leaves Relay for it, so success never returns here.
  const connectNotion = async () => {
    const response = await fetch("/api/notion/connection/connect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (response.status === 503) throw new Error("Notion is not configured yet.");
    if (!response.ok) throw new Error("Could not start Notion authorization.");
    const result = await response.json() as { authorizationUrl?: unknown };
    if (typeof result.authorizationUrl !== "string") throw new Error("Notion authorization did not return a sign-in URL.");
    const authorizationUrl = new URL(result.authorizationUrl);
    if (authorizationUrl.origin !== "https://api.notion.com") throw new Error("Notion authorization returned an unexpected destination.");
    window.location.assign(authorizationUrl.toString());
  };

  // Disconnect revokes every workspace Relay holds for the teammate, then
  // reads the state back so a partial failure cannot leave a surviving
  // workspace hidden behind a row the user believes is gone.
  const disconnectNotion = async () => {
    const connections = notion?.connections ?? [];
    const revoked = await Promise.all(connections.map(async (connection) => {
      try {
        const response = await fetch(`/api/notion/connection/${encodeURIComponent(connection.id)}`, {
          method: "DELETE",
          credentials: "same-origin",
        });
        return response.ok || response.status === 404;
      } catch {
        return false;
      }
    }));
    await refreshConnectors();
    if (revoked.includes(false)) throw new Error("Could not disconnect every Notion workspace.");
  };

  // Mirrors Notion's connect: the BFF answers with a Slack authorization URL
  // and the browser leaves Relay for it, so success never returns here.
  const connectSlack = async () => {
    const response = await fetch("/api/slack/connection/connect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (response.status === 503) throw new Error("Slack is not configured yet.");
    if (!response.ok) throw new Error("Could not start Slack authorization.");
    const result = await response.json() as { authorizationUrl?: unknown };
    if (typeof result.authorizationUrl !== "string") throw new Error("Slack authorization did not return a sign-in URL.");
    const authorizationUrl = new URL(result.authorizationUrl);
    if (authorizationUrl.origin !== "https://slack.com") throw new Error("Slack authorization returned an unexpected destination.");
    window.location.assign(authorizationUrl.toString());
  };

  // Disconnect revokes every workspace Relay holds for the teammate, then
  // reads the state back so a partial failure cannot leave a surviving
  // workspace hidden behind a row the user believes is gone.
  const disconnectSlack = async () => {
    const connections = slack?.connections ?? [];
    const revoked = await Promise.all(connections.map(async (connection) => {
      try {
        const response = await fetch(`/api/slack/connection/${encodeURIComponent(connection.id)}`, {
          method: "DELETE",
          credentials: "same-origin",
        });
        return response.ok || response.status === 404;
      } catch {
        return false;
      }
    }));
    await refreshConnectors();
    if (revoked.includes(false)) throw new Error("Could not disconnect every Slack workspace.");
  };

  return state.pluginsOpen ? (
    <PluginsPanel
      accounts={inventory.accounts}
      configured={inventory.services}
      loading={loading}
      error={error}
      onConnect={connect}
      onDisconnect={disconnect}
      github={github ?? undefined}
      onConnectGithub={connectGithub}
      onDisconnectGithub={disconnectGithub}
      notion={notion ?? undefined}
      onConnectNotion={connectNotion}
      onDisconnectNotion={disconnectNotion}
      slack={slack ?? undefined}
      onConnectSlack={connectSlack}
      onDisconnectSlack={disconnectSlack}
    />
  ) : null;
}

function Shell({ viewer }: { viewer: WelcomeViewer | null }) {
  const { state, dispatch } = useStore();
  const { capabilities } = useDesktopCapabilities();
  const unreadCount =
    state.bots.filter((bot) => !bot.hidden && bot.unread).length +
    state.groups.filter((group) => group.unread).length;
  const remoteClient = window.ogb?.remoteClient?.active === true;
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("connections") === "connected") {
      dispatch({ type: "togglePlugins", open: true });
    }
  }, [dispatch]);
  useEffect(() => {
    if (!window.ogb?.environments) return;
    const open = (computerId?: string | null) => {
      if (computerId) {
        const target = new URL(window.location.href);
        target.searchParams.set("share-computer", computerId);
        window.history.replaceState(null, "", `${target.pathname}${target.search}${target.hash}`);
      }
      dispatch({ type: "toggleAppSettings", open: true, section: "desktopWorkspaces" });
    };
    const url = new URL(window.location.href);
    const requestedSettings = url.searchParams.get("desktop-settings");
    if (requestedSettings === "workspaces" || (requestedSettings === "organization" && window.ogb.organization && !remoteClient) ||
      ((requestedSettings === "cloud" || requestedSettings === "cloud-settings") && window.ogb.cloudAccount && !remoteClient)) {
      url.searchParams.delete("desktop-settings");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      if (requestedSettings === "organization") dispatch({ type: "toggleAppSettings", open: true, section: "organization" });
      else if (requestedSettings === "cloud") dispatch(CLOUD_LINK_SETTINGS);
      // The lending menu-bar item: Settings → OMB Cloud, with no automatic action.
      else if (requestedSettings === "cloud-settings") dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" });
      else open();
    }
    return window.ogb.environments.onOpenSettings?.(open);
  }, [dispatch]);
  // Mobile-only drawer state. Above md, none of these properties are emitted
  // at all — Sidebar scopes every mobile class with max-md: rather than
  // cancelling them with md:, which would still emit a translate value and
  // turn the aside into a containing block for its fixed descendants (see
  // Sidebar.tsx's className comment).
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filesQuery, setFilesQuery] = useState("");
  // Desktop sidebar visibility (md+). Mobile uses the drawer instead; the
  // chat headers carry the desktop toggle button.
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const toggleDesktopSidebar = useCallback(() => setDesktopSidebarOpen((value) => !value), []);
  // Apply this device's language, else the server's default, the moment
  // either changes; "" follows the system. The epoch bump re-renders
  // extracted strings — t() reads a module variable, so React needs this nudge.
  const language = effectiveLanguage(useLanguageChoice(), state.config?.language);
  const [, setLocaleEpoch] = useState(0);
  useEffect(() => {
    setLocale(language || globalThis.navigator?.language);
    setLocaleEpoch((epoch) => epoch + 1);
  }, [language]);
  // the Browser tab, expanded into the main column (the small preview in
  // the panel hands off to this and back)
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const mainRegionRef = useRef<HTMLDivElement>(null);
  // Overlays portaled to <body> (the chat file viewer) start where the main
  // column starts, so expose the sidebar's edge as a root variable.
  useLayoutEffect(() => {
    const region = mainRegionRef.current;
    if (!region) return;
    const root = document.documentElement;
    const sync = () => root.style.setProperty("--relay-main-left", `${region.getBoundingClientRect().left}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(region);
    window.addEventListener("resize", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync);
      root.style.removeProperty("--relay-main-left");
    };
  }, [desktopSidebarOpen]);
  const group = state.groups.find((g) => g.id === state.selectedId);
  const bot = group ? undefined : (state.bots.find((b) => b.id === state.selectedId) ?? state.bots[0]);
  const calendarFocus = state.activeView === "routines";

  // Nothing on this machine can run a bot. A missing cloud login does not
  // count — that CLI can still host a local model. Wait for the first
  // /api/instances response before deciding: an empty list means "not asked
  // yet", and flashing the setup screen at every launch would be worse.
  const noEngines =
    !state.config?.sharedWorkspace &&
    state.connected &&
    state.instances.length > 0 &&
    !state.instances.some((i) => i.snapshot.state === "available");
  // An OMB Cloud home with none of the person's own engines signed in yet:
  // its first run, and every bot until then, is the engine sign-in.
  const cloudSignIn = cloudSignInDue(viewer, state, engineReady);

  useEffect(() => {
    window.ogb?.setUnreadCount?.(unreadCount);
  }, [unreadCount]);

  // Picking a conversation closes the drawer: on a phone the chat is what you
  // asked for, and leaving the list up would hide it. Watching activeView too
  // catches re-selecting the bot that is already current from another view —
  // the reducer switches the view without changing selectedId. pluginsOpen
  // and settingsOpen cover the same idea from a different trigger: close the
  // drawer whenever an action opens something over the chat.
  useEffect(() => {
    setDrawerOpen(false);
  }, [state.selectedId, bot?.threadId, group?.threadId, state.activeView, state.pluginsOpen, state.settingsOpen]);
  useEffect(() => {
    if (!state.filesOpen) setFilesQuery("");
  }, [state.filesOpen]);

  const closeCalendar = useCallback(() => {
    dispatch({ type: "select", id: state.selectedId });
  }, [dispatch, state.selectedId]);
  const openCalendarRoom = useCallback((id: string) => {
    dispatch({ type: "select", id });
  }, [dispatch]);

  // The macOS app menu's Preferences… item lives in the desktop shell, so the
  // shell signals the request over the bridge (Cmd+, accelerates the item).
  // Local-shell only: remote server pages never receive the channel, and ogb
  // is absent in the browser.
  // "cloud" is relay://cloud (the Cloud page's "Open in the app"):
  // OMB Cloud, marked as opened by the link so that view signs in or connects.
  useEffect(() => {
    return window.ogb?.onOpenAppSettings?.(section => dispatch(section === "cloud" && window.ogb?.cloudAccount && !remoteClient
      ? CLOUD_LINK_SETTINGS
      : section === "cloud-settings" && window.ogb?.cloudAccount && !remoteClient
        ? { type: "toggleAppSettings", open: true, section: "cloudAccount" }
        : { type: "toggleAppSettings", open: true, ...(section === "organization" && window.ogb?.organization && !remoteClient ? { section } : {}) }));
  }, [dispatch]);

  return (
    <div className="flex h-full flex-col">
      {/* fixed-position popup, bottom-left — outside the layout flow */}
      <UpdateBanner />
      <div className="relative flex min-h-0 flex-1">
      {!calendarFocus && <button
        type="button"
        ref={menuButtonRef}
        aria-label="Open bot list"
        aria-expanded={drawerOpen}
        onClick={() => setDrawerOpen(true)}
        className="absolute left-3 top-3 z-30 rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink md:hidden"
      >
        <Menu size={18} />
      </button>}
      {drawerOpen && !calendarFocus && (
        <div
          aria-hidden
          onMouseDown={(e) => e.target === e.currentTarget && setDrawerOpen(false)}
          className="absolute inset-0 z-30 bg-black/50 md:hidden"
        />
      )}
      {!calendarFocus && <Sidebar
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          menuButtonRef.current?.focus();
        }}
        desktopOpen={desktopSidebarOpen}
        onToggleDesktop={toggleDesktopSidebar}
      />}
      <div ref={mainRegionRef} className="relative flex min-h-0 flex-1">
      {state.activeView === "routines" ? (
        <RoutinesPage onBack={closeCalendar} onOpenRoom={openCalendarRoom} />
      ) : cloudSignIn ? (
        <CloudEngineSignIn />
      ) : noEngines ? (
        <NoEngines />
      ) : group ? (
        <GroupView key={group.id} group={group} />
      ) : bot ? (
        <ChatView bot={bot} filesQuery={filesQuery} onFilesQueryChange={setFilesQuery} />
      ) : (
        <main className="flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-app text-ink-secondary">
          <Loader2 size={20} className="animate-spin" />
          <div className="text-[14px]">
            {state.connected ? "No bots yet" : "Connecting to the bot server…"}
          </div>
          {!state.connected && (
            <div className="text-[12px]">
              Start it with <code className="rounded bg-raised px-1.5 py-0.5">pnpm dev:server</code>
            </div>
          )}
        </main>
      )}
      {/* The panels below are siblings, so their keys must differ even
          though each is remounted per bot. Two siblings keyed `bot.id`
          collide in React's keyed reconciliation whenever both are open
          (Computer panel, then the usage chip): every re-render mounts a
          fresh settings panel and never removes the previous one, so the
          panels pile up and Close stops working. */}
      {state.settingsOpen && bot && (
        remoteClient
          ? <RemoteAgentSettingsPanel bot={bot} />
          : <BotSettingsDialog key={`settings:${bot.id}`} bot={bot} />
      )}
      {!remoteClient && state.inspectorOpen && bot && <InspectorPanel key={bot.threadId} bot={bot} />}
      {!remoteClient && state.filesOpen && bot && <FilesPanel key={`files:${bot.threadId}`} bot={bot} query={filesQuery} />}
      {!remoteClient && state.docPane && (
        <DocPane
          key={`doc:${state.docPane.threadId}:${state.docPane.messageId}:${state.docPane.path}`}
          docRef={state.docPane}
        />
      )}
      </div>
      {state.appSettingsOpen && <SettingsModal />}
      <GoogleConnectionsDialog />
      {state.newBotOpen && <NewBotDialog />}
      {/* mounted after the modals: same z-50 tier, so DOM order keeps the
          palette on top when one of them is open underneath */}
      <CommandPalette />
      </div>
      {/* Renderer-drawn caption buttons for the overlay-less frameless
          Windows window. Deliberately the LAST child of the shell: Blink
          resolves -webkit-app-region in DOM-walk order, so these no-drag
          buttons must come after every drag-region header to actually
          subtract from it — earlier placement let the header's drag region
          swallow the buttons (dead clicks, no hover). z-40 keeps true
          modals (z-50, later in DOM) painting above the buttons. */}
      <WindowCaptionButtons
        visible={capabilities.windowChrome === "win-caption" && Boolean(window.ogb?.windowControls)}
      />
    </div>
  );
}

function Application({ session }: { session?: SessionState | null }) {
  const viewer = useWelcomeViewer();
  return (
    <SessionIdentityProvider session={session}>
      <DesktopCapabilitiesProvider>
        <StoreProvider>
          <ThreadRefsProvider>
            <Shell viewer={viewer} />
          </ThreadRefsProvider>
          <WelcomeGate viewer={viewer} />
          <GuidedTour />
          <FirstConversationTour quiet={spotlightsQuiet(viewer)} />
        </StoreProvider>
      </DesktopCapabilitiesProvider>
    </SessionIdentityProvider>
  );
}

export default function App({ session }: { session?: SessionState | null }) {
  return <WorkspaceBackupRecovery><Application session={session} /></WorkspaceBackupRecovery>;
}
