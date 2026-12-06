/**
 * @license
 * Local TypeScript port of @radix-ui/react-tooltip 1.2.12, with its embedded
 * Radix Primitives helpers (@radix-ui/primitive 1.1.5, @radix-ui/react-arrow
 * 1.1.11, @radix-ui/react-compose-refs 1.1.3, @radix-ui/react-context 1.2.0,
 * @radix-ui/react-dismissable-layer 1.1.15, @radix-ui/react-id 1.1.2,
 * @radix-ui/react-popper 1.3.3, @radix-ui/react-portal 1.1.13,
 * @radix-ui/react-presence 1.1.7, @radix-ui/react-primitive 2.1.7,
 * @radix-ui/react-slot 1.3.0, @radix-ui/react-use-controllable-state 1.2.3,
 * @radix-ui/react-use-size 1.1.2, @radix-ui/react-visually-hidden 1.2.7;
 * https://github.com/radix-ui/primitives) and the fixed-strategy positioning
 * subset of Floating UI (@floating-ui/react-dom 2.1.8, @floating-ui/dom 1.7.6,
 * @floating-ui/core 1.7.5, @floating-ui/utils 0.2.11;
 * https://github.com/floating-ui/floating-ui).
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
 *
 * MIT License
 *
 * Copyright (c) 2021 Floating UI contributors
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
// Radix and Floating UI ran uncompiled, so the React Compiler must not memoize
// this file either.
"use no memo";

import * as React from "react";
import * as ReactDOM from "react-dom";

// -----------------------------------------------------------------------------
// Core Radix utilities
// -----------------------------------------------------------------------------

type AnyProps = Record<string, unknown>;
type PossibleRef<T> = React.Ref<T> | undefined;
type Scope<C = any> = { [scopeName: string]: React.Context<C>[] } | undefined;
type ScopeHook = (scope: Scope) => { [__scopeProp: string]: Scope };
interface CreateScope {
  scopeName: string;
  (): ScopeHook;
}
type ScopedProps<P, K extends string> = P & { [key in K]?: Scope };

const canUseDOM = typeof document !== "undefined";
const useIsomorphicLayoutEffect = canUseDOM ? React.useLayoutEffect : () => {};

function setRef<T>(ref: PossibleRef<T>, value: T | null) {
  if (typeof ref === "function") return ref(value);
  if (ref != null) ref.current = value;
}

function composeRefs<T>(...refs: PossibleRef<T>[]): React.RefCallback<T> {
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
          const c = cleanups[i];
          if (typeof c === "function") c();
          else setRef(refs[i], null);
        }
      };
    }
  };
}

function useComposedRefs<T>(
  a?: PossibleRef<T>,
  b?: PossibleRef<T>,
  c?: PossibleRef<T>,
): React.RefCallback<T> {
  return React.useCallback(
    (node: T | null) => composeRefs(a, b, c)(node),
    [a, b, c],
  );
}

function useStableComposedRefs<T>(
  a?: PossibleRef<T>,
  b?: PossibleRef<T>,
): React.RefCallback<T> {
  const refsRef = React.useRef<[PossibleRef<T>, PossibleRef<T>]>([a, b]);
  React.useInsertionEffect(() => {
    refsRef.current = [a, b];
  }, [a, b]);
  return React.useCallback(
    (node: T | null) =>
      composeRefs(refsRef.current[0], refsRef.current[1])(node),
    [],
  );
}

function useCallbackRef<T extends (...args: any[]) => any>(
  fn: T | undefined,
): T {
  const ref = React.useRef(fn);
  React.useEffect(() => {
    ref.current = fn;
  });
  return React.useMemo(() => ((...a: any[]) => ref.current?.(...a)) as T, []);
}

function useId(deterministicId?: string): string {
  const id = React.useId();
  return deterministicId || (id ? `radix-${id}` : "");
}

// Slot & Slottable (matching @radix-ui/react-slot 1.3.0)
const SLOTTABLE_ID = Symbol.for("radix.slottable");
const REACT_LAZY_TYPE = Symbol.for("react.lazy");

type SlottableProps =
  | {
      child: React.ReactNode;
      children: (c: React.ReactNode) => React.ReactNode;
    }
  | { children: React.ReactNode };

type SlottableComponent = React.FC<SlottableProps> & { __radixId: symbol };

function isLazyNode(
  node: unknown,
): node is { $$typeof: symbol; _payload: PromiseLike<React.ReactNode> } {
  return (
    node != null &&
    typeof node === "object" &&
    (node as AnyProps).$$typeof === REACT_LAZY_TYPE &&
    typeof (node as AnyProps)._payload === "object" &&
    (node as AnyProps)._payload !== null &&
    "then" in ((node as AnyProps)._payload as object)
  );
}

function isSlottable(
  child: React.ReactNode,
): child is React.ReactElement<SlottableProps> {
  return (
    React.isValidElement(child) &&
    typeof child.type === "function" &&
    (child.type as { __radixId?: unknown }).__radixId === SLOTTABLE_ID
  );
}

function createSlottable(ownerName: string): SlottableComponent {
  const Slottable = ((props: SlottableProps) =>
    "child" in props
      ? props.children(props.child)
      : props.children) as SlottableComponent;
  Slottable.displayName = `${ownerName}.Slottable`;
  Slottable.__radixId = SLOTTABLE_ID;
  return Slottable;
}

function getElementRef(el: React.ReactElement<AnyProps>): PossibleRef<unknown> {
  const propsGetter = Object.getOwnPropertyDescriptor(el.props, "ref")?.get;
  if (
    propsGetter &&
    (propsGetter as { isReactWarning?: boolean }).isReactWarning
  ) {
    return (el as unknown as { ref?: PossibleRef<unknown> }).ref;
  }
  const elGetter = Object.getOwnPropertyDescriptor(el, "ref")?.get;
  if (elGetter && (elGetter as { isReactWarning?: boolean }).isReactWarning) {
    return (el.props as { ref?: PossibleRef<unknown> }).ref;
  }
  return (
    (el.props as { ref?: PossibleRef<unknown> }).ref ||
    (el as unknown as { ref?: PossibleRef<unknown> }).ref
  );
}

function mergeSlotProps(slotProps: AnyProps, childProps: AnyProps): AnyProps {
  const out: AnyProps = { ...childProps };
  for (const name in childProps) {
    const sv = slotProps[name];
    const cv = childProps[name];
    if (/^on[A-Z]/.test(name)) {
      if (sv && cv) {
        out[name] = (...args: unknown[]) => {
          const res = (cv as (...a: unknown[]) => unknown)(...args);
          (sv as (...a: unknown[]) => unknown)(...args);
          return res;
        };
      } else if (sv) {
        out[name] = sv;
      }
    } else if (name === "style") {
      out[name] = {
        ...(sv as object | undefined),
        ...(cv as object | undefined),
      };
    } else if (name === "className") {
      out[name] = [sv, cv].filter(Boolean).join(" ");
    }
  }
  return { ...slotProps, ...out };
}

function createSlot(ownerName: string) {
  const Slot = React.forwardRef<
    HTMLElement,
    React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }
  >((props, forwardedRef) => {
    let { children, ...slotProps } = props;
    let target: React.ReactElement<AnyProps> | null = null;
    let hasSlottable = false;
    const newChildren: React.ReactNode[] = [];
    if (isLazyNode(children)) children = React.use(children._payload);

    React.Children.forEach(children, (maybe) => {
      if (isSlottable(maybe)) {
        hasSlottable = true;
        const sp = maybe.props;
        let child = "child" in sp ? sp.child : sp.children;
        if (isLazyNode(child)) child = React.use(child._payload);
        if ("child" in sp) {
          target = React.isValidElement<AnyProps>(sp.child)
            ? React.cloneElement(
                sp.child,
                undefined,
                sp.children(sp.child.props.children as React.ReactNode),
              )
            : null;
        } else {
          target = React.isValidElement<AnyProps>(child) ? child : null;
        }
        newChildren.push(target?.props?.children as React.ReactNode);
      } else {
        newChildren.push(maybe);
      }
    });

    if (target) {
      target = React.cloneElement<AnyProps>(target, undefined, newChildren);
    } else if (
      !hasSlottable &&
      React.Children.count(children) === 1 &&
      React.isValidElement<AnyProps>(children)
    ) {
      target = children;
    }

    const childRef = target ? getElementRef(target) : undefined;
    const composedRef = useComposedRefs(
      forwardedRef as PossibleRef<unknown>,
      childRef,
    );

    if (!target) {
      if (children || children === 0) {
        throw new Error(
          hasSlottable
            ? `${ownerName} failed to slot onto its \`Slottable\`. Expected \`Slottable\` to receive a single React element child.`
            : `${ownerName} failed to slot onto its children. Expected a single React element child or \`Slottable\`.`,
        );
      }
      return children;
    }

    const merged = mergeSlotProps(slotProps as AnyProps, target.props ?? {});
    if (target.type !== React.Fragment) {
      merged.ref = forwardedRef ? composedRef : childRef;
    }
    return React.cloneElement(target, merged);
  });
  Slot.displayName = `${ownerName}.Slot`;
  return Slot;
}

function markRadixUi(): void {
  if (typeof window !== "undefined") {
    Reflect.set(window, Symbol.for("radix-ui"), true);
  }
}

function createPrimitive<E extends "button" | "div" | "span" | "svg">(tag: E) {
  const Slot = createSlot(`Primitive.${tag}`);
  const Node = React.forwardRef<
    React.ComponentRef<E>,
    React.ComponentPropsWithoutRef<E> & { asChild?: boolean }
  >(({ asChild, ...rest }, ref) => {
    const Comp = (asChild ? Slot : tag) as React.ElementType;
    markRadixUi();
    return <Comp {...rest} ref={ref} />;
  });
  Node.displayName = `Primitive.${tag}`;
  return Node;
}

const Primitive = {
  button: createPrimitive("button"),
  div: createPrimitive("div"),
  span: createPrimitive("span"),
  svg: createPrimitive("svg"),
};

// Scoped context (matching @radix-ui/react-context 1.2.0)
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

function createContextScope(scopeName: string, dep?: CreateScope) {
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
      return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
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

// Controllable state (matching @radix-ui/react-use-controllable-state 1.2.3)
function useControllableState<T>({
  prop,
  defaultProp,
  onChange = () => {},
  caller,
}: {
  prop?: T | undefined;
  defaultProp: T;
  onChange?: (state: T) => void;
  caller?: string;
}): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [uncontrolled, setUncontrolled] = React.useState(defaultProp);
  const prevRef = React.useRef(uncontrolled);
  const onChangeRef = React.useRef(onChange);
  React.useInsertionEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  React.useEffect(() => {
    if (prevRef.current !== uncontrolled) {
      onChangeRef.current?.(uncontrolled);
      prevRef.current = uncontrolled;
    }
  }, [uncontrolled]);

  const isControlled = prop !== undefined;
  const isControlledRef = React.useRef(isControlled);
  React.useEffect(() => {
    if (isControlledRef.current !== isControlled) {
      const from = isControlledRef.current ? "controlled" : "uncontrolled";
      const to = isControlled ? "controlled" : "uncontrolled";
      console.warn(
        `${caller} is changing from ${from} to ${to}. Components should not switch from controlled to uncontrolled (or vice versa). Decide between using a controlled or uncontrolled value for the lifetime of the component.`,
      );
    }
    isControlledRef.current = isControlled;
  }, [isControlled, caller]);

  const setValue = React.useCallback<React.Dispatch<React.SetStateAction<T>>>(
    (nextValue) => {
      if (isControlled) {
        const next =
          typeof nextValue === "function"
            ? (nextValue as (p: T) => T)(prop)
            : nextValue;
        if (next !== prop) onChangeRef.current?.(next);
      } else {
        setUncontrolled(nextValue);
      }
    },
    [isControlled, prop],
  );
  return [isControlled ? prop : uncontrolled, setValue];
}

// Element border-box size observer (matching @radix-ui/react-use-size 1.1.2)
function useSize(el: HTMLElement | null) {
  const [measured, setMeasured] = React.useState<{
    width: number;
    height: number;
  }>();
  useIsomorphicLayoutEffect(() => {
    if (!el) return setMeasured(undefined);
    setMeasured({ width: el.offsetWidth, height: el.offsetHeight });
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      if (!Array.isArray(entries) || !entries.length) return;
      const entry = entries[0]!;
      const box =
        "borderBoxSize" in entry && entry.borderBoxSize
          ? Array.isArray(entry.borderBoxSize)
            ? entry.borderBoxSize[0]
            : entry.borderBoxSize
          : null;
      setMeasured({
        width: box ? box.inlineSize : el.offsetWidth,
        height: box ? box.blockSize : el.offsetHeight,
      });
    });
    ro.observe(el, { box: "border-box" });
    return () => ro.unobserve(el);
  }, [el]);
  return measured;
}

// Presence (matching @radix-ui/react-presence 1.1.7)
type PresenceState = "mounted" | "unmountSuspended" | "unmounted";
type PresenceEvent = "MOUNT" | "UNMOUNT" | "ANIMATION_OUT" | "ANIMATION_END";
const PRESENCE_MACHINE: Record<
  PresenceState,
  Partial<Record<PresenceEvent, PresenceState>>
> = {
  mounted: { UNMOUNT: "unmounted", ANIMATION_OUT: "unmountSuspended" },
  unmountSuspended: { MOUNT: "mounted", ANIMATION_END: "unmounted" },
  unmounted: { MOUNT: "mounted" },
};

const getAnimationName = (s: CSSStyleDeclaration | null) =>
  s?.animationName || "none";
const escapeCss = (v: string) =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(v)
    : v;

function usePresence(present: boolean) {
  const [node, setNode] = React.useState<HTMLElement | null>(null);
  const stylesRef = React.useRef<CSSStyleDeclaration | null>(null);
  const prevPresentRef = React.useRef(present);
  const prevAnimRef = React.useRef("none");
  const mountAnimRef = React.useRef<string | undefined>(undefined);
  const [state, send] = React.useReducer(
    (s: PresenceState, e: PresenceEvent) => PRESENCE_MACHINE[s][e] ?? s,
    present ? "mounted" : "unmounted",
  );

  React.useEffect(() => {
    if (state === "mounted") {
      prevAnimRef.current =
        mountAnimRef.current ?? getAnimationName(stylesRef.current);
      mountAnimRef.current = undefined;
    } else {
      prevAnimRef.current = "none";
    }
  }, [state]);

  useIsomorphicLayoutEffect(() => {
    const styles = stylesRef.current;
    const wasPresent = prevPresentRef.current;
    if (wasPresent !== present) {
      const curAnim = getAnimationName(styles);
      if (present) {
        mountAnimRef.current = curAnim;
        send("MOUNT");
      } else if (curAnim === "none" || styles?.display === "none") {
        send("UNMOUNT");
      } else {
        send(
          wasPresent && prevAnimRef.current !== curAnim
            ? "ANIMATION_OUT"
            : "UNMOUNT",
        );
      }
      prevPresentRef.current = present;
    }
  }, [present]);

  useIsomorphicLayoutEffect(() => {
    if (!node) return send("ANIMATION_END");
    let timeoutId: number | undefined;
    const win = node.ownerDocument.defaultView ?? window;
    const onEnd = (ev: AnimationEvent) => {
      if (
        ev.target === node &&
        getAnimationName(stylesRef.current).includes(
          escapeCss(ev.animationName),
        )
      ) {
        send("ANIMATION_END");
        if (!prevPresentRef.current) {
          const prevFill = node.style.animationFillMode;
          node.style.animationFillMode = "forwards";
          timeoutId = win.setTimeout(() => {
            if (node.style.animationFillMode === "forwards") {
              node.style.animationFillMode = prevFill;
            }
          });
        }
      }
    };
    const onStart = (ev: AnimationEvent) => {
      if (ev.target === node)
        prevAnimRef.current = getAnimationName(stylesRef.current);
    };
    node.addEventListener("animationstart", onStart);
    node.addEventListener("animationcancel", onEnd);
    node.addEventListener("animationend", onEnd);
    return () => {
      win.clearTimeout(timeoutId);
      node.removeEventListener("animationstart", onStart);
      node.removeEventListener("animationcancel", onEnd);
      node.removeEventListener("animationend", onEnd);
    };
  }, [node]);

  return {
    isPresent: state === "mounted" || state === "unmountSuspended",
    ref: React.useCallback((el: HTMLElement | null) => {
      if (el) {
        const s = getComputedStyle(el);
        stylesRef.current = s;
        mountAnimRef.current = getAnimationName(s);
      } else {
        stylesRef.current = null;
      }
      setNode(el);
    }, []),
  };
}

const Presence: React.FC<{
  present: boolean;
  children: React.ReactElement<AnyProps>;
}> = ({ present, children }) => {
  const presence = usePresence(present);
  const child = React.Children.only(children);
  const ref = useStableComposedRefs(
    presence.ref as PossibleRef<unknown>,
    getElementRef(child),
  );
  return presence.isPresent ? React.cloneElement(child, { ref }) : null;
};
Presence.displayName = "Presence";

// Portal, VisuallyHidden, Arrow
interface PortalProps extends React.ComponentPropsWithoutRef<
  typeof Primitive.div
> {
  container?: Element | DocumentFragment | null | undefined;
}

const PortalPrimitive = React.forwardRef<HTMLDivElement, PortalProps>(
  ({ container: containerProp, ...rest }, ref) => {
    const [mounted, setMounted] = React.useState(false);
    useIsomorphicLayoutEffect(() => setMounted(true), []);
    const container =
      containerProp || (mounted && globalThis?.document?.body) || null;
    return container
      ? ReactDOM.createPortal(<Primitive.div {...rest} ref={ref} />, container)
      : null;
  },
);
PortalPrimitive.displayName = "Portal";

const VISUALLY_HIDDEN_STYLES: React.CSSProperties = Object.freeze({
  position: "absolute",
  border: 0,
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  wordWrap: "normal",
});

const VisuallyHidden = React.forwardRef<
  HTMLSpanElement,
  React.ComponentPropsWithoutRef<typeof Primitive.span>
>((props, ref) => (
  <Primitive.span
    {...props}
    ref={ref}
    style={{ ...VISUALLY_HIDDEN_STYLES, ...props.style }}
  />
));
VisuallyHidden.displayName = "VisuallyHidden";

type ArrowProps = React.ComponentPropsWithoutRef<typeof Primitive.svg>;
const ArrowPrimitive = React.forwardRef<SVGSVGElement, ArrowProps>(
  ({ children, width = 10, height = 5, ...rest }, ref) => (
    <Primitive.svg
      {...rest}
      ref={ref}
      width={width}
      height={height}
      viewBox="0 0 30 10"
      preserveAspectRatio="none"
    >
      {rest.asChild ? children : <polygon points="0,0 30,0 15,10" />}
    </Primitive.svg>
  ),
);
ArrowPrimitive.displayName = "Arrow";

// -----------------------------------------------------------------------------
// DismissableLayer with external-Radix LIFO stack interop
// -----------------------------------------------------------------------------

const CONTEXT_UPDATE = "dismissableLayer.update";
const POINTER_DOWN_OUTSIDE = "dismissableLayer.pointerDownOutside";
const FOCUS_OUTSIDE = "dismissableLayer.focusOutside";
const OPEN_EXTERNAL_LAYER_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[data-radix-popper-content-wrapper] > [data-state="open"]',
  '[data-radix-popper-content-wrapper] > [data-state="delayed-open"]',
  '[data-radix-popper-content-wrapper] > [data-state="instant-open"]',
].join(", ");

type PointerDownOutsideEvent = CustomEvent<{ originalEvent: PointerEvent }>;
type FocusOutsideEvent = CustomEvent<{ originalEvent: FocusEvent }>;

type LayerEntry =
  | { kind: "local"; node: HTMLElement }
  | { kind: "external-node"; node: HTMLElement; modal: boolean }
  | { kind: "external-anonymous"; modal: boolean };

interface DocLayerTracker {
  stack: LayerEntry[];
  localNodes: Set<HTMLElement>;
  listeners: Set<() => void>;
  prevBodyNone: boolean;
  listening: boolean;
  onUpdate: () => void;
}

const docTrackers = new WeakMap<Document, DocLayerTracker>();
const localLayerNodes = new WeakSet<HTMLElement>();
let isDispatchingLocalUpdate = false;

function syncExternalLayers(
  doc: Document,
  tracker: DocLayerTracker,
  isExternalUpdate: boolean,
): void {
  const bodyNone = doc.body?.style.pointerEvents === "none";
  const openNodes = Array.from(
    doc.querySelectorAll<HTMLElement>(OPEN_EXTERNAL_LAYER_SELECTOR),
  ).filter((el) => !localLayerNodes.has(el) && !tracker.localNodes.has(el));

  let removed = false;
  tracker.stack = tracker.stack.filter((entry) => {
    if (entry.kind === "local") return true;
    if (entry.kind === "external-node") {
      if (!entry.node.isConnected) {
        removed = true;
        return false;
      }
      if (!bodyNone) entry.modal = false;
      return true;
    }
    if (!bodyNone) {
      removed = true;
      return false;
    }
    return true;
  });

  const tracked = new Set<HTMLElement>();
  for (const e of tracker.stack) {
    if (e.kind === "external-node") tracked.add(e.node);
  }
  let added = false;
  for (const el of openNodes) {
    if (!tracked.has(el)) {
      const isModal =
        bodyNone &&
        (!tracker.prevBodyNone ||
          !el.closest("[data-radix-popper-content-wrapper]") ||
          tracker.stack.some(
            (e) =>
              e.kind === "local" &&
              e.node.closest('[data-aria-hidden="true"]') !== null,
          ));
      tracker.stack.push({ kind: "external-node", node: el, modal: isModal });
      tracked.add(el);
      added = true;
    }
  }

  if (bodyNone && !added && !removed) {
    if (tracked.size > 0) {
      if (!tracker.prevBodyNone) {
        for (let i = tracker.stack.length - 1; i >= 0; i--) {
          const entry = tracker.stack[i]!;
          if (entry.kind === "external-node") {
            entry.modal = true;
            break;
          }
        }
      }
    } else if (!isExternalUpdate || !tracker.prevBodyNone) {
      const hasAnon = tracker.stack.some(
        (e) => e.kind === "external-anonymous",
      );
      if (!hasAnon || (isExternalUpdate && !tracker.prevBodyNone)) {
        tracker.stack.push({ kind: "external-anonymous", modal: true });
      }
    }
  }
  tracker.prevBodyNone = bodyNone;
}

function getDocTracker(doc: Document): DocLayerTracker {
  let tracker = docTrackers.get(doc);
  if (!tracker) {
    const next: DocLayerTracker = {
      stack: [],
      localNodes: new Set(),
      listeners: new Set(),
      prevBodyNone: doc.body?.style.pointerEvents === "none",
      listening: false,
      onUpdate: () => {
        if (!isDispatchingLocalUpdate) syncExternalLayers(doc, next, true);
        for (const fn of next.listeners) fn();
      },
    };
    docTrackers.set(doc, next);
    tracker = next;
  }
  return tracker;
}

function maybeDetachTracker(doc: Document, tracker: DocLayerTracker) {
  if (
    tracker.listening &&
    tracker.listeners.size === 0 &&
    tracker.localNodes.size === 0
  ) {
    doc.removeEventListener(CONTEXT_UPDATE, tracker.onUpdate);
    tracker.listening = false;
    tracker.stack = [];
    tracker.prevBodyNone = false;
  }
}

function dispatchLayerUpdate(doc: Document) {
  isDispatchingLocalUpdate = true;
  try {
    doc.dispatchEvent(new CustomEvent(CONTEXT_UPDATE));
  } finally {
    isDispatchingLocalUpdate = false;
  }
}

function dispatchCustomOutside<E extends CustomEvent>(
  name: string,
  handler: ((event: E) => void) | undefined,
  detail: E["detail"],
  discrete: boolean,
) {
  const target = detail.originalEvent.target as EventTarget | null;
  if (!target) return;
  const ev = new CustomEvent(name, {
    bubbles: false,
    cancelable: true,
    detail,
  }) as E;
  if (handler)
    target.addEventListener(name, handler as EventListener, { once: true });
  if (discrete) ReactDOM.flushSync(() => target.dispatchEvent(ev));
  else target.dispatchEvent(ev);
}

interface DismissableLayerProps extends React.ComponentPropsWithoutRef<
  typeof Primitive.div
> {
  onEscapeKeyDown?: ((event: KeyboardEvent) => void) | undefined;
  onPointerDownOutside?: ((event: PointerDownOutsideEvent) => void) | undefined;
  onFocusOutside?: ((event: FocusOutsideEvent) => void) | undefined;
  onDismiss?: (() => void) | undefined;
}

const DismissableLayer = React.forwardRef<
  HTMLDivElement,
  DismissableLayerProps
>(
  (
    {
      onEscapeKeyDown,
      onPointerDownOutside,
      onFocusOutside,
      onDismiss,
      ...rest
    },
    ref,
  ) => {
    const [node, setNode] = React.useState<HTMLDivElement | null>(null);
    const nodeRef = React.useRef<HTMLDivElement | null>(null);
    const doc = node?.ownerDocument ?? (canUseDOM ? document : null);
    const [, force] = React.useState({});

    const handleNodeRef = React.useCallback((el: HTMLDivElement | null) => {
      if (nodeRef.current && nodeRef.current !== el) {
        localLayerNodes.delete(nodeRef.current);
      }
      if (el) localLayerNodes.add(el);
      nodeRef.current = el;
      setNode(el);
    }, []);
    const composedRefs = useComposedRefs(ref, handleNodeRef);

    const tracker = doc ? getDocTracker(doc) : null;
    const stack = tracker ? tracker.stack : [];
    const index = node
      ? stack.findIndex((e) => e.kind === "local" && e.node === node)
      : -1;
    let highestModalIdx = -1;
    let hasExternalBelow = false;
    for (let i = 0; i < stack.length; i++) {
      const e = stack[i]!;
      if (e.kind !== "local") {
        if (e.modal) highestModalIdx = i;
        if (index !== -1 && i < index) hasExternalBelow = true;
      }
    }
    const bodyPointerDisabled = highestModalIdx !== -1;
    const pointerEnabled = index >= highestModalIdx;
    const isHighest = index !== -1 && index === stack.length - 1;

    const pointerInsideRef = React.useRef(false);
    const handlePointerDownOutside = useCallbackRef(
      (ev: PointerDownOutsideEvent) => {
        onPointerDownOutside?.(ev);
        if (!ev.defaultPrevented) onDismiss?.();
      },
    );
    React.useEffect(() => {
      if (!doc) return;
      const onPointerDown = (ev: PointerEvent) => {
        if (ev.target && !pointerInsideRef.current) {
          if (ev.target instanceof Node && pointerEnabled) {
            dispatchCustomOutside<PointerDownOutsideEvent>(
              POINTER_DOWN_OUTSIDE,
              handlePointerDownOutside,
              { originalEvent: ev },
              true,
            );
          }
        }
        pointerInsideRef.current = false;
      };
      const tid = window.setTimeout(() => {
        doc.addEventListener("pointerdown", onPointerDown);
      }, 0);
      return () => {
        window.clearTimeout(tid);
        doc.removeEventListener("pointerdown", onPointerDown);
      };
    }, [doc, handlePointerDownOutside, pointerEnabled]);

    const focusInsideRef = React.useRef(false);
    const handleFocusOutside = useCallbackRef((ev: FocusOutsideEvent) => {
      onFocusOutside?.(ev);
      if (!ev.defaultPrevented) onDismiss?.();
    });
    React.useEffect(() => {
      if (!doc) return;
      const onFocus = (ev: FocusEvent) => {
        if (ev.target && !focusInsideRef.current) {
          dispatchCustomOutside<FocusOutsideEvent>(
            FOCUS_OUTSIDE,
            handleFocusOutside,
            { originalEvent: ev },
            false,
          );
        }
      };
      doc.addEventListener("focusin", onFocus);
      return () => doc.removeEventListener("focusin", onFocus);
    }, [doc, handleFocusOutside]);

    const handleKeyDown = useCallbackRef((ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      onEscapeKeyDown?.(ev);
      if (!ev.defaultPrevented && onDismiss) {
        ev.preventDefault();
        onDismiss();
      }
      if (hasExternalBelow) ev.stopPropagation();
    });
    React.useEffect(() => {
      if (!doc || !isHighest) return;
      const target: EventTarget =
        hasExternalBelow && doc.defaultView ? doc.defaultView : doc;
      target.addEventListener("keydown", handleKeyDown as EventListener, {
        capture: true,
      });
      return () =>
        target.removeEventListener("keydown", handleKeyDown as EventListener, {
          capture: true,
        });
    }, [doc, isHighest, hasExternalBelow, handleKeyDown]);

    React.useEffect(() => {
      if (!doc) return;
      const t = getDocTracker(doc);
      const onChange = () => force({});
      t.listeners.add(onChange);
      if (!t.listening) {
        doc.addEventListener(CONTEXT_UPDATE, t.onUpdate);
        t.listening = true;
      }
      return () => {
        t.listeners.delete(onChange);
        maybeDetachTracker(doc, t);
      };
    }, [doc]);

    React.useEffect(() => {
      if (!node || !doc) return;
      const t = getDocTracker(doc);
      t.localNodes.add(node);
      syncExternalLayers(doc, t, false);
      t.stack.push({ kind: "local", node });
      dispatchLayerUpdate(doc);
      return () => {
        t.localNodes.delete(node);
        t.stack = t.stack.filter(
          (e) => !(e.kind === "local" && e.node === node),
        );
        syncExternalLayers(doc, t, false);
        dispatchLayerUpdate(doc);
        maybeDetachTracker(doc, t);
      };
    }, [node, doc]);

    return (
      <Primitive.div
        {...rest}
        ref={composedRefs}
        style={{
          pointerEvents: bodyPointerDisabled
            ? pointerEnabled
              ? "auto"
              : "none"
            : undefined,
          ...rest.style,
        }}
        onFocusCapture={(ev) => {
          rest.onFocusCapture?.(ev);
          if (!ev.defaultPrevented) focusInsideRef.current = true;
        }}
        onBlurCapture={(ev) => {
          rest.onBlurCapture?.(ev);
          if (!ev.defaultPrevented) focusInsideRef.current = false;
        }}
        onPointerDownCapture={(ev) => {
          rest.onPointerDownCapture?.(ev);
          if (!ev.defaultPrevented) pointerInsideRef.current = true;
        }}
      />
    );
  },
);
DismissableLayer.displayName = "DismissableLayer";

// -----------------------------------------------------------------------------
// Floating UI fixed-strategy positioning subset
// -----------------------------------------------------------------------------

type Side = "top" | "right" | "bottom" | "left";
type Align = "start" | "center" | "end";
type FloatingPlacement = Side | `${Side}-${"start" | "end"}`;
type Axis = "x" | "y";
type Coords = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };
type ClientRect = Rect & {
  top: number;
  right: number;
  bottom: number;
  left: number;
};
type SideObj = { top: number; right: number; bottom: number; left: number };
type Padding = number | Partial<SideObj>;
type Boundary = Element | null;
type BoundarySpec = "clippingAncestors" | Element[];

const SIDES: readonly Side[] = ["top", "right", "bottom", "left"];
const OPPOSITE_SIDE: Record<Side, Side> = {
  left: "right",
  right: "left",
  bottom: "top",
  top: "bottom",
};
const ORIGIN_SIDES = new Set<Side>(["left", "top"]);
const SCROLLBAR_MAX = 25;
const MAX_RESET_COUNT = 50;

const coordsOf = (v: number): Coords => ({ x: v, y: v });
const clamp = (lo: number, v: number, hi: number) =>
  Math.max(lo, Math.min(v, hi));
const getSide = (p: FloatingPlacement) => p.split("-")[0] as Side;
const getAlign = (p: FloatingPlacement) =>
  p.split("-")[1] as "start" | "end" | undefined;
const oppAxis = (a: Axis): Axis => (a === "x" ? "y" : "x");
const axisLen = (a: Axis) =>
  (a === "y" ? "height" : "width") as "width" | "height";
const sideAxis = (p: FloatingPlacement): Axis =>
  p[0] === "t" || p[0] === "b" ? "y" : "x";
const alignAxis = (p: FloatingPlacement): Axis => oppAxis(sideAxis(p));

const oppPlacement = (p: FloatingPlacement): FloatingPlacement => {
  const s = getSide(p);
  return (OPPOSITE_SIDE[s] + p.slice(s.length)) as FloatingPlacement;
};
const oppAlignPlacement = (p: FloatingPlacement): FloatingPlacement =>
  (p.includes("start")
    ? p.replace("start", "end")
    : p.replace("end", "start")) as FloatingPlacement;

function getExpandedPlacements(p: FloatingPlacement): FloatingPlacement[] {
  const opp = oppPlacement(p);
  return [oppAlignPlacement(p), opp, oppAlignPlacement(opp)];
}

function getAlignmentSides(
  p: FloatingPlacement,
  rects: { reference: Rect; floating: Rect },
  rtl = false,
): [Side, Side] {
  const align = getAlign(p);
  const aAxis = alignAxis(p);
  const len = axisLen(aAxis);
  let main: Side =
    aAxis === "x"
      ? align === (rtl ? "end" : "start")
        ? "right"
        : "left"
      : align === "start"
        ? "bottom"
        : "top";
  if (rects.reference[len] > rects.floating[len]) main = OPPOSITE_SIDE[main];
  return [main, OPPOSITE_SIDE[main]];
}

const padObj = (p: Padding): SideObj =>
  typeof p !== "number"
    ? { top: 0, right: 0, bottom: 0, left: 0, ...p }
    : { top: p, right: p, bottom: p, left: p };

const toClientRect = (r: Rect): ClientRect => ({
  ...r,
  top: r.y,
  left: r.x,
  right: r.x + r.width,
  bottom: r.y + r.height,
});

// DOM utils (matching @floating-ui/utils/dom 0.2.11)
type DomWin = Window & typeof globalThis;
const hasWin = () => typeof window !== "undefined";
const getWin = (n: any): DomWin =>
  (n?.ownerDocument?.defaultView || window) as DomWin;
const isNode = (v: unknown): v is Node =>
  hasWin() &&
  !!v &&
  typeof v === "object" &&
  (v instanceof Node || v instanceof getWin(v).Node);
const nodeName = (n: unknown) =>
  isNode(n) ? (n.nodeName || "").toLowerCase() : "#document";
const getDocEl = (n: any): HTMLElement =>
  ((isNode(n) ? n.ownerDocument : n?.document) || window.document)!
    .documentElement;
const isEl = (v: unknown): v is Element =>
  hasWin() &&
  !!v &&
  typeof v === "object" &&
  (v instanceof Element || v instanceof getWin(v).Element);
const isHtmlEl = (v: unknown): v is HTMLElement =>
  hasWin() &&
  !!v &&
  typeof v === "object" &&
  (v instanceof HTMLElement || v instanceof getWin(v).HTMLElement);
const isShadow = (v: unknown): v is ShadowRoot =>
  hasWin() &&
  typeof ShadowRoot !== "undefined" &&
  !!v &&
  (v instanceof ShadowRoot || v instanceof getWin(v).ShadowRoot);
const cssOf = (el: Element) => getWin(el).getComputedStyle(el);
const isTable = (el: Element) => /^(table|td|th)$/.test(nodeName(el));
const isLastNode = (n: unknown) => /^(html|body|#document)$/.test(nodeName(n));

function isOverflowEl(el: Element): boolean {
  const { overflow, overflowX, overflowY, display } = cssOf(el);
  return (
    /auto|scroll|overlay|hidden|clip/.test(overflow + overflowY + overflowX) &&
    display !== "inline" &&
    display !== "contents"
  );
}

function isTopLayer(el: Element): boolean {
  try {
    if (el.matches(":popover-open")) return true;
  } catch {}
  try {
    return el.matches(":modal");
  } catch {
    return false;
  }
}

const willChangeRe = /transform|translate|scale|rotate|perspective|filter/;
const containRe = /paint|layout|strict|content/;
const notNone = (v: string | undefined) => !!v && v !== "none";
let webkitCache: boolean | undefined;
const isWebKit = () =>
  (webkitCache ??=
    typeof CSS !== "undefined" &&
    Boolean(CSS.supports && CSS.supports("-webkit-backdrop-filter", "none")));

function isContainingBlock(el: Element): boolean {
  const css = cssOf(el) as CSSStyleDeclaration & {
    translate?: string;
    scale?: string;
    rotate?: string;
  };
  return (
    notNone(css.transform) ||
    notNone(css.translate) ||
    notNone(css.scale) ||
    notNone(css.rotate) ||
    notNone(css.perspective) ||
    (!isWebKit() && (notNone(css.backdropFilter) || notNone(css.filter))) ||
    willChangeRe.test(css.willChange || "") ||
    containRe.test(css.contain || "")
  );
}

const getScroll = (el: Element | Window) =>
  isEl(el)
    ? { scrollLeft: el.scrollLeft, scrollTop: el.scrollTop }
    : { scrollLeft: el.scrollX, scrollTop: el.scrollY };

function getParent(node: Node): Node {
  if (nodeName(node) === "html") return node;
  const res =
    (node as Element).assignedSlot ||
    node.parentNode ||
    (isShadow(node) && node.host) ||
    getDocEl(node);
  return isShadow(res) ? res.host : res;
}

function getContainingBlock(el: Element): HTMLElement | null {
  let cur: Node = getParent(el);
  while (isHtmlEl(cur) && !isLastNode(cur)) {
    if (isContainingBlock(cur)) return cur;
    if (isTopLayer(cur)) return null;
    cur = getParent(cur);
  }
  return null;
}

const getFrameEl = (win: Window): HTMLIFrameElement | null =>
  win.parent && Object.getPrototypeOf(win.parent)
    ? (win.frameElement as HTMLIFrameElement | null)
    : null;

function getNearestOverflow(node: Node): HTMLElement {
  const p = getParent(node);
  if (isLastNode(p))
    return node.ownerDocument
      ? node.ownerDocument.body
      : (node as Document).body;
  if (isHtmlEl(p) && isOverflowEl(p)) return p;
  return getNearestOverflow(p);
}

function getOverflowAncestors(
  node: Node,
  list: Array<Element | Window | VisualViewport> = [],
  traverseIframes = true,
): Array<Element | Window | VisualViewport> {
  const anc = getNearestOverflow(node);
  const isBody = anc === node.ownerDocument?.body;
  const win = getWin(anc);
  if (isBody) {
    const frame = getFrameEl(win);
    return list.concat(
      win,
      win.visualViewport || [],
      isOverflowEl(anc) ? anc : [],
      frame && traverseIframes ? getOverflowAncestors(frame) : [],
    );
  }
  return list.concat(anc, getOverflowAncestors(anc, [], traverseIframes));
}

// DOM platform (strategy="fixed", matching @floating-ui/dom 1.7.6)
function getCssDimensions(el: Element) {
  const css = cssOf(el);
  let width = parseFloat(css.width) || 0;
  let height = parseFloat(css.height) || 0;
  const ow = isHtmlEl(el) ? el.offsetWidth : width;
  const oh = isHtmlEl(el) ? el.offsetHeight : height;
  const fallback = Math.round(width) !== ow || Math.round(height) !== oh;
  if (fallback) {
    width = ow;
    height = oh;
  }
  return { width, height, $: fallback };
}

function getScale(el: Element): Coords {
  if (!isHtmlEl(el)) return coordsOf(1);
  const rect = el.getBoundingClientRect();
  const { width, height, $ } = getCssDimensions(el);
  let x = ($ ? Math.round(rect.width) : rect.width) / width;
  let y = ($ ? Math.round(rect.height) : rect.height) / height;
  if (!x || !Number.isFinite(x)) x = 1;
  if (!y || !Number.isFinite(y)) y = 1;
  return { x, y };
}

function getVisualOffsets(el: Element): Coords {
  const win = getWin(el);
  if (!isWebKit() || !win.visualViewport) return coordsOf(0);
  return { x: win.visualViewport.offsetLeft, y: win.visualViewport.offsetTop };
}

function getRect(
  el: Element,
  includeScale = false,
  isFixed = false,
  offsetParent?: Element | Window,
): ClientRect {
  const cr = el.getBoundingClientRect();
  let scale = coordsOf(1);
  if (includeScale) {
    if (offsetParent) {
      if (isEl(offsetParent)) scale = getScale(offsetParent);
    } else {
      scale = getScale(el);
    }
  }
  const addVis =
    Boolean(offsetParent) && isFixed && offsetParent === getWin(el);
  const vis = addVis ? getVisualOffsets(el) : coordsOf(0);
  let x = (cr.left + vis.x) / scale.x;
  let y = (cr.top + vis.y) / scale.y;
  let width = cr.width / scale.x;
  let height = cr.height / scale.y;

  const offsetWin =
    offsetParent && isEl(offsetParent) ? getWin(offsetParent) : offsetParent;
  let curWin = getWin(el);
  let frame = getFrameEl(curWin);
  while (frame && offsetParent && offsetWin !== curWin) {
    const fs = getScale(frame);
    const fr = frame.getBoundingClientRect();
    const css = cssOf(frame);
    x =
      x * fs.x +
      fr.left +
      (frame.clientLeft + parseFloat(css.paddingLeft)) * fs.x;
    y =
      y * fs.y + fr.top + (frame.clientTop + parseFloat(css.paddingTop)) * fs.y;
    width *= fs.x;
    height *= fs.y;
    curWin = getWin(frame);
    frame = getFrameEl(curWin);
  }
  return toClientRect({ width, height, x, y });
}

const getWindowScrollBarX = (el: Element) =>
  getRect(getDocEl(el)).left + getScroll(el).scrollLeft;

function getViewportRect(el: Element): Rect {
  const win = getWin(el);
  const html = getDocEl(el);
  const vv = win.visualViewport;
  let width = html.clientWidth;
  let height = html.clientHeight;
  let x = 0;
  let y = 0;
  if (vv) {
    width = vv.width;
    height = vv.height;
    x = vv.offsetLeft;
    y = vv.offsetTop;
  }
  const sbX = getWindowScrollBarX(html);
  if (sbX <= 0) {
    const doc = html.ownerDocument;
    const body = doc.body;
    const bs = cssOf(body);
    const margin =
      doc.compatMode === "CSS1Compat"
        ? parseFloat(bs.marginLeft) + parseFloat(bs.marginRight) || 0
        : 0;
    const diff = Math.abs(html.clientWidth - body.clientWidth - margin);
    if (diff <= SCROLLBAR_MAX) width -= diff;
  } else if (sbX <= SCROLLBAR_MAX) {
    width += sbX;
  }
  return { width, height, x, y };
}

function getInnerRect(el: Element): Rect {
  const cr = getRect(el, true, true);
  const scale = isHtmlEl(el) ? getScale(el) : coordsOf(1);
  return {
    width: el.clientWidth * scale.x,
    height: el.clientHeight * scale.y,
    x: (cr.left + el.clientLeft) * scale.x,
    y: (cr.top + el.clientTop) * scale.y,
  };
}

function hasFixedAncestor(el: Node, stop: Node): boolean {
  const p = getParent(el);
  if (p === stop || !isEl(p) || isLastNode(p)) return false;
  return cssOf(p).position === "fixed" || hasFixedAncestor(p, stop);
}

function getClippingAncestors(
  el: Element,
  cache: Map<Element, Element[]>,
): Element[] {
  const cached = cache.get(el);
  if (cached) return cached;
  let res = getOverflowAncestors(el, [], false).filter(
    (n): n is Element => isEl(n) && nodeName(n) !== "body",
  );
  let lastBlock: CSSStyleDeclaration | null = null;
  const fixed = cssOf(el).position === "fixed";
  let cur: Node = fixed ? getParent(el) : el;
  while (isEl(cur) && !isLastNode(cur)) {
    const css = cssOf(cur);
    const isBlock = isContainingBlock(cur);
    if (!isBlock && css.position === "fixed") lastBlock = null;
    const drop = fixed
      ? !isBlock && !lastBlock
      : (!isBlock &&
          css.position === "static" &&
          Boolean(lastBlock) &&
          (lastBlock!.position === "absolute" ||
            lastBlock!.position === "fixed")) ||
        (isOverflowEl(cur) && !isBlock && hasFixedAncestor(el, cur));
    if (drop) res = res.filter((a) => a !== cur);
    else lastBlock = css;
    cur = getParent(cur);
  }
  cache.set(el, res);
  return res;
}

function getClippingRect(
  el: Element,
  boundary: BoundarySpec,
  cache: Map<Element, Element[]>,
): Rect {
  const list: Array<Element | "viewport"> = [
    ...(boundary === "clippingAncestors"
      ? isTopLayer(el)
        ? []
        : getClippingAncestors(el, cache)
      : boundary),
    "viewport",
  ];
  const rectOf = (item: Element | "viewport") =>
    toClientRect(
      item === "viewport" ? getViewportRect(el) : getInnerRect(item),
    );
  const first = rectOf(list[0]!);
  let { top, right, bottom, left } = first;
  for (let i = 1; i < list.length; i++) {
    const r = rectOf(list[i]!);
    top = Math.max(r.top, top);
    right = Math.min(r.right, right);
    bottom = Math.min(r.bottom, bottom);
    left = Math.max(r.left, left);
  }
  return { width: right - left, height: bottom - top, x: left, y: top };
}

function getTrueOffsetParent(el: Element): Element | null {
  if (!isHtmlEl(el) || cssOf(el).position === "fixed") return null;
  let op = el.offsetParent;
  if (getDocEl(el) === op) op = op.ownerDocument.body;
  return op;
}

function getOffsetParent(el: Element): Element | Window {
  const win = getWin(el);
  if (isTopLayer(el)) return win;
  if (!isHtmlEl(el)) {
    let p: Node = getParent(el);
    while (p && !isLastNode(p)) {
      if (isEl(p) && cssOf(p).position !== "static") return p;
      p = getParent(p);
    }
    return win;
  }
  let op = getTrueOffsetParent(el);
  while (op && isTable(op) && cssOf(op).position === "static") {
    op = getTrueOffsetParent(op);
  }
  if (
    op &&
    isLastNode(op) &&
    cssOf(op).position === "static" &&
    !isContainingBlock(op)
  ) {
    return win;
  }
  return op || getContainingBlock(el) || win;
}

function toViewportRect(
  floating: HTMLElement,
  rect: Rect,
  op: Element | Window,
): Rect {
  const docEl = getDocEl(op);
  if (op === docEl || isTopLayer(floating) || !isHtmlEl(op)) return rect;
  const scroll =
    nodeName(op) !== "body" || isOverflowEl(docEl)
      ? getScroll(op)
      : { scrollLeft: 0, scrollTop: 0 };
  const opRect = getRect(op);
  const s = getScale(op);
  return {
    width: rect.width * s.x,
    height: rect.height * s.y,
    x: rect.x * s.x - scroll.scrollLeft * s.x + opRect.x + op.clientLeft,
    y: rect.y * s.y - scroll.scrollTop * s.y + opRect.y + op.clientTop,
  };
}

function getElementRects(refEl: Element, floating: HTMLElement) {
  const op = getOffsetParent(floating);
  const docEl = getDocEl(op);
  const rect = getRect(refEl, true, true, op);
  let scroll = { scrollLeft: 0, scrollTop: 0 };
  const offsets = coordsOf(0);
  if (isHtmlEl(op)) {
    if (nodeName(op) !== "body" || isOverflowEl(docEl)) scroll = getScroll(op);
    const opRect = getRect(op, true, true, op);
    offsets.x = opRect.x + op.clientLeft;
    offsets.y = opRect.y + op.clientTop;
  } else if (docEl) {
    offsets.x = getWindowScrollBarX(docEl);
  }
  const dims = getCssDimensions(floating);
  return {
    reference: {
      x: rect.left + scroll.scrollLeft - offsets.x,
      y: rect.top + scroll.scrollTop - offsets.y,
      width: rect.width,
      height: rect.height,
    },
    floating: { x: 0, y: 0, width: dims.width, height: dims.height },
  };
}

const isRTL = (el: Element) => cssOf(el).direction === "rtl";

// Floating UI core middlewares
interface MiddlewareData {
  offset?: Coords & { placement: FloatingPlacement };
  shift?: Coords & { enabled: { x: boolean; y: boolean } };
  flip?: {
    index?: number;
    overflows: Array<{ placement: FloatingPlacement; overflows: number[] }>;
  };
  arrow?: {
    x?: number;
    y?: number;
    centerOffset: number;
    alignmentOffset?: number;
  };
  hide?: { referenceHiddenOffsets?: SideObj; referenceHidden?: boolean };
  size?: Record<string, unknown>;
  transformOrigin?: { x: string; y: string };
}

interface MWState {
  x: number;
  y: number;
  initialPlacement: FloatingPlacement;
  placement: FloatingPlacement;
  middlewareData: MiddlewareData;
  rects: { reference: Rect; floating: Rect };
  elements: { reference: Element; floating: HTMLElement };
  cache: Map<Element, Element[]>;
}

interface MWReturn {
  x?: number;
  y?: number;
  data?: Record<string, unknown>;
  reset?: boolean | { placement?: FloatingPlacement; rects?: boolean };
}

interface Middleware {
  name: keyof MiddlewareData;
  options?: unknown;
  fn: (state: MWState) => MWReturn;
}

interface OverflowOpts {
  boundary?: BoundarySpec | undefined;
  elementContext?: "floating" | "reference";
  altBoundary?: boolean;
  padding?: Padding;
}

function computeCoordsFromPlacement(
  rects: { reference: Rect; floating: Rect },
  placement: FloatingPlacement,
  rtl: boolean,
): Coords {
  const sAxis = sideAxis(placement);
  const aAxis = alignAxis(placement);
  const len = axisLen(aAxis);
  const side = getSide(placement);
  const vert = sAxis === "y";
  const cx =
    rects.reference.x + rects.reference.width / 2 - rects.floating.width / 2;
  const cy =
    rects.reference.y + rects.reference.height / 2 - rects.floating.height / 2;
  const alignDelta = rects.reference[len] / 2 - rects.floating[len] / 2;
  const coords: Coords =
    side === "top"
      ? { x: cx, y: rects.reference.y - rects.floating.height }
      : side === "bottom"
        ? { x: cx, y: rects.reference.y + rects.reference.height }
        : side === "right"
          ? { x: rects.reference.x + rects.reference.width, y: cy }
          : { x: rects.reference.x - rects.floating.width, y: cy };
  const align = getAlign(placement);
  if (align === "start") coords[aAxis] -= alignDelta * (rtl && vert ? -1 : 1);
  else if (align === "end")
    coords[aAxis] += alignDelta * (rtl && vert ? -1 : 1);
  return coords;
}

function detectOverflow(state: MWState, opts: OverflowOpts = {}): SideObj {
  const { x, y, rects, elements, cache } = state;
  const {
    boundary = "clippingAncestors",
    elementContext = "floating",
    altBoundary = false,
    padding = 0,
  } = opts;
  const pad = padObj(padding);
  const altCtx = elementContext === "floating" ? "reference" : "floating";
  const target = elements[altBoundary ? altCtx : elementContext];
  const clipRect = toClientRect(getClippingRect(target, boundary, cache));
  const rect =
    elementContext === "floating"
      ? { x, y, width: rects.floating.width, height: rects.floating.height }
      : rects.reference;
  const op = getOffsetParent(elements.floating);
  const scale = isEl(op) ? getScale(op) : { x: 1, y: 1 };
  const elRect = toClientRect(toViewportRect(elements.floating, rect, op));
  return {
    top: (clipRect.top - elRect.top + pad.top) / scale.y,
    bottom: (elRect.bottom - clipRect.bottom + pad.bottom) / scale.y,
    left: (clipRect.left - elRect.left + pad.left) / scale.x,
    right: (elRect.right - clipRect.right + pad.right) / scale.x,
  };
}

function computePosition(
  reference: Element,
  floating: HTMLElement,
  placement: FloatingPlacement,
  middleware: Array<Middleware | false | null | undefined>,
) {
  const cache = new Map<Element, Element[]>();
  const rtl = isRTL(floating);
  let rects = getElementRects(reference, floating);
  let { x, y } = computeCoordsFromPlacement(rects, placement, rtl);
  let curPlacement = placement;
  let resets = 0;
  const middlewareData: MiddlewareData = {};

  for (let i = 0; i < middleware.length; i++) {
    const mw = middleware[i];
    if (!mw) continue;
    const res = mw.fn({
      x,
      y,
      initialPlacement: placement,
      placement: curPlacement,
      middlewareData,
      rects,
      elements: { reference, floating },
      cache,
    });
    if (res.x != null) x = res.x;
    if (res.y != null) y = res.y;
    if (res.data) {
      middlewareData[mw.name] = {
        ...middlewareData[mw.name],
        ...res.data,
      } as never;
    }
    if (res.reset && resets < MAX_RESET_COUNT) {
      resets++;
      if (typeof res.reset === "object") {
        if (res.reset.placement) curPlacement = res.reset.placement;
        if (res.reset.rects) rects = getElementRects(reference, floating);
        ({ x, y } = computeCoordsFromPlacement(rects, curPlacement, rtl));
      }
      i = -1;
    }
  }
  return {
    x,
    y,
    placement: curPlacement,
    strategy: "fixed" as const,
    middlewareData,
  };
}

function offsetMiddleware(opts: {
  mainAxis: number;
  alignmentAxis: number;
}): Middleware {
  return {
    name: "offset",
    options: opts,
    fn(state) {
      const { x, y, placement, middlewareData, elements } = state;
      if (
        placement === middlewareData.offset?.placement &&
        middlewareData.arrow?.alignmentOffset
      ) {
        return {};
      }
      const rtl = isRTL(elements.floating);
      const side = getSide(placement);
      const align = getAlign(placement);
      const vert = sideAxis(placement) === "y";
      const mainMul = ORIGIN_SIDES.has(side) ? -1 : 1;
      const crossMul = rtl && vert ? -1 : 1;
      const cross = align
        ? align === "end"
          ? -opts.alignmentAxis
          : opts.alignmentAxis
        : 0;
      const diff = vert
        ? { x: cross * crossMul, y: opts.mainAxis * mainMul }
        : { x: opts.mainAxis * mainMul, y: cross * crossMul };
      return { x: x + diff.x, y: y + diff.y, data: { ...diff, placement } };
    },
  };
}

function shiftMiddleware(opts: OverflowOpts & { limit: boolean }): Middleware {
  return {
    name: "shift",
    options: opts,
    fn(state) {
      const { x, y, placement, rects, middlewareData } = state;
      const ov = detectOverflow(state, opts);
      const crossAxis = sideAxis(getSide(placement));
      const mainAxis = oppAxis(crossAxis);
      const coords = { x, y };
      const minSide = mainAxis === "y" ? "top" : "left";
      const maxSide = mainAxis === "y" ? "bottom" : "right";
      let mainVal = clamp(
        coords[mainAxis] + ov[minSide],
        coords[mainAxis],
        coords[mainAxis] - ov[maxSide],
      );
      let crossVal = coords[crossAxis];
      if (opts.limit) {
        const mLen = axisLen(mainAxis);
        mainVal = clamp(
          rects.reference[mainAxis] - rects.floating[mLen],
          mainVal,
          rects.reference[mainAxis] + rects.reference[mLen],
        );
        const cLen = axisLen(crossAxis);
        const orig = ORIGIN_SIDES.has(getSide(placement));
        const off = middlewareData.offset?.[crossAxis] || 0;
        crossVal = clamp(
          rects.reference[crossAxis] - rects.floating[cLen] + (orig ? off : 0),
          crossVal,
          rects.reference[crossAxis] + rects.reference[cLen] + (orig ? 0 : off),
        );
      }
      const next = { [mainAxis]: mainVal, [crossAxis]: crossVal } as Coords;
      return {
        ...next,
        data: {
          x: next.x - x,
          y: next.y - y,
          enabled: { [mainAxis]: true, [crossAxis]: false } as {
            x: boolean;
            y: boolean;
          },
        },
      };
    },
  };
}

function flipMiddleware(opts: OverflowOpts): Middleware {
  return {
    name: "flip",
    options: opts,
    fn(state) {
      const { placement, middlewareData, rects, initialPlacement, elements } =
        state;
      if (middlewareData.arrow?.alignmentOffset) return {};
      const side = getSide(placement);
      const isBase = getSide(initialPlacement) === initialPlacement;
      const rtl = isRTL(elements.floating);
      const fallbacks = isBase
        ? [oppPlacement(initialPlacement)]
        : getExpandedPlacements(initialPlacement);
      const all = [initialPlacement, ...fallbacks];
      const ov = detectOverflow(state, opts);
      const [a0, a1] = getAlignmentSides(placement, rects, rtl);
      const overflows = [ov[side], ov[a0], ov[a1]];
      const data = [
        ...(middlewareData.flip?.overflows || []),
        { placement, overflows },
      ];

      if (!overflows.every((v) => v <= 0)) {
        const nextIdx = (middlewareData.flip?.index || 0) + 1;
        const nextPl = all[nextIdx];
        if (nextPl) {
          return {
            data: { index: nextIdx, overflows: data },
            reset: { placement: nextPl },
          };
        }
        let best = data
          .filter((d) => d.overflows[0]! <= 0)
          .sort((a, b) => a.overflows[1]! - b.overflows[1]!)[0]?.placement;
        if (!best) {
          best = data
            .map(
              (d) =>
                [
                  d.placement,
                  d.overflows.filter((v) => v > 0).reduce((s, v) => s + v, 0),
                ] as const,
            )
            .sort((a, b) => a[1] - b[1])[0]?.[0];
        }
        if (best && placement !== best) return { reset: { placement: best } };
      }
      return {};
    },
  };
}

function sizeMiddleware(
  opts: OverflowOpts & {
    apply: (args: {
      elements: { reference: Element; floating: HTMLElement };
      rects: { reference: Rect; floating: Rect };
      availableWidth: number;
      availableHeight: number;
    }) => void;
  },
): Middleware {
  return {
    name: "size",
    options: opts,
    fn(state) {
      const { placement, rects, elements } = state;
      const ov = detectOverflow(state, opts);
      const side = getSide(placement);
      const align = getAlign(placement);
      const isY = sideAxis(placement) === "y";
      const { width, height } = rects.floating;

      const heightSide: Side =
        side === "top" || side === "bottom"
          ? side
          : align === "end"
            ? "top"
            : "bottom";
      const widthSide: Side =
        side === "top" || side === "bottom"
          ? align === (isRTL(elements.floating) ? "start" : "end")
            ? "left"
            : "right"
          : side;

      const maxH = height - ov.top - ov.bottom;
      const maxW = width - ov.left - ov.right;
      let availH = Math.min(height - ov[heightSide], maxH);
      let availW = Math.min(width - ov[widthSide], maxW);
      const shiftData = state.middlewareData.shift;
      if (shiftData?.enabled.x) availW = maxW;
      if (shiftData?.enabled.y) availH = maxH;
      if (!shiftData && !align) {
        const xMin = Math.max(ov.left, 0);
        const xMax = Math.max(ov.right, 0);
        const yMin = Math.max(ov.top, 0);
        const yMax = Math.max(ov.bottom, 0);
        if (isY) {
          availW =
            width -
            2 * (xMin || xMax ? xMin + xMax : Math.max(ov.left, ov.right));
        } else {
          availH =
            height -
            2 * (yMin || yMax ? yMin + yMax : Math.max(ov.top, ov.bottom));
        }
      }
      opts.apply({
        elements,
        rects,
        availableWidth: availW,
        availableHeight: availH,
      });
      const next = getCssDimensions(elements.floating);
      if (width !== next.width || height !== next.height)
        return { reset: { rects: true } };
      return {};
    },
  };
}

function arrowMiddleware(opts: {
  element: HTMLElement;
  padding: Padding;
}): Middleware {
  return {
    name: "arrow",
    options: opts,
    fn(state) {
      const { x, y, placement, rects, elements, middlewareData } = state;
      const pad = padObj(opts.padding);
      const coords = { x, y };
      const axis = alignAxis(placement);
      const len = axisLen(axis);
      const arrowDims = getCssDimensions(opts.element);
      const isY = axis === "y";
      const clientProp = isY ? "clientHeight" : "clientWidth";
      const endDiff =
        rects.reference[len] +
        rects.reference[axis] -
        coords[axis] -
        rects.floating[len];
      const startDiff = coords[axis] - rects.reference[axis];
      const op = getOffsetParent(opts.element);
      let clientSize = op && isEl(op) ? op[clientProp] : 0;
      if (!clientSize)
        clientSize = elements.floating[clientProp] || rects.floating[len];
      const maxPad = clientSize / 2 - arrowDims[len] / 2 - 1;
      const minP = Math.min(pad[isY ? "top" : "left"], maxPad);
      const maxP = Math.min(pad[isY ? "bottom" : "right"], maxPad);
      const minB = minP;
      const maxB = clientSize - arrowDims[len] - maxP;
      const center =
        clientSize / 2 - arrowDims[len] / 2 + endDiff / 2 - startDiff / 2;
      const val = clamp(minB, center, maxB);
      const shouldAdd =
        !middlewareData.arrow &&
        getAlign(placement) != null &&
        center !== val &&
        rects.reference[len] / 2 -
          (center < minB ? minP : maxP) -
          arrowDims[len] / 2 <
          0;
      const alignmentOffset = shouldAdd
        ? center < minB
          ? center - minB
          : center - maxB
        : 0;
      return {
        [axis]: coords[axis] + alignmentOffset,
        data: {
          [axis]: val,
          centerOffset: center - val - alignmentOffset,
          ...(shouldAdd ? { alignmentOffset } : {}),
        },
        reset: shouldAdd,
      };
    },
  };
}

function hideMiddleware(opts: OverflowOpts): Middleware {
  return {
    name: "hide",
    options: opts,
    fn(state) {
      const ov = detectOverflow(state, {
        ...opts,
        elementContext: "reference",
      });
      const offsets: SideObj = {
        top: ov.top - state.rects.reference.height,
        right: ov.right - state.rects.reference.width,
        bottom: ov.bottom - state.rects.reference.height,
        left: ov.left - state.rects.reference.width,
      };
      return {
        data: {
          referenceHiddenOffsets: offsets,
          referenceHidden: SIDES.some((s) => offsets[s] >= 0),
        },
      };
    },
  };
}

// autoUpdate + observeMove + useFloating
const rectsEq = (a: Rect, b: Rect) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function observeMove(el: Element, onMove: () => void): () => void {
  let io: IntersectionObserver | null = null;
  let tid: ReturnType<typeof setTimeout> | undefined;
  const root = getDocEl(el);
  const cleanup = () => {
    clearTimeout(tid);
    io?.disconnect();
    io = null;
  };
  function refresh(skip = false, threshold = 1) {
    cleanup();
    const r = el.getBoundingClientRect();
    if (!skip) onMove();
    if (!r.width || !r.height) return;
    const margin = `${-Math.floor(r.top)}px ${-Math.floor(root.clientWidth - (r.left + r.width))}px ${-Math.floor(root.clientHeight - (r.top + r.height))}px ${-Math.floor(r.left)}px`;
    const opts: IntersectionObserverInit = {
      rootMargin: margin,
      threshold: clamp(0, threshold, 1) || 1,
    };
    let first = true;
    const cb: IntersectionObserverCallback = (entries) => {
      const ratio = entries[0]!.intersectionRatio;
      if (ratio !== threshold) {
        if (!first) return refresh();
        if (!ratio) tid = setTimeout(() => refresh(false, 1e-7), 1000);
        else refresh(false, ratio);
      }
      if (ratio === 1 && !rectsEq(r, el.getBoundingClientRect())) refresh();
      first = false;
    };
    try {
      io = new IntersectionObserver(cb, { ...opts, root: root.ownerDocument });
    } catch {
      io = new IntersectionObserver(cb, opts);
    }
    io.observe(el);
  }
  refresh(true);
  return cleanup;
}

function autoUpdate(
  refEl: Element,
  floating: HTMLElement,
  update: () => void,
  animationFrame: boolean,
): () => void {
  const ancestors = [
    ...getOverflowAncestors(refEl),
    ...getOverflowAncestors(floating),
  ];
  for (const a of ancestors) {
    a.addEventListener("scroll", update, { passive: true });
    a.addEventListener("resize", update);
  }
  const cleanupIo =
    typeof IntersectionObserver === "function"
      ? observeMove(refEl, update)
      : null;
  let reobserveRaf = -1;
  let ro: ResizeObserver | null = null;
  const win = getWin(floating);
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(([entry]) => {
      if (entry && entry.target === refEl && ro) {
        ro.unobserve(floating);
        if (reobserveRaf !== -1) win.cancelAnimationFrame?.(reobserveRaf);
        reobserveRaf = win.requestAnimationFrame(() => {
          reobserveRaf = -1;
          ro?.observe(floating);
        });
      }
      update();
    });
    if (!animationFrame) ro.observe(refEl);
    ro.observe(floating);
  }
  let rafId = 0;
  let prev = animationFrame ? getRect(refEl) : null;
  function loop() {
    const next = getRect(refEl);
    if (prev && !rectsEq(prev, next)) update();
    prev = next;
    rafId = win.requestAnimationFrame(loop);
  }
  if (animationFrame) loop();
  update();
  return () => {
    for (const a of ancestors) {
      a.removeEventListener("scroll", update);
      a.removeEventListener("resize", update);
    }
    cleanupIo?.();
    if (reobserveRaf !== -1) win.cancelAnimationFrame?.(reobserveRaf);
    ro?.disconnect();
    ro = null;
    if (animationFrame) win.cancelAnimationFrame?.(rafId);
  };
}

function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === "function" && a.toString() === b.toString()) return true;
  if (a && b && typeof a === "object") {
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = a.length; i-- !== 0;)
        if (!deepEqual(a[i], b[i])) return false;
      return true;
    }
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (let i = keys.length; i-- !== 0;) {
      if (!Object.prototype.hasOwnProperty.call(b, keys[i]!)) return false;
    }
    for (let i = keys.length; i-- !== 0;) {
      const k = keys[i]!;
      if (k === "_owner" && a.$$typeof) continue;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return a !== a && b !== b;
}

const getDPR = (el: Element) =>
  typeof window === "undefined"
    ? 1
    : (el.ownerDocument.defaultView || window).devicePixelRatio || 1;
const roundByDPR = (el: Element, v: number) => {
  const dpr = getDPR(el);
  return Math.round(v * dpr) / dpr;
};

function useFloating(opts: {
  placement: FloatingPlacement;
  reference: Element | null;
  middleware: Array<Middleware | false | null | undefined>;
  animationFrame: boolean;
}) {
  const { placement, reference, middleware, animationFrame } = opts;
  const [data, setData] = React.useState<{
    x: number;
    y: number;
    strategy: "fixed";
    placement: FloatingPlacement;
    middlewareData: MiddlewareData;
    isPositioned: boolean;
  }>({
    x: 0,
    y: 0,
    strategy: "fixed",
    placement,
    middlewareData: {},
    isPositioned: false,
  });

  const [latestMw, setLatestMw] = React.useState(middleware);
  if (!deepEqual(latestMw, middleware)) setLatestMw(middleware);

  const [floatingEl, setFloatingEl] = React.useState<HTMLElement | null>(null);
  const refRef = React.useRef<Element | null>(null);
  const floatRef = React.useRef<HTMLElement | null>(null);
  const dataRef = React.useRef(data);
  const mountedRef = React.useRef(false);
  const animFrameRef = React.useRef(animationFrame);
  useIsomorphicLayoutEffect(() => {
    animFrameRef.current = animationFrame;
  });

  const setFloating = React.useCallback((node: HTMLElement | null) => {
    if (node !== floatRef.current) {
      floatRef.current = node;
      setFloatingEl(node);
    }
  }, []);

  const update = React.useCallback(() => {
    if (!refRef.current || !floatRef.current) return;
    const next = computePosition(
      refRef.current,
      floatRef.current,
      placement,
      latestMw,
    );
    Promise.resolve(next).then((resolved) => {
      const full = { ...resolved, isPositioned: true };
      if (mountedRef.current && !deepEqual(dataRef.current, full)) {
        dataRef.current = full;
        ReactDOM.flushSync(() => setData(full));
      }
    });
  }, [latestMw, placement]);

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (reference) refRef.current = reference;
    if (floatingEl) floatRef.current = floatingEl;
    if (reference && floatingEl) {
      return autoUpdate(reference, floatingEl, update, animFrameRef.current);
    }
  }, [reference, floatingEl, update]);

  const floatingStyles = React.useMemo<React.CSSProperties>(() => {
    const base: React.CSSProperties = { position: "fixed", left: 0, top: 0 };
    if (!floatingEl) return base;
    const x = roundByDPR(floatingEl, data.x);
    const y = roundByDPR(floatingEl, data.y);
    return {
      ...base,
      transform: `translate(${x}px, ${y}px)`,
      ...(getDPR(floatingEl) >= 1.5 ? { willChange: "transform" } : {}),
    };
  }, [floatingEl, data.x, data.y]);

  return { ...data, setFloating, floatingStyles };
}

// -----------------------------------------------------------------------------
// Popper (matching @radix-ui/react-popper 1.3.3)
// -----------------------------------------------------------------------------

const POPPER_NAME = "Popper";
const [createPopperContext, createPopperScope] =
  createContextScope(POPPER_NAME);

interface PopperContextValue {
  anchor: Element | null;
  onAnchorChange: (anchor: Element | null) => void;
  placementState: FloatingPlacement | undefined;
  setPlacementState: React.Dispatch<
    React.SetStateAction<FloatingPlacement | undefined>
  >;
}

const [PopperProvider, usePopperContext] =
  createPopperContext<PopperContextValue>(POPPER_NAME);

const Popper: React.FC<
  ScopedProps<{ children?: React.ReactNode }, "__scopePopper">
> = ({ __scopePopper, children }) => {
  const [anchor, setAnchor] = React.useState<Element | null>(null);
  const [placementState, setPlacementState] = React.useState<
    FloatingPlacement | undefined
  >(undefined);
  const value = React.useMemo<PopperContextValue>(
    () => ({
      anchor,
      onAnchorChange: setAnchor,
      placementState,
      setPlacementState,
    }),
    [anchor, placementState],
  );
  return (
    <PopperProvider scope={__scopePopper} value={value}>
      {children}
    </PopperProvider>
  );
};
Popper.displayName = POPPER_NAME;

function splitPlacement(p: FloatingPlacement): [Side, Align] {
  const [s, a = "center"] = p.split("-");
  return [s as Side, a as Align];
}

const PopperAnchor = React.forwardRef<
  HTMLDivElement,
  ScopedProps<
    React.ComponentPropsWithoutRef<typeof Primitive.div>,
    "__scopePopper"
  >
>(({ __scopePopper, ...rest }, ref) => {
  const ctx = usePopperContext("PopperAnchor", __scopePopper);
  const onAnchorChange = ctx.onAnchorChange;
  const cbRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      if (node) onAnchorChange(node);
    },
    [onAnchorChange],
  );
  const composed = useComposedRefs(ref, cbRef);
  const sa = ctx.placementState && splitPlacement(ctx.placementState);
  return (
    <Primitive.div
      data-radix-popper-side={sa?.[0]}
      data-radix-popper-align={sa?.[1]}
      {...rest}
      ref={composed}
    />
  );
});
PopperAnchor.displayName = "PopperAnchor";

interface PopperContentContextValue {
  placedSide: Side;
  onArrowChange: (arrow: HTMLSpanElement | null) => void;
  arrowX?: number | undefined;
  arrowY?: number | undefined;
  shouldHideArrow: boolean;
}

const [PopperContentProvider, usePopperContentContext] =
  createPopperContext<PopperContentContextValue>("PopperContent");

interface PopperContentProps extends React.ComponentPropsWithoutRef<
  typeof Primitive.div
> {
  side?: Side;
  sideOffset?: number;
  align?: Align;
  alignOffset?: number;
  arrowPadding?: number;
  avoidCollisions?: boolean;
  collisionBoundary?: Boundary | Boundary[];
  collisionPadding?: number | Partial<Record<Side, number>>;
  sticky?: "partial" | "always";
  hideWhenDetached?: boolean;
  updatePositionStrategy?: "optimized" | "always";
}

function transformOriginMiddleware(opts: {
  arrowWidth: number;
  arrowHeight: number;
}): Middleware {
  return {
    name: "transformOrigin",
    options: opts,
    fn({ placement, rects, middlewareData }) {
      const hidden = middlewareData.arrow?.centerOffset !== 0;
      const aw = hidden ? 0 : opts.arrowWidth;
      const ah = hidden ? 0 : opts.arrowHeight;
      const [side, align] = splitPlacement(placement);
      const noArrow = { start: "0%", center: "50%", end: "100%" }[align];
      const ax = (middlewareData.arrow?.x ?? 0) + aw / 2;
      const ay = (middlewareData.arrow?.y ?? 0) + ah / 2;
      let x = "";
      let y = "";
      if (side === "bottom") {
        x = hidden ? noArrow : `${ax}px`;
        y = `${-ah}px`;
      } else if (side === "top") {
        x = hidden ? noArrow : `${ax}px`;
        y = `${rects.floating.height + ah}px`;
      } else if (side === "right") {
        x = `${-ah}px`;
        y = hidden ? noArrow : `${ay}px`;
      } else {
        x = `${rects.floating.width + ah}px`;
        y = hidden ? noArrow : `${ay}px`;
      }
      return { data: { x, y } };
    },
  };
}

const PopperContent = React.forwardRef<
  HTMLDivElement,
  ScopedProps<PopperContentProps, "__scopePopper">
>((props, ref) => {
  const {
    __scopePopper,
    side = "bottom",
    sideOffset = 0,
    align = "center",
    alignOffset = 0,
    arrowPadding = 0,
    avoidCollisions = true,
    collisionBoundary = [],
    collisionPadding: collisionPaddingProp = 0,
    sticky = "partial",
    hideWhenDetached = false,
    updatePositionStrategy = "optimized",
    ...rest
  } = props;
  const ctx = usePopperContext("PopperContent", __scopePopper);
  const [content, setContent] = React.useState<HTMLDivElement | null>(null);
  const composed = useComposedRefs(ref, setContent);
  const [arrow, setArrow] = React.useState<HTMLSpanElement | null>(null);
  const arrowSize = useSize(arrow);
  const arrowWidth = arrowSize?.width ?? 0;
  const arrowHeight = arrowSize?.height ?? 0;

  const desired = (side +
    (align !== "center" ? `-${align}` : "")) as FloatingPlacement;
  const collisionPadding =
    typeof collisionPaddingProp === "number"
      ? collisionPaddingProp
      : { top: 0, right: 0, bottom: 0, left: 0, ...collisionPaddingProp };
  const boundary = Array.isArray(collisionBoundary)
    ? collisionBoundary
    : [collisionBoundary];
  const hasExplicit = boundary.length > 0;
  const ovOpts: OverflowOpts = {
    padding: collisionPadding,
    boundary: boundary.filter((v): v is Element => v !== null),
    altBoundary: hasExplicit,
  };

  const {
    setFloating,
    floatingStyles,
    placement,
    isPositioned,
    middlewareData,
  } = useFloating({
    placement: desired,
    reference: ctx.anchor,
    animationFrame: updatePositionStrategy === "always",
    middleware: [
      offsetMiddleware({
        mainAxis: sideOffset + arrowHeight,
        alignmentAxis: alignOffset,
      }),
      avoidCollisions &&
        shiftMiddleware({ ...ovOpts, limit: sticky === "partial" }),
      avoidCollisions && flipMiddleware(ovOpts),
      sizeMiddleware({
        ...ovOpts,
        apply: ({ elements, rects, availableWidth, availableHeight }) => {
          const s = elements.floating.style;
          s.setProperty(
            "--radix-popper-available-width",
            `${availableWidth}px`,
          );
          s.setProperty(
            "--radix-popper-available-height",
            `${availableHeight}px`,
          );
          s.setProperty(
            "--radix-popper-anchor-width",
            `${rects.reference.width}px`,
          );
          s.setProperty(
            "--radix-popper-anchor-height",
            `${rects.reference.height}px`,
          );
        },
      }),
      arrow && arrowMiddleware({ element: arrow, padding: arrowPadding }),
      transformOriginMiddleware({ arrowWidth, arrowHeight }),
      hideWhenDetached &&
        hideMiddleware({
          ...ovOpts,
          boundary: hasExplicit ? ovOpts.boundary : undefined,
        }),
    ],
  });

  const setPlacementState = ctx.setPlacementState;
  useIsomorphicLayoutEffect(() => {
    setPlacementState(placement);
    return () => setPlacementState(undefined);
  }, [placement, setPlacementState]);

  const [placedSide, placedAlign] = splitPlacement(placement);
  const [contentZIndex, setContentZIndex] = React.useState<string>();
  useIsomorphicLayoutEffect(() => {
    if (content) setContentZIndex(window.getComputedStyle(content).zIndex);
  }, [content]);

  const arrowX = middlewareData.arrow?.x;
  const arrowY = middlewareData.arrow?.y;
  const shouldHideArrow = middlewareData.arrow?.centerOffset !== 0;
  const contentContextValue = React.useMemo<PopperContentContextValue>(
    () => ({
      placedSide,
      onArrowChange: setArrow,
      arrowX,
      arrowY,
      shouldHideArrow,
    }),
    [placedSide, arrowX, arrowY, shouldHideArrow],
  );

  return (
    <div
      ref={setFloating}
      data-radix-popper-content-wrapper=""
      style={{
        ...floatingStyles,
        transform: isPositioned
          ? floatingStyles.transform
          : "translate(0, -200%)",
        minWidth: "max-content",
        zIndex: contentZIndex,
        ["--radix-popper-transform-origin" as string]: [
          middlewareData.transformOrigin?.x,
          middlewareData.transformOrigin?.y,
        ].join(" "),
        ...(middlewareData.hide?.referenceHidden
          ? { visibility: "hidden" as const, pointerEvents: "none" as const }
          : {}),
      }}
      dir={props.dir}
    >
      <PopperContentProvider scope={__scopePopper} value={contentContextValue}>
        <Primitive.div
          data-side={placedSide}
          data-align={placedAlign}
          {...rest}
          ref={composed}
          style={{
            ...rest.style,
            animation: !isPositioned ? "none" : undefined,
          }}
        />
      </PopperContentProvider>
    </div>
  );
});
PopperContent.displayName = "PopperContent";

const PopperArrow = React.forwardRef<
  SVGSVGElement,
  ScopedProps<ArrowProps, "__scopePopper">
>(({ __scopePopper, ...rest }, ref) => {
  const { placedSide, onArrowChange, arrowX, arrowY, shouldHideArrow } =
    usePopperContentContext("PopperArrow", __scopePopper);
  return (
    <span
      ref={onArrowChange}
      style={{
        position: "absolute",
        left: arrowX,
        top: arrowY,
        [OPPOSITE_SIDE[placedSide]]: 0,
        transformOrigin: {
          top: "",
          right: "0 0",
          bottom: "center 0",
          left: "100% 0",
        }[placedSide],
        transform: {
          top: "translateY(100%)",
          right: "translateY(50%) rotate(90deg) translateX(-50%)",
          bottom: "rotate(180deg)",
          left: "translateY(50%) rotate(-90deg) translateX(50%)",
        }[placedSide],
        visibility: shouldHideArrow ? "hidden" : undefined,
      }}
    >
      <ArrowPrimitive
        {...rest}
        ref={ref}
        style={{ ...rest.style, display: "block" }}
      />
    </span>
  );
});
PopperArrow.displayName = "PopperArrow";

// -----------------------------------------------------------------------------
// Tooltip (matching @radix-ui/react-tooltip 1.2.12)
// -----------------------------------------------------------------------------

const [createTooltipContext, createTooltipScope] = createContextScope(
  "Tooltip",
  createPopperScope,
);
const usePopperScope = createPopperScope();
const TOOLTIP_OPEN = "tooltip.open";

interface TooltipProviderContextValue {
  getIsOpenDelayed(): boolean;
  delayDuration: number;
  onOpen(): void;
  onClose(): void;
  onPointerInTransitChange(inTransit: boolean): void;
  getIsPointerInTransit(): boolean;
  disableHoverableContent: boolean;
}

const [TooltipProviderContextProvider, useTooltipProviderContext] =
  createTooltipContext<TooltipProviderContextValue>("TooltipProvider");

export interface TooltipProviderProps {
  children: React.ReactNode;
  delayDuration?: number;
  skipDelayDuration?: number;
  disableHoverableContent?: boolean;
}

const TooltipProvider: React.FC<TooltipProviderProps> = (
  props: ScopedProps<TooltipProviderProps, "__scopeTooltip">,
) => {
  const {
    __scopeTooltip,
    delayDuration = 700,
    skipDelayDuration = 300,
    disableHoverableContent = false,
    children,
  } = props;
  const isOpenDelayedRef = React.useRef(true);
  const isPointerInTransitRef = React.useRef(false);
  const skipDelayTimerRef = React.useRef(0);

  React.useEffect(
    () => () => window.clearTimeout(skipDelayTimerRef.current),
    [],
  );

  const getIsOpenDelayed = React.useCallback(
    () => isOpenDelayedRef.current,
    [],
  );
  const getIsPointerInTransit = React.useCallback(
    () => isPointerInTransitRef.current,
    [],
  );
  const onOpen = React.useCallback(() => {
    if (skipDelayDuration <= 0) return;
    window.clearTimeout(skipDelayTimerRef.current);
    isOpenDelayedRef.current = false;
  }, [skipDelayDuration]);
  const onClose = React.useCallback(() => {
    if (skipDelayDuration <= 0) return;
    window.clearTimeout(skipDelayTimerRef.current);
    skipDelayTimerRef.current = window.setTimeout(
      () => (isOpenDelayedRef.current = true),
      skipDelayDuration,
    );
  }, [skipDelayDuration]);
  const onPointerInTransitChange = React.useCallback((inTransit: boolean) => {
    isPointerInTransitRef.current = inTransit;
  }, []);

  const value = React.useMemo<TooltipProviderContextValue>(
    () => ({
      getIsOpenDelayed,
      delayDuration,
      onOpen,
      onClose,
      getIsPointerInTransit,
      onPointerInTransitChange,
      disableHoverableContent,
    }),
    [
      getIsOpenDelayed,
      delayDuration,
      onOpen,
      onClose,
      getIsPointerInTransit,
      onPointerInTransitChange,
      disableHoverableContent,
    ],
  );

  return (
    <TooltipProviderContextProvider scope={__scopeTooltip} value={value}>
      {children}
    </TooltipProviderContextProvider>
  );
};
TooltipProvider.displayName = "TooltipProvider";

interface TooltipContextValue {
  contentId: string;
  open: boolean;
  stateAttribute: "closed" | "delayed-open" | "instant-open";
  trigger: HTMLButtonElement | null;
  onTriggerChange(trigger: HTMLButtonElement | null): void;
  onTriggerEnter(): void;
  onTriggerLeave(): void;
  onOpen(): void;
  onClose(): void;
  disableHoverableContent: boolean;
}

const [TooltipContextProvider, useTooltipContext] =
  createTooltipContext<TooltipContextValue>("Tooltip");

export interface TooltipProps {
  children?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  delayDuration?: number;
  disableHoverableContent?: boolean;
}

const Tooltip: React.FC<TooltipProps> = (
  props: ScopedProps<TooltipProps, "__scopeTooltip">,
) => {
  const {
    __scopeTooltip,
    children,
    open: openProp,
    defaultOpen,
    onOpenChange,
    disableHoverableContent: disableHoverableProp,
    delayDuration: delayProp,
  } = props;
  const providerCtx = useTooltipProviderContext("Tooltip", __scopeTooltip);
  const popperScope = usePopperScope(__scopeTooltip);
  const [trigger, setTrigger] = React.useState<HTMLButtonElement | null>(null);
  const contentId = useId();
  const openTimerRef = React.useRef(0);
  const disableHoverableContent =
    disableHoverableProp ?? providerCtx.disableHoverableContent;
  const delayDuration = delayProp ?? providerCtx.delayDuration;
  const [delayedState, setDelayedState] = React.useState({
    pending: false,
    active: false,
  });

  const [open, setOpen] = useControllableState({
    prop: openProp,
    defaultProp: defaultOpen ?? false,
    onChange: (nextOpen) => {
      if (nextOpen) {
        providerCtx.onOpen();
        document.dispatchEvent(new CustomEvent(TOOLTIP_OPEN));
      } else {
        providerCtx.onClose();
      }
      onOpenChange?.(nextOpen);
    },
    caller: "Tooltip",
  });

  const openRef = React.useRef(open);
  useIsomorphicLayoutEffect(() => {
    openRef.current = open;
    if (!open) {
      setDelayedState((s) =>
        s.active === s.pending ? s : { ...s, active: s.pending },
      );
    }
  }, [open]);

  const stateAttribute: "closed" | "delayed-open" | "instant-open" = open
    ? delayedState.active
      ? "delayed-open"
      : "instant-open"
    : "closed";

  const handleOpen = React.useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = 0;
    setDelayedState((s) =>
      openRef.current
        ? { ...s, pending: false }
        : { pending: false, active: false },
    );
    setOpen(true);
  }, [setOpen]);

  const handleClose = React.useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = 0;
    setOpen(false);
  }, [setOpen]);

  const handleDelayedOpen = React.useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      setDelayedState((s) =>
        openRef.current
          ? { ...s, pending: true }
          : { pending: true, active: true },
      );
      setOpen(true);
      openTimerRef.current = 0;
    }, delayDuration);
  }, [delayDuration, setOpen]);

  React.useEffect(
    () => () => {
      if (openTimerRef.current) {
        window.clearTimeout(openTimerRef.current);
        openTimerRef.current = 0;
      }
    },
    [],
  );

  const { getIsOpenDelayed } = providerCtx;
  const onTriggerEnter = React.useCallback(() => {
    if (getIsOpenDelayed()) handleDelayedOpen();
    else handleOpen();
  }, [getIsOpenDelayed, handleDelayedOpen, handleOpen]);

  const onTriggerLeave = React.useCallback(() => {
    if (disableHoverableContent) {
      handleClose();
    } else {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = 0;
    }
  }, [handleClose, disableHoverableContent]);

  const value = React.useMemo<TooltipContextValue>(
    () => ({
      contentId,
      open,
      stateAttribute,
      trigger,
      onTriggerChange: setTrigger,
      onTriggerEnter,
      onTriggerLeave,
      onOpen: handleOpen,
      onClose: handleClose,
      disableHoverableContent,
    }),
    [
      contentId,
      open,
      stateAttribute,
      trigger,
      onTriggerEnter,
      onTriggerLeave,
      handleOpen,
      handleClose,
      disableHoverableContent,
    ],
  );

  return (
    <Popper {...popperScope}>
      <TooltipContextProvider scope={__scopeTooltip} value={value}>
        {children}
      </TooltipContextProvider>
    </Popper>
  );
};
Tooltip.displayName = "Tooltip";

export interface TooltipTriggerProps extends React.ComponentPropsWithoutRef<
  typeof Primitive.button
> {}

const TooltipTrigger = React.forwardRef<HTMLButtonElement, TooltipTriggerProps>(
  (props: ScopedProps<TooltipTriggerProps, "__scopeTooltip">, ref) => {
    const { __scopeTooltip, ...rest } = props;
    const ctx = useTooltipContext("TooltipTrigger", __scopeTooltip);
    const providerCtx = useTooltipProviderContext(
      "TooltipTrigger",
      __scopeTooltip,
    );
    const popperScope = usePopperScope(__scopeTooltip);
    const localRef = React.useRef<HTMLButtonElement | null>(null);
    const composed = useComposedRefs(ref, localRef, ctx.onTriggerChange);
    const isPointerDownRef = React.useRef(false);
    const hasMoveOpenedRef = React.useRef(false);
    const handlePointerUp = React.useCallback(() => {
      isPointerDownRef.current = false;
    }, []);
    React.useEffect(
      () => () => document.removeEventListener("pointerup", handlePointerUp),
      [handlePointerUp],
    );

    return (
      <PopperAnchor asChild {...popperScope}>
        <Primitive.button
          aria-describedby={ctx.open ? ctx.contentId : undefined}
          data-state={ctx.stateAttribute}
          {...rest}
          ref={composed}
          onPointerMove={(ev) => {
            props.onPointerMove?.(ev);
            if (ev.defaultPrevented || ev.pointerType === "touch") return;
            if (
              !hasMoveOpenedRef.current &&
              !providerCtx.getIsPointerInTransit()
            ) {
              ctx.onTriggerEnter();
              hasMoveOpenedRef.current = true;
            }
          }}
          onPointerLeave={(ev) => {
            props.onPointerLeave?.(ev);
            if (ev.defaultPrevented) return;
            ctx.onTriggerLeave();
            hasMoveOpenedRef.current = false;
          }}
          onPointerDown={(ev) => {
            props.onPointerDown?.(ev);
            if (ev.defaultPrevented) return;
            if (ctx.open) ctx.onClose();
            isPointerDownRef.current = true;
            document.addEventListener("pointerup", handlePointerUp, {
              once: true,
            });
          }}
          onFocus={(ev) => {
            props.onFocus?.(ev);
            if (!ev.defaultPrevented && !isPointerDownRef.current) ctx.onOpen();
          }}
          onBlur={(ev) => {
            props.onBlur?.(ev);
            if (!ev.defaultPrevented) ctx.onClose();
          }}
          onClick={(ev) => {
            props.onClick?.(ev);
            if (!ev.defaultPrevented) ctx.onClose();
          }}
        />
      </PopperAnchor>
    );
  },
);
TooltipTrigger.displayName = "TooltipTrigger";

const [PortalProvider, usePortalContext] = createTooltipContext<{
  forceMount?: true | undefined;
}>("TooltipPortal", { forceMount: undefined });

export interface TooltipPortalProps {
  children?: React.ReactNode;
  container?: PortalProps["container"];
  forceMount?: true;
}

const TooltipPortal: React.FC<TooltipPortalProps> = (
  props: ScopedProps<TooltipPortalProps, "__scopeTooltip">,
) => {
  const { __scopeTooltip, forceMount, children, container } = props;
  const ctx = useTooltipContext("TooltipPortal", __scopeTooltip);
  const value = React.useMemo(() => ({ forceMount }), [forceMount]);
  return (
    <PortalProvider scope={__scopeTooltip} value={value}>
      <Presence present={Boolean(forceMount || ctx.open)}>
        <PortalPrimitive asChild container={container}>
          {children}
        </PortalPrimitive>
      </Presence>
    </PortalProvider>
  );
};
TooltipPortal.displayName = "TooltipPortal";

interface TooltipContentImplProps extends PopperContentProps {
  "aria-label"?: string;
  onEscapeKeyDown?: DismissableLayerProps["onEscapeKeyDown"];
  onPointerDownOutside?: DismissableLayerProps["onPointerDownOutside"];
}

export interface TooltipContentProps extends TooltipContentImplProps {
  forceMount?: true;
}

const TooltipContent = React.forwardRef<HTMLDivElement, TooltipContentProps>(
  (props: ScopedProps<TooltipContentProps, "__scopeTooltip">, ref) => {
    const portalCtx = usePortalContext("TooltipContent", props.__scopeTooltip);
    const { forceMount = portalCtx.forceMount, side = "top", ...rest } = props;
    const ctx = useTooltipContext("TooltipContent", props.__scopeTooltip);
    return (
      <Presence present={Boolean(forceMount || ctx.open)}>
        {ctx.disableHoverableContent ? (
          <TooltipContentImpl side={side} {...rest} ref={ref} />
        ) : (
          <TooltipContentHoverable side={side} {...rest} ref={ref} />
        )}
      </Presence>
    );
  },
);
TooltipContent.displayName = "TooltipContent";

type Point = { x: number; y: number };

const TooltipContentHoverable = React.forwardRef<
  HTMLDivElement,
  ScopedProps<TooltipContentImplProps, "__scopeTooltip">
>((props, ref) => {
  const ctx = useTooltipContext("TooltipContent", props.__scopeTooltip);
  const providerCtx = useTooltipProviderContext(
    "TooltipContent",
    props.__scopeTooltip,
  );
  const [content, setContent] = React.useState<HTMLDivElement | null>(null);
  const composed = useComposedRefs(ref, setContent);
  const [graceArea, setGraceArea] = React.useState<Point[] | null>(null);
  const { trigger, onClose } = ctx;
  const { onPointerInTransitChange } = providerCtx;

  const removeGrace = React.useCallback(() => {
    setGraceArea(null);
    onPointerInTransitChange(false);
  }, [onPointerInTransitChange]);

  const createGrace = React.useCallback(
    (ev: PointerEvent, hoverTarget: HTMLElement) => {
      const cur = ev.currentTarget as HTMLElement;
      const exit = { x: ev.clientX, y: ev.clientY };
      const exitSide = getExitSide(exit, cur.getBoundingClientRect());
      setGraceArea(
        getHull([
          ...getPaddedExit(exit, exitSide),
          ...rectPoints(hoverTarget.getBoundingClientRect()),
        ]),
      );
      onPointerInTransitChange(true);
    },
    [onPointerInTransitChange],
  );

  React.useEffect(() => () => removeGrace(), [removeGrace]);

  React.useEffect(() => {
    if (!trigger || !content) return;
    const onTriggerLeave = (ev: PointerEvent) => createGrace(ev, content);
    const onContentLeave = (ev: PointerEvent) => createGrace(ev, trigger);
    trigger.addEventListener("pointerleave", onTriggerLeave);
    content.addEventListener("pointerleave", onContentLeave);
    return () => {
      trigger.removeEventListener("pointerleave", onTriggerLeave);
      content.removeEventListener("pointerleave", onContentLeave);
    };
  }, [trigger, content, createGrace, removeGrace]);

  React.useEffect(() => {
    if (!graceArea) return;
    const onMove = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (trigger?.contains(target) || content?.contains(target)) {
        removeGrace();
      } else if (!pointInPolygon({ x: ev.clientX, y: ev.clientY }, graceArea)) {
        removeGrace();
        onClose();
      }
    };
    document.addEventListener("pointermove", onMove);
    return () => document.removeEventListener("pointermove", onMove);
  }, [trigger, content, graceArea, onClose, removeGrace]);

  return <TooltipContentImpl {...props} ref={composed} />;
});

const INSIDE_VISUALLY_HIDDEN = Object.freeze({ isInside: true });
const [VisuallyHiddenContentProvider, useVisuallyHiddenContent] =
  createTooltipContext<{ isInside: boolean }>("Tooltip", { isInside: false });
const Slottable = createSlottable("TooltipContent");

const TooltipContentImpl = React.forwardRef<
  HTMLDivElement,
  ScopedProps<TooltipContentImplProps, "__scopeTooltip">
>((props, ref) => {
  const {
    __scopeTooltip,
    children,
    "aria-label": ariaLabel,
    onEscapeKeyDown,
    onPointerDownOutside,
    ...rest
  } = props;
  const ctx = useTooltipContext("TooltipContent", __scopeTooltip);
  const popperScope = usePopperScope(__scopeTooltip);
  const { onClose } = ctx;

  React.useEffect(() => {
    document.addEventListener(TOOLTIP_OPEN, onClose);
    return () => document.removeEventListener(TOOLTIP_OPEN, onClose);
  }, [onClose]);

  React.useEffect(() => {
    if (!ctx.trigger) return;
    const onScroll = (ev: Event) => {
      if (ev.target instanceof Node && ev.target.contains(ctx.trigger))
        onClose();
    };
    window.addEventListener("scroll", onScroll, { capture: true });
    return () =>
      window.removeEventListener("scroll", onScroll, { capture: true });
  }, [ctx.trigger, onClose]);

  return (
    <DismissableLayer
      asChild
      onEscapeKeyDown={onEscapeKeyDown}
      onPointerDownOutside={onPointerDownOutside}
      onFocusOutside={(ev) => ev.preventDefault()}
      onDismiss={onClose}
    >
      <PopperContent
        data-state={ctx.stateAttribute}
        {...popperScope}
        {...rest}
        ref={ref}
        style={{
          ...rest.style,
          ["--radix-tooltip-content-transform-origin" as string]:
            "var(--radix-popper-transform-origin)",
          ["--radix-tooltip-content-available-width" as string]:
            "var(--radix-popper-available-width)",
          ["--radix-tooltip-content-available-height" as string]:
            "var(--radix-popper-available-height)",
          ["--radix-tooltip-trigger-width" as string]:
            "var(--radix-popper-anchor-width)",
          ["--radix-tooltip-trigger-height" as string]:
            "var(--radix-popper-anchor-height)",
        }}
      >
        <Slottable>{children}</Slottable>
        <VisuallyHiddenContentProvider
          scope={__scopeTooltip}
          value={INSIDE_VISUALLY_HIDDEN}
        >
          <VisuallyHidden id={ctx.contentId} role="tooltip">
            {ariaLabel || children}
          </VisuallyHidden>
        </VisuallyHiddenContentProvider>
      </PopperContent>
    </DismissableLayer>
  );
});

export interface TooltipArrowProps extends ArrowProps {}

const TooltipArrow = React.forwardRef<SVGSVGElement, TooltipArrowProps>(
  (props: ScopedProps<TooltipArrowProps, "__scopeTooltip">, ref) => {
    const { __scopeTooltip, ...rest } = props;
    const popperScope = usePopperScope(__scopeTooltip);
    const hiddenCtx = useVisuallyHiddenContent("TooltipArrow", __scopeTooltip);
    return hiddenCtx.isInside ? null : (
      <PopperArrow {...popperScope} {...rest} ref={ref} />
    );
  },
);
TooltipArrow.displayName = "TooltipArrow";

// Grace-area convex hull & point-in-polygon geometry
function getExitSide(pt: Point, r: DOMRect): Side {
  const t = Math.abs(r.top - pt.y);
  const b = Math.abs(r.bottom - pt.y);
  const ri = Math.abs(r.right - pt.x);
  const l = Math.abs(r.left - pt.x);
  const m = Math.min(t, b, ri, l);
  return m === l ? "left" : m === ri ? "right" : m === t ? "top" : "bottom";
}

function getPaddedExit(pt: Point, side: Side, pad = 5): Point[] {
  if (side === "top")
    return [
      { x: pt.x - pad, y: pt.y + pad },
      { x: pt.x + pad, y: pt.y + pad },
    ];
  if (side === "bottom")
    return [
      { x: pt.x - pad, y: pt.y - pad },
      { x: pt.x + pad, y: pt.y - pad },
    ];
  if (side === "left")
    return [
      { x: pt.x + pad, y: pt.y - pad },
      { x: pt.x + pad, y: pt.y + pad },
    ];
  return [
    { x: pt.x - pad, y: pt.y - pad },
    { x: pt.x - pad, y: pt.y + pad },
  ];
}

const rectPoints = ({ top, right, bottom, left }: DOMRect): Point[] => [
  { x: left, y: top },
  { x: right, y: top },
  { x: right, y: bottom },
  { x: left, y: bottom },
];

function pointInPolygon(pt: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (
      a.y > pt.y !== b.y > pt.y &&
      pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function pushHullPoint(hull: Point[], p: Point) {
  while (hull.length >= 2) {
    const q = hull[hull.length - 1]!;
    const r = hull[hull.length - 2]!;
    if ((q.x - r.x) * (p.y - r.y) >= (q.y - r.y) * (p.x - r.x)) hull.pop();
    else break;
  }
  hull.push(p);
}

function getHull(points: readonly Point[]): Point[] {
  const sorted = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  if (sorted.length <= 1) return sorted;
  const upper: Point[] = [];
  for (let i = 0; i < sorted.length; i++) pushHullPoint(upper, sorted[i]!);
  upper.pop();
  const lower: Point[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) pushHullPoint(lower, sorted[i]!);
  lower.pop();
  if (
    upper.length === 1 &&
    lower.length === 1 &&
    upper[0]!.x === lower[0]!.x &&
    upper[0]!.y === lower[0]!.y
  ) {
    return upper;
  }
  return upper.concat(lower);
}

const Provider = TooltipProvider;
const Root = Tooltip;
const Trigger = TooltipTrigger;
const Portal = TooltipPortal;
const Content = TooltipContent;
const Arrow = TooltipArrow;

export {
  Arrow,
  Content,
  Portal,
  Provider,
  Root,
  Tooltip,
  TooltipArrow,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
  Trigger,
  createTooltipScope,
};
