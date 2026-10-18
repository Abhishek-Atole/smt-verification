import { create } from "zustand";

// Floor mode: a chrome-free, full-screen presentation of whatever page is open.
//
// Deliberately just a boolean. It does NOT own a scan UI — the active-session page
// already has the real verification pipeline (MPN matching, alternates, lot codes,
// splicing) and a second implementation would drift from it. Floor mode only hides
// the surrounding chrome so the existing screen fills the monitor.
interface FloorModeState {
  active: boolean;
  setActive: (active: boolean) => void;
}

export const useFloorModeStore = create<FloorModeState>((set) => ({
  active: false,
  setActive: (active) => set({ active }),
}));
