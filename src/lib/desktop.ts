export type DesktopCapabilities = {
  host: {
    platform: "darwin" | "linux" | "win32" | "other";
    /** The user's home folder, for showing paths as ~/… */
    homeDir?: string;
    label: string;
    session: "x11" | "wayland" | "headless" | "unknown";
    packaged: boolean;
  };
  windowChrome: "mac-inset" | "win-caption" | "native";
  screenPreview: {
    available: boolean;
    interaction: "direct" | "portal-picker" | "none";
    reasonCode?: string;
  };
  localComputer: {
    available: boolean;
    support: "supported" | "limited" | "unsupported";
    enabled: boolean;
    status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
    reasonCode?: string;
    message?: string;
    driverPath?: string;
    driverVersion?: string;
    driverSource?: "bundled" | "environment" | "user-local" | "path";
    session?: "x11" | "wayland" | "headless" | "unknown";
    compositor?: "gnome-mutter";
  };
};

const browserCapabilities: DesktopCapabilities = {
  host: {
    platform: "other",
    label: "Browser",
    session: "unknown",
    packaged: false,
  },
  windowChrome: "native",
  screenPreview: {
    available: false,
    interaction: "none",
    reasonCode: "desktop-app-required",
  },
  localComputer: {
    available: false,
    support: "unsupported",
    enabled: false,
    status: "unavailable",
    reasonCode: "desktop-app-required",
  },
};

export function initialDesktopCapabilities(): DesktopCapabilities {
  return browserCapabilities;
}

export async function loadDesktopCapabilities(): Promise<DesktopCapabilities> {
  return browserCapabilities;
}

export function cacheDesktopCapabilities(capabilities: DesktopCapabilities): DesktopCapabilities {
  return capabilities;
}
