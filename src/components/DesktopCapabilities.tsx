import { createContext, useContext, type CSSProperties, type ReactNode } from "react";
import { initialDesktopCapabilities, type DesktopCapabilities } from "@/lib/desktop";

type DesktopState = {
  capabilities: DesktopCapabilities;
  ready: boolean;
};

const DesktopContext = createContext<DesktopState>({
  capabilities: initialDesktopCapabilities(),
  ready: true,
});

export function DesktopCapabilitiesProvider({ children }: { children: ReactNode }) {
  return <DesktopContext.Provider value={{ capabilities: initialDesktopCapabilities(), ready: true }}>{children}</DesktopContext.Provider>;
}

export function useDesktopCapabilities(): DesktopState {
  return useContext(DesktopContext);
}

/** Legacy hook retained for the shared headers; browser Relay has no native
 * caption buttons, so no header needs drag-region or offset styles. */
export function useCaptionChrome() {
  return {
    windowsCaption: false,
    dragStyle: undefined as CSSProperties | undefined,
    noDragStyle: undefined as CSSProperties | undefined,
    controlsShiftStyle: undefined as CSSProperties | undefined,
    padClass: undefined as string | undefined,
  };
}
