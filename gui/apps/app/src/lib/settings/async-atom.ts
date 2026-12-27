import { atom, useAtomValue, type Atom } from "jotai";
import { unwrap } from "jotai/utils";

interface AsyncAtomState<T> {
  data: T;
  error: unknown;
  isLoading: boolean;
}

type Settled = { value: unknown } | { error: unknown } | null;

// One wrapper per atom: a new one on every render would make React loop.
const settledAtoms = new WeakMap<Atom<unknown>, Atom<Settled>>();

function settledAtom(source: Atom<unknown>): Atom<Settled> {
  let settled = settledAtoms.get(source);
  if (!settled) {
    const pending = Symbol("pending");
    const current = unwrap(source, () => pending);
    settled = atom((get) => {
      try {
        const value = get(current);
        return value === pending ? null : { value };
      } catch (error) {
        return { error };
      }
    });
    settledAtoms.set(source, settled);
  }
  return settled;
}

/** Reads an async atom without suspending: the fallback while it loads and when it fails. */
export function useAsyncAtomState<T>(
  asyncAtom: Atom<T | Promise<T>>,
  fallback: T,
): AsyncAtomState<T> {
  const settled = useAtomValue(settledAtom(asyncAtom));
  if (settled && "value" in settled) {
    return { data: settled.value as T, error: null, isLoading: false };
  }
  return {
    data: fallback,
    error: settled?.error ?? null,
    isLoading: settled === null,
  };
}

export const useAsyncAtomValue = <T>(
  asyncAtom: Atom<T | Promise<T>>,
  fallback: T,
): T => useAsyncAtomState(asyncAtom, fallback).data;
