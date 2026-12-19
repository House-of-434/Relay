// The profile row at the very bottom of the sidebar, and the menu it opens.
//
// Everything app-level used to sit in that row as unlabelled icons crowding
// the name: a phone, an update arrow, a gear. Three icons is a guessing game
// and there was nowhere to put a fourth. They are now a menu that the row
// opens on click — the shape every desktop app uses for "this is about the
// app, not about what you are looking at".
//
// The update entry is the one item that reports progress in place, so it
// keeps the menu open and re-labels itself as it works.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Info, LogOut, Settings as SettingsIcon } from "lucide-react";

import { InitialsAvatar } from "./Avatar";
import { AboutDialog } from "./AboutDialog";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { useStore } from "@/state/store";
import { signOut, type SessionState } from "@/lib/session";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

/** "Milind Soni" → "MS", "milind" → "M", "you@x.dev" → "Y", unset → "?" */
export function profileInitials(profile?: { name?: string; email?: string }): string {
  const name = profile?.name?.trim();
  if (name) {
    const words = name.split(/\s+/);
    return words
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("");
  }
  const email = profile?.email?.trim();
  return email ? email[0]!.toUpperCase() : "?";
}

/** The typed-name, email and "You" rungs only. The row's own name is
 *  `sidebarIdentity`, which falls back through here and adds the login name. */
export function profileLabel(profile?: { name?: string; email?: string }): string {
  return profile?.name?.trim() || profile?.email?.trim() || t("sidebar.profile.you");
}

/** Login-derived display claims, as the session response carries them. */
export interface SessionIdentity {
  displayName?: string;
  avatarUrl?: string;
}

/** The login's display claims, or null when the session carries none — the
 * owner on their own machine, or a server that never answered. */
export function sessionIdentity(state: SessionState | null | undefined): SessionIdentity | null {
  if (state?.kind !== "session") return null;
  const displayName = state.displayName?.trim();
  const avatarUrl = state.avatarUrl;
  if (!displayName && !avatarUrl) return null;
  return { ...(displayName ? { displayName } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

const SessionIdentityContext = createContext<SessionIdentity | null>(null);

/** Whoever signed in, as main.tsx already read it before the app rendered.
 * The row is handed what the boot already knows, so the login's name and
 * photo cost no second request and no store of their own. */
export function SessionIdentityProvider({ session, children }: { session: SessionState | null | undefined; children: ReactNode }) {
  return <SessionIdentityContext.Provider value={sessionIdentity(session)}>{children}</SessionIdentityContext.Provider>;
}

function useSessionIdentity(): SessionIdentity | null {
  return useContext(SessionIdentityContext);
}

/** Who the sidebar is showing. `name` is what a row says; `person` is the
 * name a control can attribute itself to, and is null once only the generic
 * "You" label is left — the owner on their own machine. */
export interface SidebarIdentity {
  name: string;
  person: string | null;
  avatarUrl?: string;
}

/** The display identity. An explicitly typed Relay name always wins; the
 * Google name is the fallback for accounts that never set one — never an
 * override of an intentional custom name. The photo has no typed equivalent,
 * so the login photo is the default whenever one exists. Every surface takes
 * its name and photo from here, so none of them can answer differently. */
export function sidebarIdentity(
  profile?: { name?: string; email?: string },
  session?: SessionIdentity | null,
): SidebarIdentity {
  const typed = profile?.name?.trim();
  const login = session?.displayName?.trim();
  // The email is a person too: it is the last rung that still names someone
  // rather than the product speaking about itself.
  const person = typed || login || profile?.email?.trim() || null;
  return {
    // profileLabel covers the typed-name, email and "You" rungs; the login
    // name slots in only where no intentional name exists.
    name: person || profileLabel(profile),
    person,
    ...(session?.avatarUrl ? { avatarUrl: session.avatarUrl } : {}),
  };
}

/** Whoever signed in, as main.tsx already read it before the app rendered:
 * the profile and that one session read are the whole source. */
export function useSidebarIdentity(): SidebarIdentity {
  const { state } = useStore();
  return sidebarIdentity(state.config?.profile, useSessionIdentity());
}

/** The app-settings tile carries no name of its own, so its labels say who
 * it belongs to and what it opens. With nobody to name, only the action. */
export function appSettingsLabels(identity: SidebarIdentity): { title: string; ariaLabel: string } {
  if (!identity.person) return { title: t("sidebar.appSettings"), ariaLabel: t("sidebar.appSettings") };
  return {
    title: t("sidebar.appSettingsNamed", { name: identity.person }),
    ariaLabel: t("sidebar.appSettingsFor", { name: identity.person }),
  };
}

/** Photo when the login provided one, initials otherwise. A failed photo
 * unmounts into initials; the image never remounts on its own, so a bad
 * URL cannot error-loop. */
export function IdentityAvatar({ identity, size = 28 }: { identity: SidebarIdentity; size?: number }) {
  const [failed, setFailed] = useState(false);
  const avatarUrl = identity.avatarUrl;
  useEffect(() => setFailed(false), [avatarUrl]);
  if (avatarUrl && !failed) {
    return (
      <img
        src={avatarUrl}
        alt=""
        width={size}
        height={size}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  return <InitialsAvatar initials={profileInitials(identity.person ? { name: identity.person } : undefined)} size={size} />;
}

export function SidebarProfileMenu() {
  const { dispatch } = useStore();
  const [aboutOpen, setAboutOpen] = useState(false);

  const identity = useSidebarIdentity();
  const name = identity.name.split(/\s+/)[0] || identity.name;

  const items: SidebarMenuItem[] = [
    {
      key: "settings",
      label: t("sidebar.menu.settings"),
      icon: <SettingsIcon size={15} />,
      onSelect: () => dispatch({ type: "toggleAppSettings" }),
    },
    {
      key: "about",
      label: t("sidebar.menu.about"),
      icon: <Info size={15} />,
      onSelect: () => setAboutOpen(true),
    },
    {
      key: "signOut",
      label: t("sidebar.menu.signOut"),
      icon: <LogOut size={15} />,
      separatorBefore: true,
      onSelect: () => void signOut(),
    },
  ];

  return (
    <>
      <SidebarPopoverMenu
        items={items}
        ariaLabel={name}
        menuWidthClass="w-[190px]"
        renderTrigger={({ open }) => (
          <span
            className={cn(
              "flex min-h-0 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-raised/40",
              open ? "bg-raised" : "",
            )}
          >
            <IdentityAvatar identity={identity} size={24} />
            <span className="truncate pr-2 text-[12px] leading-none text-ink">{name}</span>
          </span>
        )}
      />
      <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} />
    </>
  );
}
