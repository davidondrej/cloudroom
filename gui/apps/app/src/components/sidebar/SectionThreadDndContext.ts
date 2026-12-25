import { createContext, useContext } from "react";
import type { SectionThreadDndState } from "./useSectionThreadDnd";

const SectionThreadDragStateContext =
  createContext<SectionThreadDndState | null>(null);

export const SectionThreadDndProvider = SectionThreadDragStateContext.Provider;

export function useChronologicalSectionThreadDnd(): SectionThreadDndState | null {
  return useContext(SectionThreadDragStateContext);
}
