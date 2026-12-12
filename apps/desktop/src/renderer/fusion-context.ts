import type { FusionAction, FusionStatus } from "@open-chords/contracts";
import { createContext, useContext } from "react";
export const Context = createContext<{
  info: FusionStatus | undefined;
  run: (action: FusionAction) => void;
} | null>(null);
export function useFusionReady() {
  return useContext(Context)?.info?.state === "ready";
}
