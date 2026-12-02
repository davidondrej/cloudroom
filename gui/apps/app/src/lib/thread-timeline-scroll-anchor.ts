import { atom } from "jotai";
import { atomFamily } from "./atom-family";

export interface ScrollAnchor {
  rowId: string;
  offsetWithinRow: number;
  atBottom: boolean;
}

export const threadTimelineScrollAnchorAtomFamily = atomFamily(
  (_threadId: string) => atom<ScrollAnchor | null>(null),
);
