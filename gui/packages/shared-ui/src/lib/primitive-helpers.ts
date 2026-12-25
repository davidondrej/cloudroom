/**
 * @license
 * Shared React ref, scoped-context, controllable-state, and style-injection
 * helpers ported from Radix Primitives (@radix-ui/react-compose-refs 1.1.3,
 * @radix-ui/react-context 1.2.0, @radix-ui/react-use-callback-ref 1.1.1,
 * @radix-ui/react-use-controllable-state 1.2.3;
 * https://github.com/radix-ui/primitives).
 *
 * MIT License
 *
 * Copyright (c) 2022 WorkOS
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// Radix and Vaul ran uncompiled, so the React Compiler must not memoize these
// primitive helpers either.
"use no memo";

import * as React from "react";

export type PossibleRef<T> = React.Ref<T> | undefined;
type Scope<C = any> = { [scopeName: string]: React.Context<C>[] } | undefined;
type ScopeHook = (scope: Scope) => { [__scopeProp: string]: Scope };
interface CreateScope {
  scopeName: string;
  (): ScopeHook;
}

function composeTwoScopes(base: CreateScope, dep: CreateScope): CreateScope {
  const createScope: CreateScope = () => {
    const useBase = base();
    const useDep = dep();
    const baseName = base.scopeName;
    const depName = dep.scopeName;
    return function useComposedScopes(override) {
      const baseMap = useBase(override)[`__scope${baseName}`];
      const depMap = useDep(override)[`__scope${depName}`];
      return React.useMemo(
        () => ({ [`__scope${baseName}`]: { ...baseMap, ...depMap } }),
        [baseMap, depMap],
      );
    };
  };
  createScope.scopeName = base.scopeName;
  return createScope;
}

export function createContextScope(scopeName: string, dep?: CreateScope) {
  let defaultContexts: any[] = [];
  function createContext<V extends object | null>(
    rootName: string,
    defaultCtx?: V,
  ) {
    const Base = React.createContext<V | undefined>(defaultCtx);
    Base.displayName = `${rootName}Context`;
    const idx = defaultContexts.length;
    defaultContexts = [...defaultContexts, defaultCtx];

    const Provider: React.FC<{
      scope: Scope<V>;
      value: V;
      children: React.ReactNode;
    }> = ({ scope, value, children }) => {
      const Ctx = scope?.[scopeName]?.[idx] || Base;
      return React.createElement(Ctx.Provider, { value }, children);
    };
    Provider.displayName = `${rootName}Provider`;

    function useCtx(consumerName: string, scope: Scope<V | undefined>): V {
      const Ctx = scope?.[scopeName]?.[idx] || Base;
      const val = React.useContext(Ctx);
      if (val) return val;
      if (defaultCtx !== undefined) return defaultCtx;
      throw new Error(
        `\`${consumerName}\` must be used within \`${rootName}\``,
      );
    }
    return [Provider, useCtx] as const;
  }

  const createScope: CreateScope = () => {
    const scopeContexts = defaultContexts.map((d) => React.createContext(d));
    return function useScope(scope) {
      const contexts = scope?.[scopeName] || scopeContexts;
      return React.useMemo(
        () => ({
          [`__scope${scopeName}`]: { ...scope, [scopeName]: contexts },
        }),
        [scope, contexts],
      );
    };
  };
  createScope.scopeName = scopeName;
  return [
    createContext,
    dep ? composeTwoScopes(createScope, dep) : createScope,
  ] as const;
}

export function setRef<T>(
  ref: PossibleRef<T>,
  value: T | null,
): void | (() => void) {
  if (typeof ref === "function") return ref(value);
  if (ref != null) ref.current = value;
}

export function composeRefs<T>(
  ...refs: PossibleRef<T>[]
): React.RefCallback<T> {
  return (node) => {
    let hasCleanup = false;
    const cleanups = refs.map((ref) => {
      const cleanup = setRef(ref, node);
      if (!hasCleanup && typeof cleanup === "function") hasCleanup = true;
      return cleanup;
    });
    if (hasCleanup) {
      return () => {
        for (let i = 0; i < cleanups.length; i++) {
          const cleanup = cleanups[i];
          if (typeof cleanup === "function") cleanup();
          else setRef(refs[i], null);
        }
      };
    }
  };
}

export function useComposedRefs<T>(
  a?: PossibleRef<T>,
  b?: PossibleRef<T>,
  c?: PossibleRef<T>,
): React.RefCallback<T> {
  return React.useCallback(
    (node: T | null) => composeRefs(a, b, c)(node),
    [a, b, c],
  );
}

export function useCallbackRef<T extends (...args: any[]) => any>(
  fn: T | undefined,
): T {
  const ref = React.useRef(fn);
  React.useEffect(() => {
    ref.current = fn;
  });
  return React.useMemo(() => ((...a: any[]) => ref.current?.(...a)) as T, []);
}

export function useControllableState<T>(params: {
  prop?: T | undefined;
  defaultProp: T;
  onChange?: ((state: T) => void) | undefined;
  caller?: string;
}): [T, React.Dispatch<React.SetStateAction<T>>];
export function useControllableState<T>(params: {
  prop?: T | undefined;
  defaultProp?: T | undefined;
  onChange?: ((state: T) => void) | undefined;
  caller?: string;
}): [T | undefined, React.Dispatch<React.SetStateAction<T | undefined>>];
export function useControllableState<T>({
  prop,
  defaultProp,
  onChange = () => {},
  caller,
}: {
  prop?: T | undefined;
  defaultProp?: T | undefined;
  onChange?: ((state: T) => void) | undefined;
  caller?: string;
}): [T | undefined, React.Dispatch<React.SetStateAction<T | undefined>>] {
  const [uncontrolled, setUncontrolled] = React.useState<T | undefined>(
    defaultProp,
  );
  const prevRef = React.useRef(uncontrolled);
  const onChangeRef = React.useRef(onChange);
  React.useInsertionEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  React.useEffect(() => {
    if (prevRef.current !== uncontrolled) {
      onChangeRef.current?.(uncontrolled as T);
      prevRef.current = uncontrolled;
    }
  }, [uncontrolled]);

  const isControlled = prop !== undefined;
  const isControlledRef = React.useRef(isControlled);
  React.useEffect(() => {
    if (caller && isControlledRef.current !== isControlled) {
      const from = isControlledRef.current ? "controlled" : "uncontrolled";
      const to = isControlled ? "controlled" : "uncontrolled";
      console.warn(
        `${caller} is changing from ${from} to ${to}. Components should not switch from controlled to uncontrolled (or vice versa). Decide between using a controlled or uncontrolled value for the lifetime of the component.`,
      );
    }
    isControlledRef.current = isControlled;
  }, [isControlled, caller]);

  const setValue = React.useCallback<
    React.Dispatch<React.SetStateAction<T | undefined>>
  >(
    (nextValue) => {
      if (isControlled) {
        const next =
          typeof nextValue === "function"
            ? (nextValue as (p: T) => T)(prop)
            : nextValue;
        if (next !== prop) onChangeRef.current?.(next as T);
      } else {
        setUncontrolled(nextValue);
      }
    },
    [isControlled, prop],
  );
  return [isControlled ? prop : uncontrolled, setValue];
}

export function insertCSS(code: string): void {
  if (!code || typeof document === "undefined") return;
  const head = document.head || document.getElementsByTagName("head")[0];
  if (!head) return;
  const style = document.createElement("style");
  style.type = "text/css";
  head.appendChild(style);
  style.appendChild(document.createTextNode(code));
}
