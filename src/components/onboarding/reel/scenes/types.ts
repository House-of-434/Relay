import type { RelayState } from "@/lib/mascot";

export interface SceneProps {
  playing: boolean;
  onCue?: (state: RelayState) => void;
  onEnded?: () => void;
  label: string;
}
