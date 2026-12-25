import { atom, getDefaultStore, useAtomValue } from "jotai";

const INITIAL = {
  boot: "waiting" as "waiting" | "started" | "complete",
  floorReached: false,
  serverStarting: false,
  reconcilePending: false,
};
const store = getDefaultStore();
const stateAtom = atom(INITIAL);
const quietAtom = atom((get) => {
  const { serverStarting, reconcilePending } = get(stateAtom);
  return !serverStarting && !reconcilePending;
});
const completeAtom = atom(
  (get) => get(quietAtom) && get(stateAtom).boot === "complete",
);
/** Also true when the boot did not start in time: nothing should wait for plugins any longer. */
const settledAtom = atom((get) => {
  const { boot, floorReached } = get(stateAtom);
  const gaveUp = get(quietAtom) && boot === "waiting" && floorReached;
  return gaveUp || get(completeAtom);
});

function update(change: Partial<typeof INITIAL>): void {
  store.set(stateAtom, (state) => ({ ...state, ...change }));
}

export const markPluginFrontendBootStarted = () => update({ boot: "started" });
export const markPluginFrontendsSettled = () => update({ boot: "complete" });
export const markPluginFrontendSettleFloorReached = () =>
  update({ floorReached: true });
export const setServerPluginsStarting = (serverStarting: boolean) =>
  update({ serverStarting });
export const setPluginFrontendReconcilePending = (reconcilePending: boolean) =>
  update({ reconcilePending });
export const resetPluginFrontendBootStateForTest = () => update(INITIAL);

export function usePluginFrontendsSettled(): boolean {
  return useAtomValue(settledAtom, { store });
}

/** Every plugin frontend of this server has loaded, or failed for good. */
export function usePluginFrontendBootComplete(): boolean {
  return useAtomValue(completeAtom, { store });
}
