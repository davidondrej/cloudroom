/*
 * Ported from react-resizable-panels 2.1.9 (https://github.com/bvaughn/react-resizable-panels),
 * including its embedded fork of stacking-order 2.0.0 (https://github.com/Rich-Harris/stacking-order).
 *
 * MIT License
 *
 * Copyright (c) 2023 Brian Vaughn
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

import {
  createContext,
  createElement,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ForwardedRef,
  type HTMLAttributes,
  type PropsWithChildren,
  type ReactElement,
  type RefObject,
} from "react";

// ============================================================================
// Public types & constants
// ============================================================================

export type Direction = "horizontal" | "vertical";
export type ResizeEvent = KeyboardEvent | PointerEvent | MouseEvent;
export type ResizeHandler = (event: ResizeEvent) => void;

export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PanelOnCollapse = () => void;
export type PanelOnExpand = () => void;
export type PanelOnResize = (
  size: number,
  prevSize: number | undefined,
) => void;

export type PanelCallbacks = {
  onCollapse?: PanelOnCollapse | undefined;
  onExpand?: PanelOnExpand | undefined;
  onResize?: PanelOnResize | undefined;
};

export type PanelConstraints = {
  collapsedSize?: number | undefined;
  collapsible?: boolean | undefined;
  defaultSize?: number | undefined;
  maxSize?: number | undefined;
  minSize?: number | undefined;
};

export type PanelData = {
  callbacks: PanelCallbacks;
  constraints: PanelConstraints;
  id: string;
  idIsFromProps: boolean;
  order: number | undefined;
};

export type ImperativePanelHandle = {
  collapse: () => void;
  expand: (minSize?: number) => void;
  getId(): string;
  getSize(): number;
  isCollapsed: () => boolean;
  isExpanded: () => boolean;
  resize: (size: number) => void;
};

export type PanelProps<
  T extends keyof HTMLElementTagNameMap = keyof HTMLElementTagNameMap,
> = Omit<HTMLAttributes<HTMLElementTagNameMap[T]>, "id" | "onResize"> &
  PropsWithChildren<{
    className?: string | undefined;
    collapsedSize?: number | undefined;
    collapsible?: boolean | undefined;
    defaultSize?: number | undefined;
    id?: string | undefined;
    maxSize?: number | undefined;
    minSize?: number | undefined;
    onCollapse?: PanelOnCollapse | undefined;
    onExpand?: PanelOnExpand | undefined;
    onResize?: PanelOnResize | undefined;
    order?: number | undefined;
    style?: object | undefined;
    tagName?: T | undefined;
  }>;

export type ImperativePanelGroupHandle = {
  getId: () => string;
  getLayout: () => number[];
  setLayout: (layout: number[]) => void;
};

export type PanelGroupStorage = {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
};

export type PanelGroupOnLayout = (layout: number[]) => void;

export type PanelGroupProps = Omit<
  HTMLAttributes<keyof HTMLElementTagNameMap>,
  "id"
> &
  PropsWithChildren<{
    autoSaveId?: string | null | undefined;
    className?: string | undefined;
    direction: Direction;
    id?: string | null | undefined;
    keyboardResizeBy?: number | null | undefined;
    onLayout?: PanelGroupOnLayout | null | undefined;
    storage?: PanelGroupStorage | undefined;
    style?: CSSProperties | undefined;
    tagName?: keyof HTMLElementTagNameMap | undefined;
    dir?: "auto" | "ltr" | "rtl" | undefined;
  }>;

export type PanelResizeHandleOnDragging = (isDragging: boolean) => void;
export type ResizeHandlerState = "drag" | "hover" | "inactive";

export type PointerHitAreaMargins = {
  coarse: number;
  fine: number;
};

export type PanelResizeHandleProps = Omit<
  HTMLAttributes<keyof HTMLElementTagNameMap>,
  "id" | "onBlur" | "onClick" | "onFocus" | "onPointerDown" | "onPointerUp"
> &
  PropsWithChildren<{
    className?: string | undefined;
    disabled?: boolean | undefined;
    hitAreaMargins?: PointerHitAreaMargins | undefined;
    id?: string | null | undefined;
    onBlur?: (() => void) | undefined;
    onClick?: (() => void) | undefined;
    onDragging?: PanelResizeHandleOnDragging | undefined;
    onFocus?: (() => void) | undefined;
    onPointerDown?: (() => void) | undefined;
    onPointerUp?: (() => void) | undefined;
    style?: CSSProperties | undefined;
    tabIndex?: number | undefined;
    tagName?: keyof HTMLElementTagNameMap | undefined;
  }>;

export const DATA_ATTRIBUTES = {
  group: "data-panel-group",
  groupDirection: "data-panel-group-direction",
  groupId: "data-panel-group-id",
  panel: "data-panel",
  panelCollapsible: "data-panel-collapsible",
  panelId: "data-panel-id",
  panelSize: "data-panel-size",
  resizeHandle: "data-resize-handle",
  resizeHandleActive: "data-resize-handle-active",
  resizeHandleEnabled: "data-panel-resize-handle-enabled",
  resizeHandleId: "data-panel-resize-handle-id",
  resizeHandleState: "data-resize-handle-state",
} as const;

const PRECISION = 10;

// ============================================================================
// Internal context & hooks
// ============================================================================

interface DragState {
  dragHandleId: string;
  dragHandleRect: DOMRect;
  initialCursorPosition: number;
  initialLayout: number[];
}

interface PanelGroupContextValue {
  collapsePanel: (panelData: PanelData) => void;
  direction: Direction;
  dragState: DragState | null;
  expandPanel: (panelData: PanelData, minSizeOverride?: number) => void;
  getPanelSize: (panelData: PanelData) => number;
  getPanelStyle: (
    panelData: PanelData,
    defaultSize: number | undefined,
  ) => CSSProperties;
  groupId: string;
  isPanelCollapsed: (panelData: PanelData) => boolean;
  isPanelExpanded: (panelData: PanelData) => boolean;
  panelGroupElement: HTMLElement | null;
  reevaluatePanelConstraints: (
    panelData: PanelData,
    prevConstraints: PanelConstraints,
  ) => void;
  registerPanel: (panelData: PanelData) => void;
  registerResizeHandle: (dragHandleId: string) => ResizeHandler;
  resizePanel: (panelData: PanelData, size: number) => void;
  startDragging: (dragHandleId: string, event: ResizeEvent) => void;
  stopDragging: () => void;
  unregisterPanel: (panelData: PanelData) => void;
}

const PanelGroupContext = createContext<PanelGroupContextValue | null>(null);
PanelGroupContext.displayName = "PanelGroupContext";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : () => {};

let uniqueIdCounter = 0;

function useUniqueId(idFromParams: string | null = null): string {
  "use no memo";
  const idFromUseId = useId();
  const idRef = useRef<string | null>(idFromParams || idFromUseId || null);
  if (idRef.current === null) {
    idRef.current = "" + uniqueIdCounter++;
  }
  return idFromParams ?? idRef.current;
}

function useForceUpdate(): () => void {
  "use no memo";
  const [, setCount] = useState(0);
  return useCallback(() => setCount((prevCount) => prevCount + 1), []);
}

// ============================================================================
// Assertions, math & geometry utilities
// ============================================================================

export function assert(
  expectedCondition: unknown,
  message: string,
): asserts expectedCondition {
  if (!expectedCondition) {
    console.error(message);
    throw Error(message);
  }
}

function fuzzyCompareNumbers(
  actual: number,
  expected: number,
  fractionDigits = PRECISION,
): number {
  if (actual.toFixed(fractionDigits) === expected.toFixed(fractionDigits)) {
    return 0;
  }
  return actual > expected ? 1 : -1;
}

function fuzzyNumbersEqual(
  actual: number,
  expected: number,
  fractionDigits = PRECISION,
): boolean {
  return fuzzyCompareNumbers(actual, expected, fractionDigits) === 0;
}

function fuzzyLayoutsEqual(
  actual: number[],
  expected: number[],
  fractionDigits?: number,
): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  for (let index = 0; index < actual.length; index++) {
    const actualSize = actual[index];
    const expectedSize = expected[index];
    if (
      actualSize === undefined ||
      expectedSize === undefined ||
      !fuzzyNumbersEqual(actualSize, expectedSize, fractionDigits)
    ) {
      return false;
    }
  }
  return true;
}

function areEqual(arrayA: number[], arrayB: number[]): boolean {
  if (arrayA.length !== arrayB.length) {
    return false;
  }
  for (let index = 0; index < arrayA.length; index++) {
    if (arrayA[index] !== arrayB[index]) {
      return false;
    }
  }
  return true;
}

function compareLayouts(a: number[], b: number[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] != b[index]) {
      return false;
    }
  }
  return true;
}

export function intersects(
  rectOne: Rectangle,
  rectTwo: Rectangle,
  strict: boolean,
): boolean {
  if (strict) {
    return (
      rectOne.x < rectTwo.x + rectTwo.width &&
      rectOne.x + rectOne.width > rectTwo.x &&
      rectOne.y < rectTwo.y + rectTwo.height &&
      rectOne.y + rectOne.height > rectTwo.y
    );
  }
  return (
    rectOne.x <= rectTwo.x + rectTwo.width &&
    rectOne.x + rectOne.width >= rectTwo.x &&
    rectOne.y <= rectTwo.y + rectTwo.height &&
    rectOne.y + rectOne.height >= rectTwo.y
  );
}

export function getIntersectingRectangle(
  rectOne: Rectangle,
  rectTwo: Rectangle,
  strict: boolean,
): Rectangle {
  if (!intersects(rectOne, rectTwo, strict)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const x = Math.max(rectOne.x, rectTwo.x);
  const y = Math.max(rectOne.y, rectTwo.y);
  return {
    x,
    y,
    width: Math.min(rectOne.x + rectOne.width, rectTwo.x + rectTwo.width) - x,
    height:
      Math.min(rectOne.y + rectOne.height, rectTwo.y + rectTwo.height) - y,
  };
}

// ============================================================================
// CSP nonce & global cursor styles
// ============================================================================

type CursorState = "horizontal" | "intersection" | "vertical";

let cspNonce: string | null = null;

function getNonce(): string | null {
  return cspNonce;
}

export function setNonce(value: string | null): void {
  cspNonce = value;
}

const EXCEEDED_HORIZONTAL_MIN = 0b0001;
const EXCEEDED_HORIZONTAL_MAX = 0b0010;
const EXCEEDED_VERTICAL_MIN = 0b0100;
const EXCEEDED_VERTICAL_MAX = 0b1000;

let currentCursorStyle: string | null = null;
let globalCursorStylesEnabled = true;
let prevCursorRuleIndex = -1;
let cursorStyleElement: HTMLStyleElement | null = null;

export function disableGlobalCursorStyles(): void {
  globalCursorStylesEnabled = false;
}

export function enableGlobalCursorStyles(): void {
  globalCursorStylesEnabled = true;
}

function getCursorStyle(state: CursorState, constraintFlags: number): string {
  if (constraintFlags) {
    const horizontalMin = (constraintFlags & EXCEEDED_HORIZONTAL_MIN) !== 0;
    const horizontalMax = (constraintFlags & EXCEEDED_HORIZONTAL_MAX) !== 0;
    const verticalMin = (constraintFlags & EXCEEDED_VERTICAL_MIN) !== 0;
    const verticalMax = (constraintFlags & EXCEEDED_VERTICAL_MAX) !== 0;
    if (horizontalMin) {
      if (verticalMin) return "se-resize";
      if (verticalMax) return "ne-resize";
      return "e-resize";
    }
    if (horizontalMax) {
      if (verticalMin) return "sw-resize";
      if (verticalMax) return "nw-resize";
      return "w-resize";
    }
    if (verticalMin) return "s-resize";
    if (verticalMax) return "n-resize";
  }
  switch (state) {
    case "horizontal":
      return "ew-resize";
    case "intersection":
      return "move";
    case "vertical":
      return "ns-resize";
  }
}

function resetGlobalCursorStyle(): void {
  if (cursorStyleElement !== null) {
    cursorStyleElement.remove();
    currentCursorStyle = null;
    cursorStyleElement = null;
    prevCursorRuleIndex = -1;
  }
}

function setGlobalCursorStyle(
  state: CursorState,
  constraintFlags: number,
): void {
  if (!globalCursorStylesEnabled) {
    return;
  }
  const style = getCursorStyle(state, constraintFlags);
  if (currentCursorStyle === style) {
    return;
  }
  currentCursorStyle = style;
  if (cursorStyleElement === null) {
    cursorStyleElement = document.createElement("style");
    const nonce = getNonce();
    if (nonce) {
      cursorStyleElement.setAttribute("nonce", nonce);
    }
    document.head.appendChild(cursorStyleElement);
  }
  if (prevCursorRuleIndex >= 0) {
    cursorStyleElement.sheet?.deleteRule(prevCursorRuleIndex);
  }
  prevCursorRuleIndex =
    cursorStyleElement.sheet?.insertRule(`*{cursor: ${style} !important;}`) ??
    -1;
}

// ============================================================================
// Event & stacking-order helpers (forked from stacking-order 2.0.0, MIT)
// ============================================================================

function isKeyDown(event: ResizeEvent): event is KeyboardEvent {
  return event.type === "keydown";
}

function isPointerEvent(event: ResizeEvent): event is PointerEvent {
  return event.type.startsWith("pointer");
}

function isMouseEvent(event: ResizeEvent): event is MouseEvent {
  return event.type.startsWith("mouse");
}

function getResizeEventCoordinates(event: ResizeEvent): {
  x: number;
  y: number;
} {
  if (isPointerEvent(event)) {
    if (event.isPrimary) {
      return { x: event.clientX, y: event.clientY };
    }
  } else if (isMouseEvent(event)) {
    return { x: event.clientX, y: event.clientY };
  }
  return { x: Infinity, y: Infinity };
}

function getInputType(): "coarse" | "fine" | undefined {
  if (typeof matchMedia === "function") {
    return matchMedia("(pointer:coarse)").matches ? "coarse" : "fine";
  }
  return undefined;
}

const STACKING_WILL_CHANGE_RE =
  /\b(?:position|zIndex|opacity|transform|webkitTransform|mixBlendMode|filter|webkitFilter|isolation)\b/;

function getParentNode(node: Node): Node | null {
  const { parentNode } = node;
  if (
    parentNode &&
    typeof ShadowRoot !== "undefined" &&
    parentNode instanceof ShadowRoot
  ) {
    return parentNode.host;
  }
  return parentNode;
}

function getAncestors(node: Node): Node[] {
  const ancestors: Node[] = [];
  let current: Node | null = node;
  while (current) {
    ancestors.push(current);
    current = getParentNode(current);
  }
  return ancestors;
}

function isFlexItem(node: Element): boolean {
  const parent = getParentNode(node);
  const target = parent instanceof Element ? parent : node;
  const display = getComputedStyle(target).display;
  return display === "flex" || display === "inline-flex";
}

function createsStackingContext(node: Element): boolean {
  const style = getComputedStyle(node);
  if (style.position === "fixed") return true;
  if (
    style.zIndex !== "auto" &&
    (style.position !== "static" || isFlexItem(node))
  ) {
    return true;
  }
  if (+style.opacity < 1) return true;
  if ("transform" in style && style.transform !== "none") return true;
  if ("webkitTransform" in style && style.webkitTransform !== "none") {
    return true;
  }
  if ("mixBlendMode" in style && style.mixBlendMode !== "normal") return true;
  if ("filter" in style && style.filter !== "none") return true;
  if ("webkitFilter" in style && style.webkitFilter !== "none") return true;
  if ("isolation" in style && style.isolation === "isolate") return true;
  if (STACKING_WILL_CHANGE_RE.test(style.willChange)) return true;
  if (
    (style as CSSStyleDeclaration & { webkitOverflowScrolling?: string })
      .webkitOverflowScrolling === "touch"
  ) {
    return true;
  }
  return false;
}

function findStackingContext(nodes: Node[]): Element | null {
  let i = nodes.length;
  while (i--) {
    const node = nodes[i];
    assert(node, "Missing node");
    if (node instanceof Element && createsStackingContext(node)) return node;
  }
  return null;
}

function getZIndex(node: Element | null): number {
  return (node && Number(getComputedStyle(node).zIndex)) || 0;
}

function compareStackingOrder(a: Element, b: Element): number {
  if (a === b) throw new Error("Cannot compare node with itself");
  const ancestorsA = getAncestors(a);
  const ancestorsB = getAncestors(b);
  let commonAncestor: Node | undefined;

  while (
    ancestorsA.length > 0 &&
    ancestorsB.length > 0 &&
    ancestorsA.at(-1) === ancestorsB.at(-1)
  ) {
    commonAncestor = ancestorsA.pop();
    ancestorsB.pop();
  }
  assert(
    commonAncestor,
    "Stacking order can only be calculated for elements with a common ancestor",
  );

  const zIndexA = getZIndex(findStackingContext(ancestorsA));
  const zIndexB = getZIndex(findStackingContext(ancestorsB));
  if (zIndexA === zIndexB) {
    const children = commonAncestor.childNodes;
    const furthestA = ancestorsA.at(-1);
    const furthestB = ancestorsB.at(-1);
    let i = children.length;
    while (i--) {
      const child = children[i];
      if (child === furthestA) return 1;
      if (child === furthestB) return -1;
    }
  }
  return Math.sign(zIndexA - zIndexB);
}

// ============================================================================
// Global resize handle registry
// ============================================================================

type ResizeHandlerAction = "down" | "move" | "up";
type SetResizeHandlerState = (
  action: ResizeHandlerAction,
  isActive: boolean,
  event: ResizeEvent | null,
) => void;

interface ResizeHandlerData {
  direction: Direction;
  element: HTMLElement;
  hitAreaMargins: PointerHitAreaMargins;
  setResizeHandlerState: SetResizeHandlerState;
}

const isCoarsePointer = getInputType() === "coarse";
const intersectingHandles: ResizeHandlerData[] = [];
let isPointerDown = false;
const ownerDocumentCounts = new Map<Document, number>();
const panelConstraintFlags = new Map<string, number>();
const registeredResizeHandlers = new Set<ResizeHandlerData>();
let listenersAbortController = new AbortController();

function registerResizeHandleInRegistry(
  resizeHandleId: string,
  element: HTMLElement,
  direction: Direction,
  hitAreaMargins: PointerHitAreaMargins,
  setResizeHandlerState: SetResizeHandlerState,
): () => void {
  const { ownerDocument } = element;
  const data: ResizeHandlerData = {
    direction,
    element,
    hitAreaMargins,
    setResizeHandlerState,
  };
  const count = ownerDocumentCounts.get(ownerDocument) ?? 0;
  ownerDocumentCounts.set(ownerDocument, count + 1);
  registeredResizeHandlers.add(data);
  updateListeners();

  return function unregisterResizeHandle() {
    panelConstraintFlags.delete(resizeHandleId);
    registeredResizeHandlers.delete(data);
    const currentCount = ownerDocumentCounts.get(ownerDocument) ?? 1;
    ownerDocumentCounts.set(ownerDocument, currentCount - 1);
    updateListeners();
    if (currentCount === 1) {
      ownerDocumentCounts.delete(ownerDocument);
    }

    if (intersectingHandles.includes(data)) {
      const index = intersectingHandles.indexOf(data);
      if (index >= 0) {
        intersectingHandles.splice(index, 1);
      }
      updateCursor();
      setResizeHandlerState("up", true, null);
    }
  };
}

function isWithinResizeHandle(element: EventTarget | null): boolean {
  let currentElement: Element | null =
    element instanceof Element ? element : null;
  while (currentElement) {
    if (currentElement.hasAttribute(DATA_ATTRIBUTES.resizeHandle)) {
      return true;
    }
    currentElement = currentElement.parentElement;
  }
  return false;
}

function recalculateIntersectingHandles({
  target,
  x,
  y,
}: {
  target: EventTarget | null;
  x: number;
  y: number;
}): void {
  intersectingHandles.splice(0);
  let targetElement: HTMLElement | SVGElement | null = null;
  if (target instanceof HTMLElement || target instanceof SVGElement) {
    targetElement = target;
  }

  registeredResizeHandlers.forEach((data) => {
    const { element: dragHandleElement, hitAreaMargins } = data;
    const dragHandleRect = dragHandleElement.getBoundingClientRect();
    const { bottom, left, right, top } = dragHandleRect;
    const margin = isCoarsePointer
      ? hitAreaMargins.coarse
      : hitAreaMargins.fine;
    const eventIntersects =
      x >= left - margin &&
      x <= right + margin &&
      y >= top - margin &&
      y <= bottom + margin;

    if (eventIntersects) {
      if (
        targetElement !== null &&
        dragHandleElement.ownerDocument.contains(targetElement) &&
        dragHandleElement !== targetElement &&
        !dragHandleElement.contains(targetElement) &&
        !targetElement.contains(dragHandleElement) &&
        compareStackingOrder(targetElement, dragHandleElement) > 0
      ) {
        let currentElement: Element | null = targetElement;
        let didIntersect = false;
        while (currentElement) {
          if (currentElement.contains(dragHandleElement)) {
            break;
          }
          if (
            intersects(
              currentElement.getBoundingClientRect(),
              dragHandleRect,
              true,
            )
          ) {
            didIntersect = true;
            break;
          }
          currentElement = currentElement.parentElement;
        }
        if (didIntersect) {
          return;
        }
      }
      intersectingHandles.push(data);
    }
  });
}

function reportConstraintsViolation(
  resizeHandleId: string,
  flag: number,
): void {
  panelConstraintFlags.set(resizeHandleId, flag);
}

function updateCursor(): void {
  let intersectsHorizontal = false;
  let intersectsVertical = false;
  intersectingHandles.forEach((data) => {
    if (data.direction === "horizontal") {
      intersectsHorizontal = true;
    } else {
      intersectsVertical = true;
    }
  });

  let constraintFlags = 0;
  panelConstraintFlags.forEach((flag) => {
    constraintFlags |= flag;
  });

  if (intersectsHorizontal && intersectsVertical) {
    setGlobalCursorStyle("intersection", constraintFlags);
  } else if (intersectsHorizontal) {
    setGlobalCursorStyle("horizontal", constraintFlags);
  } else if (intersectsVertical) {
    setGlobalCursorStyle("vertical", constraintFlags);
  } else {
    resetGlobalCursorStyle();
  }
}

function updateResizeHandlerStates(
  action: ResizeHandlerAction,
  event: ResizeEvent,
): void {
  registeredResizeHandlers.forEach((data) => {
    const isActive = intersectingHandles.includes(data);
    data.setResizeHandlerState(action, isActive, event);
  });
}

function handlePointerDown(event: PointerEvent): void {
  const { target } = event;
  const { x, y } = getResizeEventCoordinates(event);
  isPointerDown = true;
  recalculateIntersectingHandles({ target, x, y });
  updateListeners();
  if (intersectingHandles.length > 0) {
    updateResizeHandlerStates("down", event);
    event.preventDefault();
    if (!isWithinResizeHandle(target)) {
      event.stopImmediatePropagation();
    }
  }
}

function handlePointerMove(event: PointerEvent): void {
  const { x, y } = getResizeEventCoordinates(event);
  if (isPointerDown && event.buttons === 0) {
    isPointerDown = false;
    updateResizeHandlerStates("up", event);
  }
  if (!isPointerDown) {
    recalculateIntersectingHandles({ target: event.target, x, y });
  }
  updateResizeHandlerStates("move", event);
  updateCursor();
  if (intersectingHandles.length > 0) {
    event.preventDefault();
  }
}

function handlePointerUp(event: PointerEvent | MouseEvent): void {
  const { target } = event;
  const { x, y } = getResizeEventCoordinates(event);
  panelConstraintFlags.clear();
  isPointerDown = false;
  if (intersectingHandles.length > 0) {
    event.preventDefault();
    if (!isWithinResizeHandle(target)) {
      event.stopImmediatePropagation();
    }
  }
  updateResizeHandlerStates("up", event);
  recalculateIntersectingHandles({ target, x, y });
  updateCursor();
  updateListeners();
}

function updateListeners(): void {
  listenersAbortController.abort();
  listenersAbortController = new AbortController();
  const options: AddEventListenerOptions = {
    capture: true,
    signal: listenersAbortController.signal,
  };
  if (!registeredResizeHandlers.size) {
    return;
  }
  if (isPointerDown) {
    if (intersectingHandles.length > 0) {
      ownerDocumentCounts.forEach((count, ownerDocument) => {
        const { body } = ownerDocument;
        if (count > 0) {
          body.addEventListener("contextmenu", handlePointerUp, options);
          body.addEventListener("pointerleave", handlePointerMove, options);
          body.addEventListener("pointermove", handlePointerMove, options);
        }
      });
    }
    window.addEventListener("pointerup", handlePointerUp, options);
    window.addEventListener("pointercancel", handlePointerUp, options);
  } else {
    ownerDocumentCounts.forEach((count, ownerDocument) => {
      const { body } = ownerDocument;
      if (count > 0) {
        body.addEventListener("pointerdown", handlePointerDown, options);
        body.addEventListener("pointermove", handlePointerMove, options);
      }
    });
  }
}

// ============================================================================
// DOM lookup utilities
// ============================================================================

export function getPanelElement(
  id: string,
  scope: ParentNode | HTMLElement = document,
): HTMLElement | null {
  const element = scope.querySelector<HTMLElement>(`[data-panel-id="${id}"]`);
  return element ?? null;
}

export function getPanelElementsForGroup(
  groupId: string,
  scope: ParentNode | HTMLElement = document,
): HTMLElement[] {
  return Array.from(
    scope.querySelectorAll<HTMLElement>(
      `[data-panel][data-panel-group-id="${groupId}"]`,
    ),
  );
}

export function getPanelGroupElement(
  id: string,
  rootElement: ParentNode | HTMLElement = document,
): HTMLElement | null {
  if (
    rootElement instanceof HTMLElement &&
    rootElement.dataset?.["panelGroupId"] == id
  ) {
    return rootElement;
  }
  const element = rootElement.querySelector<HTMLElement>(
    `[data-panel-group][data-panel-group-id="${id}"]`,
  );
  return element ?? null;
}

export function getResizeHandleElement(
  id: string,
  scope: ParentNode | HTMLElement = document,
): HTMLElement | null {
  const element = scope.querySelector<HTMLElement>(
    `[${DATA_ATTRIBUTES.resizeHandleId}="${id}"]`,
  );
  return element ?? null;
}

export function getResizeHandleElementsForGroup(
  groupId: string,
  scope: ParentNode | HTMLElement = document,
): HTMLElement[] {
  return Array.from(
    scope.querySelectorAll<HTMLElement>(
      `[${DATA_ATTRIBUTES.resizeHandleId}][data-panel-group-id="${groupId}"]`,
    ),
  );
}

export function getResizeHandleElementIndex(
  groupId: string,
  id: string,
  scope: ParentNode | HTMLElement = document,
): number | null {
  const handles = getResizeHandleElementsForGroup(groupId, scope);
  const index = handles.findIndex(
    (handle) => handle.getAttribute(DATA_ATTRIBUTES.resizeHandleId) === id,
  );
  return index !== null && index !== undefined ? index : null;
}

export function getResizeHandlePanelIds(
  groupId: string,
  handleId: string,
  panelsArray: PanelData[],
  scope: ParentNode | HTMLElement = document,
): [idBefore: string | null, idAfter: string | null] {
  const handle = getResizeHandleElement(handleId, scope);
  const handles = getResizeHandleElementsForGroup(groupId, scope);
  const index = handle ? handles.indexOf(handle) : -1;
  const idBefore = panelsArray[index]?.id ?? null;
  const idAfter = panelsArray[index + 1]?.id ?? null;
  return [idBefore, idAfter];
}

function determinePivotIndices(
  groupId: string,
  dragHandleId: string,
  panelGroupElement: HTMLElement,
): [number, number] {
  const index = getResizeHandleElementIndex(
    groupId,
    dragHandleId,
    panelGroupElement,
  );
  return index != null ? [index, index + 1] : [-1, -1];
}

// ============================================================================
// Layout math, validation & persistence
// ============================================================================

function clampPanelSize({
  panelConstraints: panelConstraintsArray,
  panelIndex,
  size,
}: {
  panelConstraints: PanelConstraints[];
  panelIndex: number;
  size: number;
}): number {
  const panelConstraints = panelConstraintsArray[panelIndex];
  assert(
    panelConstraints != null,
    `Panel constraints not found for index ${panelIndex}`,
  );
  const {
    collapsedSize = 0,
    collapsible,
    maxSize = 100,
    minSize = 0,
  } = panelConstraints;

  if (fuzzyCompareNumbers(size, minSize) < 0) {
    if (collapsible) {
      const halfwayPoint = (collapsedSize + minSize) / 2;
      size =
        fuzzyCompareNumbers(size, halfwayPoint) < 0 ? collapsedSize : minSize;
    } else {
      size = minSize;
    }
  }
  size = Math.min(maxSize, size);
  size = parseFloat(size.toFixed(PRECISION));
  return size;
}

function adjustLayoutByDelta({
  delta,
  initialLayout,
  panelConstraints: panelConstraintsArray,
  pivotIndices,
  prevLayout,
  trigger,
}: {
  delta: number;
  initialLayout: number[];
  panelConstraints: PanelConstraints[];
  pivotIndices: number[];
  prevLayout: number[];
  trigger: "imperative-api" | "keyboard" | "mouse-or-touch";
}): number[] {
  if (fuzzyNumbersEqual(delta, 0)) {
    return initialLayout;
  }

  const nextLayout = [...initialLayout];
  const [firstPivotIndex, secondPivotIndex] = pivotIndices;
  assert(firstPivotIndex != null, "Invalid first pivot index");
  assert(secondPivotIndex != null, "Invalid second pivot index");

  let deltaApplied = 0;

  if (trigger === "keyboard") {
    {
      const index = delta < 0 ? secondPivotIndex : firstPivotIndex;
      const panelConstraints = panelConstraintsArray[index];
      assert(
        panelConstraints,
        `Panel constraints not found for index ${index}`,
      );
      const { collapsedSize = 0, collapsible, minSize = 0 } = panelConstraints;
      if (collapsible) {
        const prevSize = initialLayout[index];
        assert(
          prevSize != null,
          `Previous layout not found for panel index ${index}`,
        );
        if (fuzzyNumbersEqual(prevSize, collapsedSize)) {
          const localDelta = minSize - prevSize;
          if (fuzzyCompareNumbers(localDelta, Math.abs(delta)) > 0) {
            delta = delta < 0 ? 0 - localDelta : localDelta;
          }
        }
      }
    }
    {
      const index = delta < 0 ? firstPivotIndex : secondPivotIndex;
      const panelConstraints = panelConstraintsArray[index];
      assert(panelConstraints, `No panel constraints found for index ${index}`);
      const { collapsedSize = 0, collapsible, minSize = 0 } = panelConstraints;
      if (collapsible) {
        const prevSize = initialLayout[index];
        assert(
          prevSize != null,
          `Previous layout not found for panel index ${index}`,
        );
        if (fuzzyNumbersEqual(prevSize, minSize)) {
          const localDelta = prevSize - collapsedSize;
          if (fuzzyCompareNumbers(localDelta, Math.abs(delta)) > 0) {
            delta = delta < 0 ? 0 - localDelta : localDelta;
          }
        }
      }
    }
  }

  {
    const increment = delta < 0 ? 1 : -1;
    let index = delta < 0 ? secondPivotIndex : firstPivotIndex;
    let maxAvailableDelta = 0;

    while (true) {
      const prevSize = initialLayout[index];
      assert(
        prevSize != null,
        `Previous layout not found for panel index ${index}`,
      );
      const maxSafeSize = clampPanelSize({
        panelConstraints: panelConstraintsArray,
        panelIndex: index,
        size: 100,
      });
      maxAvailableDelta += maxSafeSize - prevSize;
      index += increment;
      if (index < 0 || index >= panelConstraintsArray.length) {
        break;
      }
    }

    const minAbsDelta = Math.min(Math.abs(delta), Math.abs(maxAvailableDelta));
    delta = delta < 0 ? 0 - minAbsDelta : minAbsDelta;
  }

  {
    const pivotIndex = delta < 0 ? firstPivotIndex : secondPivotIndex;
    let index = pivotIndex;
    while (index >= 0 && index < panelConstraintsArray.length) {
      const deltaRemaining = Math.abs(delta) - Math.abs(deltaApplied);
      const prevSize = initialLayout[index];
      assert(
        prevSize != null,
        `Previous layout not found for panel index ${index}`,
      );
      const unsafeSize = prevSize - deltaRemaining;
      const safeSize = clampPanelSize({
        panelConstraints: panelConstraintsArray,
        panelIndex: index,
        size: unsafeSize,
      });
      if (!fuzzyNumbersEqual(prevSize, safeSize)) {
        deltaApplied += prevSize - safeSize;
        nextLayout[index] = safeSize;
        if (
          deltaApplied
            .toPrecision(3)
            .localeCompare(Math.abs(delta).toPrecision(3), undefined, {
              numeric: true,
            }) >= 0
        ) {
          break;
        }
      }
      index += delta < 0 ? -1 : 1;
    }
  }

  if (fuzzyLayoutsEqual(prevLayout, nextLayout)) {
    return prevLayout;
  }

  {
    const pivotIndex = delta < 0 ? secondPivotIndex : firstPivotIndex;
    const prevSize = initialLayout[pivotIndex];
    assert(
      prevSize != null,
      `Previous layout not found for panel index ${pivotIndex}`,
    );
    const unsafeSize = prevSize + deltaApplied;
    const safeSize = clampPanelSize({
      panelConstraints: panelConstraintsArray,
      panelIndex: pivotIndex,
      size: unsafeSize,
    });
    nextLayout[pivotIndex] = safeSize;

    if (!fuzzyNumbersEqual(safeSize, unsafeSize)) {
      let deltaRemaining = unsafeSize - safeSize;
      let index = pivotIndex;
      while (index >= 0 && index < panelConstraintsArray.length) {
        const currentPrevSize = nextLayout[index];
        assert(
          currentPrevSize != null,
          `Previous layout not found for panel index ${index}`,
        );
        const currentUnsafeSize = currentPrevSize + deltaRemaining;
        const currentSafeSize = clampPanelSize({
          panelConstraints: panelConstraintsArray,
          panelIndex: index,
          size: currentUnsafeSize,
        });
        if (!fuzzyNumbersEqual(currentPrevSize, currentSafeSize)) {
          deltaRemaining -= currentSafeSize - currentPrevSize;
          nextLayout[index] = currentSafeSize;
        }
        if (fuzzyNumbersEqual(deltaRemaining, 0)) {
          break;
        }
        index += delta > 0 ? -1 : 1;
      }
    }
  }

  const totalSize = nextLayout.reduce((total, size) => size + total, 0);
  if (!fuzzyNumbersEqual(totalSize, 100)) {
    return prevLayout;
  }
  return nextLayout;
}

function calculateAriaValues({
  layout,
  panelsArray,
  pivotIndices,
}: {
  layout: number[];
  panelsArray: PanelData[];
  pivotIndices: number[];
}): {
  valueMax: number;
  valueMin: number;
  valueNow: number | undefined;
} {
  let currentMinSize = 0;
  let currentMaxSize = 100;
  let totalMinSize = 0;
  let totalMaxSize = 0;
  const firstIndex = pivotIndices[0];
  assert(firstIndex != null, "No pivot index found");

  panelsArray.forEach((panelData, index) => {
    const { maxSize = 100, minSize = 0 } = panelData.constraints;
    if (index === firstIndex) {
      currentMinSize = minSize;
      currentMaxSize = maxSize;
    } else {
      totalMinSize += minSize;
      totalMaxSize += maxSize;
    }
  });

  return {
    valueMax: Math.min(currentMaxSize, 100 - totalMinSize),
    valueMin: Math.max(currentMinSize, 100 - totalMaxSize),
    valueNow: layout[firstIndex],
  };
}

function getResizeEventCursorPosition(
  direction: Direction,
  event: ResizeEvent,
): number {
  const { x, y } = getResizeEventCoordinates(event);
  return direction === "horizontal" ? x : y;
}

function calculateDragOffsetPercentage(
  event: ResizeEvent,
  dragHandleId: string,
  direction: Direction,
  initialDragState: DragState,
  panelGroupElement: HTMLElement,
): number {
  const isHorizontal = direction === "horizontal";
  const handleElement = getResizeHandleElement(dragHandleId, panelGroupElement);
  assert(
    handleElement,
    `No resize handle element found for id "${dragHandleId}"`,
  );
  const groupId = handleElement.getAttribute(DATA_ATTRIBUTES.groupId);
  assert(groupId, `Resize handle element has no group id attribute`);
  const { initialCursorPosition } = initialDragState;
  const cursorPosition = getResizeEventCursorPosition(direction, event);
  const groupElement = getPanelGroupElement(groupId, panelGroupElement);
  assert(groupElement, `No group element found for id "${groupId}"`);
  const groupRect = groupElement.getBoundingClientRect();
  const groupSizeInPixels = isHorizontal ? groupRect.width : groupRect.height;
  const offsetPixels = cursorPosition - initialCursorPosition;
  return (offsetPixels / groupSizeInPixels) * 100;
}

function calculateDeltaPercentage(
  event: ResizeEvent,
  dragHandleId: string,
  direction: Direction,
  initialDragState: DragState | null,
  keyboardResizeBy: number | null,
  panelGroupElement: HTMLElement,
): number {
  if (isKeyDown(event)) {
    const isHorizontal = direction === "horizontal";
    let delta = 0;
    if (event.shiftKey) {
      delta = 100;
    } else if (keyboardResizeBy != null) {
      delta = keyboardResizeBy;
    } else {
      delta = 10;
    }
    let movement = 0;
    switch (event.key) {
      case "ArrowDown":
        movement = isHorizontal ? 0 : delta;
        break;
      case "ArrowLeft":
        movement = isHorizontal ? -delta : 0;
        break;
      case "ArrowRight":
        movement = isHorizontal ? delta : 0;
        break;
      case "ArrowUp":
        movement = isHorizontal ? 0 : -delta;
        break;
      case "End":
        movement = 100;
        break;
      case "Home":
        movement = -100;
        break;
    }
    return movement;
  }
  if (initialDragState == null) {
    return 0;
  }
  return calculateDragOffsetPercentage(
    event,
    dragHandleId,
    direction,
    initialDragState,
    panelGroupElement,
  );
}

function calculateUnsafeDefaultLayout({
  panelDataArray,
}: {
  panelDataArray: PanelData[];
}): number[] {
  const layout = Array<number>(panelDataArray.length);
  const panelConstraintsArray = panelDataArray.map((p) => p.constraints);
  let numPanelsWithSizes = 0;
  let remainingSize = 100;

  for (let index = 0; index < panelDataArray.length; index++) {
    const panelConstraints = panelConstraintsArray[index];
    assert(panelConstraints, `Panel constraints not found for index ${index}`);
    const { defaultSize } = panelConstraints;
    if (defaultSize != null) {
      numPanelsWithSizes++;
      layout[index] = defaultSize;
      remainingSize -= defaultSize;
    }
  }

  for (let index = 0; index < panelDataArray.length; index++) {
    const panelConstraints = panelConstraintsArray[index];
    assert(panelConstraints, `Panel constraints not found for index ${index}`);
    if (panelConstraints.defaultSize != null) {
      continue;
    }
    const numRemainingPanels = panelDataArray.length - numPanelsWithSizes;
    const size = remainingSize / numRemainingPanels;
    numPanelsWithSizes++;
    layout[index] = size;
    remainingSize -= size;
  }

  return layout;
}

function callPanelCallbacks(
  panelsArray: PanelData[],
  layout: number[],
  panelIdToLastNotifiedSizeMap: Record<string, number>,
): void {
  layout.forEach((size, index) => {
    const panelData = panelsArray[index];
    assert(panelData, `Panel data not found for index ${index}`);
    const { callbacks, constraints, id: panelId } = panelData;
    const { collapsedSize = 0, collapsible } = constraints;
    const lastNotifiedSize = panelIdToLastNotifiedSizeMap[panelId];
    if (lastNotifiedSize == null || size !== lastNotifiedSize) {
      panelIdToLastNotifiedSizeMap[panelId] = size;
      const { onCollapse, onExpand, onResize } = callbacks;
      if (onResize) {
        onResize(size, lastNotifiedSize);
      }
      if (collapsible && (onCollapse || onExpand)) {
        if (
          onExpand &&
          (lastNotifiedSize == null ||
            fuzzyNumbersEqual(lastNotifiedSize, collapsedSize)) &&
          !fuzzyNumbersEqual(size, collapsedSize)
        ) {
          onExpand();
        }
        if (
          onCollapse &&
          (lastNotifiedSize == null ||
            !fuzzyNumbersEqual(lastNotifiedSize, collapsedSize)) &&
          fuzzyNumbersEqual(size, collapsedSize)
        ) {
          onCollapse();
        }
      }
    }
  });
}

function computePanelFlexBoxStyle({
  defaultSize,
  dragState,
  layout,
  panelData,
  panelIndex,
  precision = 3,
}: {
  defaultSize: number | undefined;
  dragState: DragState | null;
  layout: number[];
  panelData: PanelData[];
  panelIndex: number;
  precision?: number;
}): CSSProperties {
  const size = layout[panelIndex];
  let flexGrow: string;
  if (size == null) {
    flexGrow =
      defaultSize !== undefined ? defaultSize.toPrecision(precision) : "1";
  } else if (panelData.length === 1) {
    flexGrow = "1";
  } else {
    flexGrow = size.toPrecision(precision);
  }
  return {
    flexBasis: 0,
    flexGrow,
    flexShrink: 1,
    overflow: "hidden",
    pointerEvents: dragState !== null ? "none" : undefined,
  };
}

function validatePanelGroupLayout({
  layout: prevLayout,
  panelConstraints,
}: {
  layout: number[];
  panelConstraints: PanelConstraints[];
}): number[] {
  const nextLayout = [...prevLayout];
  const nextLayoutTotalSize = nextLayout.reduce(
    (accumulated, current) => accumulated + current,
    0,
  );

  if (nextLayout.length !== panelConstraints.length) {
    throw Error(
      `Invalid ${panelConstraints.length} panel layout: ${nextLayout.map((size) => `${size}%`).join(", ")}`,
    );
  } else if (
    !fuzzyNumbersEqual(nextLayoutTotalSize, 100) &&
    nextLayout.length > 0
  ) {
    for (let index = 0; index < panelConstraints.length; index++) {
      const unsafeSize = nextLayout[index];
      assert(unsafeSize != null, `No layout data found for index ${index}`);
      nextLayout[index] = (100 / nextLayoutTotalSize) * unsafeSize;
    }
  }

  let remainingSize = 0;
  for (let index = 0; index < panelConstraints.length; index++) {
    const unsafeSize = nextLayout[index];
    assert(unsafeSize != null, `No layout data found for index ${index}`);
    const safeSize = clampPanelSize({
      panelConstraints,
      panelIndex: index,
      size: unsafeSize,
    });
    if (unsafeSize != safeSize) {
      remainingSize += unsafeSize - safeSize;
      nextLayout[index] = safeSize;
    }
  }

  if (!fuzzyNumbersEqual(remainingSize, 0)) {
    for (let index = 0; index < panelConstraints.length; index++) {
      const prevSize = nextLayout[index];
      assert(prevSize != null, `No layout data found for index ${index}`);
      const unsafeSize = prevSize + remainingSize;
      const safeSize = clampPanelSize({
        panelConstraints,
        panelIndex: index,
        size: unsafeSize,
      });
      if (prevSize !== safeSize) {
        remainingSize -= safeSize - prevSize;
        nextLayout[index] = safeSize;
        if (fuzzyNumbersEqual(remainingSize, 0)) {
          break;
        }
      }
    }
  }

  return nextLayout;
}

function debounce<T extends (...args: never[]) => void>(
  callback: T,
  durationMs = 10,
): (...args: Parameters<T>) => void {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  return (...args: Parameters<T>) => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    timeoutId = setTimeout(() => {
      callback(...args);
    }, durationMs);
  };
}

interface SerializedPanelGroupStateEntry {
  expandToSizes: Record<string, number>;
  layout: number[];
}

function initializeDefaultStorage(storageObject: PanelGroupStorage): void {
  try {
    if (typeof localStorage !== "undefined") {
      storageObject.getItem = (name) => localStorage.getItem(name);
      storageObject.setItem = (name, value) => {
        localStorage.setItem(name, value);
      };
    } else {
      throw new Error("localStorage not supported in this environment");
    }
  } catch (error) {
    console.error(error);
    storageObject.getItem = () => null;
    storageObject.setItem = () => {};
  }
}

function getPanelGroupKey(autoSaveId: string): string {
  return `react-resizable-panels:${autoSaveId}`;
}

function getPanelKey(panels: PanelData[]): string {
  return panels
    .map((panel) => {
      const { constraints, id, idIsFromProps, order } = panel;
      if (idIsFromProps) {
        return id;
      }
      return order
        ? `${order}:${JSON.stringify(constraints)}`
        : JSON.stringify(constraints);
    })
    .sort((a, b) => a.localeCompare(b))
    .join(",");
}

function loadSerializedPanelGroupState(
  autoSaveId: string,
  storage: PanelGroupStorage,
): Record<string, SerializedPanelGroupStateEntry> | null {
  try {
    const panelGroupKey = getPanelGroupKey(autoSaveId);
    const serialized = storage.getItem(panelGroupKey);
    if (serialized) {
      const parsed: unknown = JSON.parse(serialized);
      if (typeof parsed === "object" && parsed != null) {
        return parsed as Record<string, SerializedPanelGroupStateEntry>;
      }
    }
  } catch {}
  return null;
}

function loadPanelGroupState(
  autoSaveId: string,
  panels: PanelData[],
  storage: PanelGroupStorage,
): SerializedPanelGroupStateEntry | null {
  const state = loadSerializedPanelGroupState(autoSaveId, storage) ?? {};
  const panelKey = getPanelKey(panels);
  return state[panelKey] ?? null;
}

function savePanelGroupState(
  autoSaveId: string,
  panels: PanelData[],
  panelSizesBeforeCollapse: Map<string, number>,
  sizes: number[],
  storage: PanelGroupStorage,
): void {
  const panelGroupKey = getPanelGroupKey(autoSaveId);
  const panelKey = getPanelKey(panels);
  const state = loadSerializedPanelGroupState(autoSaveId, storage) ?? {};
  state[panelKey] = {
    expandToSizes: Object.fromEntries(panelSizesBeforeCollapse.entries()),
    layout: sizes,
  };
  try {
    storage.setItem(panelGroupKey, JSON.stringify(state));
  } catch (error) {
    console.error(error);
  }
}

// ============================================================================
// ARIA window splitter behaviors
// ============================================================================

interface CommittedGroupValues {
  autoSaveId: string | null;
  direction: Direction;
  dragState: DragState | null;
  id: string;
  keyboardResizeBy: number | null;
  onLayout: PanelGroupOnLayout | null;
  storage: PanelGroupStorage;
}

interface EagerGroupValues {
  layout: number[];
  panelDataArray: PanelData[];
  panelDataArrayChanged: boolean;
}

function useWindowSplitterPanelGroupBehavior({
  committedValuesRef,
  eagerValuesRef,
  groupId,
  layout,
  panelDataArray,
  panelGroupElement,
  setLayout,
}: {
  committedValuesRef: RefObject<CommittedGroupValues>;
  eagerValuesRef: RefObject<EagerGroupValues>;
  groupId: string;
  layout: number[];
  panelDataArray: PanelData[];
  panelGroupElement: HTMLElement | null;
  setLayout: (sizes: number[]) => void;
}): void {
  "use no memo";
  useIsomorphicLayoutEffect(() => {
    if (!panelGroupElement) {
      return;
    }
    const resizeHandleElements = getResizeHandleElementsForGroup(
      groupId,
      panelGroupElement,
    );
    for (let index = 0; index < panelDataArray.length - 1; index++) {
      const { valueMax, valueMin, valueNow } = calculateAriaValues({
        layout,
        panelsArray: panelDataArray,
        pivotIndices: [index, index + 1],
      });
      const resizeHandleElement = resizeHandleElements[index];
      if (resizeHandleElement != null) {
        const panelData = panelDataArray[index];
        assert(panelData, `No panel data found for index "${index}"`);
        resizeHandleElement.setAttribute("aria-controls", panelData.id);
        resizeHandleElement.setAttribute(
          "aria-valuemax",
          "" + Math.round(valueMax),
        );
        resizeHandleElement.setAttribute(
          "aria-valuemin",
          "" + Math.round(valueMin),
        );
        resizeHandleElement.setAttribute(
          "aria-valuenow",
          valueNow != null ? "" + Math.round(valueNow) : "",
        );
      }
    }
    return () => {
      resizeHandleElements.forEach((resizeHandleElement) => {
        resizeHandleElement.removeAttribute("aria-controls");
        resizeHandleElement.removeAttribute("aria-valuemax");
        resizeHandleElement.removeAttribute("aria-valuemin");
        resizeHandleElement.removeAttribute("aria-valuenow");
      });
    };
  }, [groupId, layout, panelDataArray, panelGroupElement]);

  useEffect(() => {
    if (!panelGroupElement) {
      return;
    }
    const eagerValues = eagerValuesRef.current;
    assert(eagerValues, `Eager values not found`);
    const { panelDataArray: currentPanels } = eagerValues;
    const groupElement = getPanelGroupElement(groupId, panelGroupElement);
    assert(groupElement != null, `No group found for id "${groupId}"`);
    const handles = getResizeHandleElementsForGroup(groupId, panelGroupElement);
    assert(handles, `No resize handles found for group id "${groupId}"`);

    const cleanupFunctions = handles.map((handle) => {
      const handleId = handle.getAttribute(DATA_ATTRIBUTES.resizeHandleId);
      assert(handleId, `Resize handle element has no handle id attribute`);
      const [idBefore, idAfter] = getResizeHandlePanelIds(
        groupId,
        handleId,
        currentPanels,
        panelGroupElement,
      );
      if (idBefore == null || idAfter == null) {
        return () => {};
      }
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented) {
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const index = currentPanels.findIndex(
            (panelData) => panelData.id === idBefore,
          );
          if (index >= 0) {
            const panelData = currentPanels[index];
            assert(panelData, `No panel data found for index ${index}`);
            const size = layout[index];
            const {
              collapsedSize = 0,
              collapsible,
              minSize = 0,
            } = panelData.constraints;
            if (size != null && collapsible) {
              const nextLayout = adjustLayoutByDelta({
                delta: fuzzyNumbersEqual(size, collapsedSize)
                  ? minSize - collapsedSize
                  : collapsedSize - size,
                initialLayout: layout,
                panelConstraints: currentPanels.map((p) => p.constraints),
                pivotIndices: determinePivotIndices(
                  groupId,
                  handleId,
                  panelGroupElement,
                ),
                prevLayout: layout,
                trigger: "keyboard",
              });
              if (layout !== nextLayout) {
                setLayout(nextLayout);
              }
            }
          }
        }
      };
      handle.addEventListener("keydown", onKeyDown);
      return () => {
        handle.removeEventListener("keydown", onKeyDown);
      };
    });

    return () => {
      cleanupFunctions.forEach((cleanupFunction) => cleanupFunction());
    };
  }, [
    panelGroupElement,
    committedValuesRef,
    eagerValuesRef,
    groupId,
    layout,
    panelDataArray,
    setLayout,
  ]);
}

function useWindowSplitterResizeHandlerBehavior({
  disabled,
  handleId,
  resizeHandler,
  panelGroupElement,
}: {
  disabled: boolean;
  handleId: string;
  resizeHandler: ResizeHandler | null;
  panelGroupElement: HTMLElement | null;
}): void {
  "use no memo";
  useEffect(() => {
    if (disabled || resizeHandler == null || panelGroupElement == null) {
      return;
    }
    const handleElement = getResizeHandleElement(handleId, panelGroupElement);
    if (handleElement == null) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }
      switch (event.key) {
        case "ArrowDown":
        case "ArrowLeft":
        case "ArrowRight":
        case "ArrowUp":
        case "End":
        case "Home":
          event.preventDefault();
          resizeHandler(event);
          break;
        case "F6": {
          event.preventDefault();
          const groupId = handleElement.getAttribute(DATA_ATTRIBUTES.groupId);
          assert(groupId, `No group element found for id "${groupId}"`);
          const handles = getResizeHandleElementsForGroup(
            groupId,
            panelGroupElement,
          );
          const index = getResizeHandleElementIndex(
            groupId,
            handleId,
            panelGroupElement,
          );
          assert(
            index !== null,
            `No resize element found for id "${handleId}"`,
          );
          const nextIndex = event.shiftKey
            ? index > 0
              ? index - 1
              : handles.length - 1
            : index + 1 < handles.length
              ? index + 1
              : 0;
          handles[nextIndex]?.focus();
          break;
        }
      }
    };
    handleElement.addEventListener("keydown", onKeyDown);
    return () => {
      handleElement.removeEventListener("keydown", onKeyDown);
    };
  }, [panelGroupElement, disabled, handleId, resizeHandler]);
}

// ============================================================================
// Panel
// ============================================================================

function PanelWithForwardedRef({
  children,
  className: classNameFromProps = "",
  collapsedSize,
  collapsible,
  defaultSize,
  forwardedRef,
  id: idFromProps,
  maxSize,
  minSize,
  onCollapse,
  onExpand,
  onResize,
  order,
  style: styleFromProps,
  tagName: Type = "div",
  ...rest
}: PanelProps & {
  forwardedRef: ForwardedRef<ImperativePanelHandle>;
}): ReactElement {
  "use no memo";
  const context = useContext(PanelGroupContext);
  if (context === null) {
    throw Error(
      `Panel components must be rendered within a PanelGroup container`,
    );
  }
  const {
    collapsePanel,
    expandPanel,
    getPanelSize,
    getPanelStyle,
    groupId,
    isPanelCollapsed,
    reevaluatePanelConstraints,
    registerPanel,
    resizePanel,
    unregisterPanel,
  } = context;

  const panelId = useUniqueId(idFromProps);
  const panelDataRef = useRef<PanelData>({
    callbacks: { onCollapse, onExpand, onResize },
    constraints: { collapsedSize, collapsible, defaultSize, maxSize, minSize },
    id: panelId,
    idIsFromProps: idFromProps !== undefined,
    order,
  });

  useIsomorphicLayoutEffect(() => {
    const { callbacks, constraints } = panelDataRef.current;
    const prevConstraints = { ...constraints };
    panelDataRef.current.id = panelId;
    panelDataRef.current.idIsFromProps = idFromProps !== undefined;
    panelDataRef.current.order = order;
    callbacks.onCollapse = onCollapse;
    callbacks.onExpand = onExpand;
    callbacks.onResize = onResize;
    constraints.collapsedSize = collapsedSize;
    constraints.collapsible = collapsible;
    constraints.defaultSize = defaultSize;
    constraints.maxSize = maxSize;
    constraints.minSize = minSize;

    if (
      prevConstraints.collapsedSize !== constraints.collapsedSize ||
      prevConstraints.collapsible !== constraints.collapsible ||
      prevConstraints.maxSize !== constraints.maxSize ||
      prevConstraints.minSize !== constraints.minSize
    ) {
      reevaluatePanelConstraints(panelDataRef.current, prevConstraints);
    }
  });

  useIsomorphicLayoutEffect(() => {
    const panelData = panelDataRef.current;
    registerPanel(panelData);
    return () => {
      unregisterPanel(panelData);
    };
  }, [order, panelId, registerPanel, unregisterPanel]);

  useImperativeHandle(
    forwardedRef,
    () => ({
      collapse: () => {
        collapsePanel(panelDataRef.current);
      },
      expand: (minSizeOverride?: number) => {
        expandPanel(panelDataRef.current, minSizeOverride);
      },
      getId() {
        return panelId;
      },
      getSize() {
        return getPanelSize(panelDataRef.current);
      },
      isCollapsed() {
        return isPanelCollapsed(panelDataRef.current);
      },
      isExpanded() {
        return !isPanelCollapsed(panelDataRef.current);
      },
      resize: (size: number) => {
        resizePanel(panelDataRef.current, size);
      },
    }),
    [
      collapsePanel,
      expandPanel,
      getPanelSize,
      isPanelCollapsed,
      panelId,
      resizePanel,
    ],
  );

  const style = getPanelStyle(panelDataRef.current, defaultSize);
  return createElement(Type, {
    ...rest,
    children,
    className: classNameFromProps,
    id: panelId,
    style: {
      ...style,
      ...styleFromProps,
    },
    [DATA_ATTRIBUTES.groupId]: groupId,
    [DATA_ATTRIBUTES.panel]: "",
    [DATA_ATTRIBUTES.panelCollapsible]: collapsible || undefined,
    [DATA_ATTRIBUTES.panelId]: panelId,
    [DATA_ATTRIBUTES.panelSize]: parseFloat("" + style.flexGrow).toFixed(1),
  });
}

PanelWithForwardedRef.displayName = "Panel";

export const Panel = forwardRef<ImperativePanelHandle, PanelProps>(
  function PanelRender(props, ref) {
    "use no memo";
    return createElement(PanelWithForwardedRef, {
      ...props,
      forwardedRef: ref,
    });
  },
);
Panel.displayName = "forwardRef(Panel)";

// ============================================================================
// PanelGroup
// ============================================================================

const LOCAL_STORAGE_DEBOUNCE_INTERVAL = 100;

const defaultStorage: PanelGroupStorage = {
  getItem: (name) => {
    initializeDefaultStorage(defaultStorage);
    return defaultStorage.getItem(name);
  },
  setItem: (name, value) => {
    initializeDefaultStorage(defaultStorage);
    defaultStorage.setItem(name, value);
  },
};

const debounceMap = new Map<
  string,
  (
    autoSaveId: string,
    panels: PanelData[],
    panelSizesBeforeCollapse: Map<string, number>,
    sizes: number[],
    storage: PanelGroupStorage,
  ) => void
>();

function findPanelDataIndex(
  panelDataArray: PanelData[],
  panelData: PanelData,
): number {
  return panelDataArray.findIndex(
    (prevPanelData) =>
      prevPanelData === panelData || prevPanelData.id === panelData.id,
  );
}

function panelDataHelper(
  panelDataArray: PanelData[],
  panelData: PanelData,
  layout: number[],
): PanelConstraints & {
  panelSize: number | undefined;
  pivotIndices: number[];
} {
  const panelIndex = findPanelDataIndex(panelDataArray, panelData);
  const isLastPanel = panelIndex === panelDataArray.length - 1;
  const pivotIndices = isLastPanel
    ? [panelIndex - 1, panelIndex]
    : [panelIndex, panelIndex + 1];
  const panelSize = layout[panelIndex];
  return {
    ...panelData.constraints,
    panelSize,
    pivotIndices,
  };
}

function PanelGroupWithForwardedRef({
  autoSaveId = null,
  children,
  className: classNameFromProps = "",
  direction,
  forwardedRef,
  id: idFromProps = null,
  onLayout = null,
  keyboardResizeBy = null,
  storage = defaultStorage,
  style: styleFromProps,
  tagName: Type = "div",
  ...rest
}: PanelGroupProps & {
  forwardedRef: ForwardedRef<ImperativePanelGroupHandle>;
}): ReactElement {
  "use no memo";
  const groupId = useUniqueId(idFromProps);
  const panelGroupElementRef = useRef<HTMLElement | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [layout, setLayout] = useState<number[]>([]);
  const forceUpdate = useForceUpdate();
  const panelIdToLastNotifiedSizeMapRef = useRef<Record<string, number>>({});
  const panelSizeBeforeCollapseRef = useRef<Map<string, number>>(new Map());
  const prevDeltaRef = useRef<number>(0);

  const committedValuesRef = useRef<CommittedGroupValues>({
    autoSaveId,
    direction,
    dragState,
    id: groupId,
    keyboardResizeBy,
    onLayout,
    storage,
  });

  const eagerValuesRef = useRef<EagerGroupValues>({
    layout,
    panelDataArray: [],
    panelDataArrayChanged: false,
  });

  useImperativeHandle(
    forwardedRef,
    () => ({
      getId: () => committedValuesRef.current.id,
      getLayout: () => eagerValuesRef.current.layout,
      setLayout: (unsafeLayout: number[]) => {
        const { onLayout: currentOnLayout } = committedValuesRef.current;
        const { layout: prevLayout, panelDataArray } = eagerValuesRef.current;
        const safeLayout = validatePanelGroupLayout({
          layout: unsafeLayout,
          panelConstraints: panelDataArray.map((p) => p.constraints),
        });
        if (!areEqual(prevLayout, safeLayout)) {
          setLayout(safeLayout);
          eagerValuesRef.current.layout = safeLayout;
          if (currentOnLayout) {
            currentOnLayout(safeLayout);
          }
          callPanelCallbacks(
            panelDataArray,
            safeLayout,
            panelIdToLastNotifiedSizeMapRef.current,
          );
        }
      },
    }),
    [],
  );

  useIsomorphicLayoutEffect(() => {
    committedValuesRef.current.autoSaveId = autoSaveId;
    committedValuesRef.current.direction = direction;
    committedValuesRef.current.dragState = dragState;
    committedValuesRef.current.id = groupId;
    committedValuesRef.current.onLayout = onLayout;
    committedValuesRef.current.storage = storage;
  });

  useWindowSplitterPanelGroupBehavior({
    committedValuesRef,
    eagerValuesRef,
    groupId,
    layout,
    panelDataArray: eagerValuesRef.current.panelDataArray,
    setLayout,
    panelGroupElement: panelGroupElementRef.current,
  });

  useEffect(() => {
    const { panelDataArray } = eagerValuesRef.current;
    if (autoSaveId) {
      if (layout.length === 0 || layout.length !== panelDataArray.length) {
        return;
      }
      let debouncedSave = debounceMap.get(autoSaveId);
      if (debouncedSave == null) {
        debouncedSave = debounce(
          savePanelGroupState,
          LOCAL_STORAGE_DEBOUNCE_INTERVAL,
        );
        debounceMap.set(autoSaveId, debouncedSave);
      }
      const clonedPanelDataArray = [...panelDataArray];
      const clonedPanelSizesBeforeCollapse = new Map(
        panelSizeBeforeCollapseRef.current,
      );
      debouncedSave(
        autoSaveId,
        clonedPanelDataArray,
        clonedPanelSizesBeforeCollapse,
        layout,
        storage,
      );
    }
  }, [autoSaveId, layout, storage]);

  const collapsePanel = useCallback((panelData: PanelData) => {
    const { onLayout: currentOnLayout } = committedValuesRef.current;
    const { layout: prevLayout, panelDataArray } = eagerValuesRef.current;
    if (panelData.constraints.collapsible) {
      const panelConstraintsArray = panelDataArray.map((p) => p.constraints);
      const {
        collapsedSize = 0,
        panelSize,
        pivotIndices,
      } = panelDataHelper(panelDataArray, panelData, prevLayout);
      assert(
        panelSize != null,
        `Panel size not found for panel "${panelData.id}"`,
      );
      if (!fuzzyNumbersEqual(panelSize, collapsedSize)) {
        panelSizeBeforeCollapseRef.current.set(panelData.id, panelSize);
        const isLastPanel =
          findPanelDataIndex(panelDataArray, panelData) ===
          panelDataArray.length - 1;
        const delta = isLastPanel
          ? panelSize - collapsedSize
          : collapsedSize - panelSize;
        const nextLayout = adjustLayoutByDelta({
          delta,
          initialLayout: prevLayout,
          panelConstraints: panelConstraintsArray,
          pivotIndices,
          prevLayout,
          trigger: "imperative-api",
        });
        if (!compareLayouts(prevLayout, nextLayout)) {
          setLayout(nextLayout);
          eagerValuesRef.current.layout = nextLayout;
          if (currentOnLayout) {
            currentOnLayout(nextLayout);
          }
          callPanelCallbacks(
            panelDataArray,
            nextLayout,
            panelIdToLastNotifiedSizeMapRef.current,
          );
        }
      }
    }
  }, []);

  const expandPanel = useCallback(
    (panelData: PanelData, minSizeOverride?: number) => {
      const { onLayout: currentOnLayout } = committedValuesRef.current;
      const { layout: prevLayout, panelDataArray } = eagerValuesRef.current;
      if (panelData.constraints.collapsible) {
        const panelConstraintsArray = panelDataArray.map((p) => p.constraints);
        const {
          collapsedSize = 0,
          panelSize = 0,
          minSize: minSizeFromProps = 0,
          pivotIndices,
        } = panelDataHelper(panelDataArray, panelData, prevLayout);
        const minSize = minSizeOverride ?? minSizeFromProps;
        if (fuzzyNumbersEqual(panelSize, collapsedSize)) {
          const prevPanelSize = panelSizeBeforeCollapseRef.current.get(
            panelData.id,
          );
          const baseSize =
            prevPanelSize != null && prevPanelSize >= minSize
              ? prevPanelSize
              : minSize;
          const isLastPanel =
            findPanelDataIndex(panelDataArray, panelData) ===
            panelDataArray.length - 1;
          const delta = isLastPanel
            ? panelSize - baseSize
            : baseSize - panelSize;
          const nextLayout = adjustLayoutByDelta({
            delta,
            initialLayout: prevLayout,
            panelConstraints: panelConstraintsArray,
            pivotIndices,
            prevLayout,
            trigger: "imperative-api",
          });
          if (!compareLayouts(prevLayout, nextLayout)) {
            setLayout(nextLayout);
            eagerValuesRef.current.layout = nextLayout;
            if (currentOnLayout) {
              currentOnLayout(nextLayout);
            }
            callPanelCallbacks(
              panelDataArray,
              nextLayout,
              panelIdToLastNotifiedSizeMapRef.current,
            );
          }
        }
      }
    },
    [],
  );

  const getPanelSize = useCallback((panelData: PanelData) => {
    const { layout: currentLayout, panelDataArray } = eagerValuesRef.current;
    const { panelSize } = panelDataHelper(
      panelDataArray,
      panelData,
      currentLayout,
    );
    assert(
      panelSize != null,
      `Panel size not found for panel "${panelData.id}"`,
    );
    return panelSize;
  }, []);

  const getPanelStyle = useCallback(
    (panelData: PanelData, defaultSize: number | undefined) => {
      const { panelDataArray } = eagerValuesRef.current;
      const panelIndex = findPanelDataIndex(panelDataArray, panelData);
      return computePanelFlexBoxStyle({
        defaultSize,
        dragState,
        layout,
        panelData: panelDataArray,
        panelIndex,
      });
    },
    [dragState, layout],
  );

  const isPanelCollapsed = useCallback((panelData: PanelData) => {
    const { layout: currentLayout, panelDataArray } = eagerValuesRef.current;
    const {
      collapsedSize = 0,
      collapsible,
      panelSize,
    } = panelDataHelper(panelDataArray, panelData, currentLayout);
    assert(
      panelSize != null,
      `Panel size not found for panel "${panelData.id}"`,
    );
    return collapsible === true && fuzzyNumbersEqual(panelSize, collapsedSize);
  }, []);

  const isPanelExpanded = useCallback((panelData: PanelData) => {
    const { layout: currentLayout, panelDataArray } = eagerValuesRef.current;
    const {
      collapsedSize = 0,
      collapsible,
      panelSize,
    } = panelDataHelper(panelDataArray, panelData, currentLayout);
    assert(
      panelSize != null,
      `Panel size not found for panel "${panelData.id}"`,
    );
    return !collapsible || fuzzyCompareNumbers(panelSize, collapsedSize) > 0;
  }, []);

  const registerPanel = useCallback(
    (panelData: PanelData) => {
      const { panelDataArray } = eagerValuesRef.current;
      panelDataArray.push(panelData);
      panelDataArray.sort((panelA, panelB) => {
        const orderA = panelA.order;
        const orderB = panelB.order;
        if (orderA == null && orderB == null) return 0;
        if (orderA == null) return -1;
        if (orderB == null) return 1;
        return orderA - orderB;
      });
      eagerValuesRef.current.panelDataArrayChanged = true;
      forceUpdate();
    },
    [forceUpdate],
  );

  useIsomorphicLayoutEffect(() => {
    if (eagerValuesRef.current.panelDataArrayChanged) {
      eagerValuesRef.current.panelDataArrayChanged = false;
      const {
        autoSaveId: currentAutoSaveId,
        onLayout: currentOnLayout,
        storage: currentStorage,
      } = committedValuesRef.current;
      const { layout: prevLayout, panelDataArray } = eagerValuesRef.current;

      let unsafeLayout: number[] | null = null;
      if (currentAutoSaveId) {
        const state = loadPanelGroupState(
          currentAutoSaveId,
          panelDataArray,
          currentStorage,
        );
        if (state) {
          panelSizeBeforeCollapseRef.current = new Map(
            Object.entries(state.expandToSizes),
          );
          unsafeLayout = state.layout;
        }
      }
      if (unsafeLayout == null) {
        unsafeLayout = calculateUnsafeDefaultLayout({ panelDataArray });
      }

      const nextLayout = validatePanelGroupLayout({
        layout: unsafeLayout,
        panelConstraints: panelDataArray.map((p) => p.constraints),
      });
      if (!areEqual(prevLayout, nextLayout)) {
        setLayout(nextLayout);
        eagerValuesRef.current.layout = nextLayout;
        if (currentOnLayout) {
          currentOnLayout(nextLayout);
        }
        callPanelCallbacks(
          panelDataArray,
          nextLayout,
          panelIdToLastNotifiedSizeMapRef.current,
        );
      }
    }
  });

  useIsomorphicLayoutEffect(() => {
    const eagerValues = eagerValuesRef.current;
    return () => {
      eagerValues.layout = [];
    };
  }, []);

  const registerResizeHandle = useCallback((dragHandleId: string) => {
    let isRTL = false;
    const initialPanelGroupElement = panelGroupElementRef.current;
    if (initialPanelGroupElement) {
      const style = window.getComputedStyle(initialPanelGroupElement, null);
      if (style.getPropertyValue("direction") === "rtl") {
        isRTL = true;
      }
    }
    return function resizeHandler(event: ResizeEvent): void {
      event.preventDefault();
      const panelGroupElement = panelGroupElementRef.current;
      if (!panelGroupElement) {
        return;
      }
      const {
        direction: currentDirection,
        dragState: currentDragState,
        id: currentGroupId,
        keyboardResizeBy: currentKeyboardResizeBy,
        onLayout: currentOnLayout,
      } = committedValuesRef.current;
      const { layout: prevLayout, panelDataArray } = eagerValuesRef.current;
      const initialLayout = currentDragState?.initialLayout;
      const pivotIndices = determinePivotIndices(
        currentGroupId,
        dragHandleId,
        panelGroupElement,
      );
      let delta = calculateDeltaPercentage(
        event,
        dragHandleId,
        currentDirection,
        currentDragState,
        currentKeyboardResizeBy,
        panelGroupElement,
      );
      const isHorizontal = currentDirection === "horizontal";
      if (isHorizontal && isRTL) {
        delta = -delta;
      }
      const panelConstraints = panelDataArray.map((p) => p.constraints);
      const nextLayout = adjustLayoutByDelta({
        delta,
        initialLayout: initialLayout ?? prevLayout,
        panelConstraints,
        pivotIndices,
        prevLayout,
        trigger: isKeyDown(event) ? "keyboard" : "mouse-or-touch",
      });
      const layoutChanged = !compareLayouts(prevLayout, nextLayout);

      if (isPointerEvent(event) || isMouseEvent(event)) {
        if (prevDeltaRef.current != delta) {
          prevDeltaRef.current = delta;
          if (!layoutChanged && delta !== 0) {
            if (isHorizontal) {
              reportConstraintsViolation(
                dragHandleId,
                delta < 0 ? EXCEEDED_HORIZONTAL_MIN : EXCEEDED_HORIZONTAL_MAX,
              );
            } else {
              reportConstraintsViolation(
                dragHandleId,
                delta < 0 ? EXCEEDED_VERTICAL_MIN : EXCEEDED_VERTICAL_MAX,
              );
            }
          } else {
            reportConstraintsViolation(dragHandleId, 0);
          }
        }
      }

      if (layoutChanged) {
        setLayout(nextLayout);
        eagerValuesRef.current.layout = nextLayout;
        if (currentOnLayout) {
          currentOnLayout(nextLayout);
        }
        callPanelCallbacks(
          panelDataArray,
          nextLayout,
          panelIdToLastNotifiedSizeMapRef.current,
        );
      }
    };
  }, []);

  const resizePanel = useCallback(
    (panelData: PanelData, unsafePanelSize: number) => {
      const { onLayout: currentOnLayout } = committedValuesRef.current;
      const { layout: prevLayout, panelDataArray } = eagerValuesRef.current;
      const panelConstraintsArray = panelDataArray.map((p) => p.constraints);
      const { panelSize, pivotIndices } = panelDataHelper(
        panelDataArray,
        panelData,
        prevLayout,
      );
      assert(
        panelSize != null,
        `Panel size not found for panel "${panelData.id}"`,
      );
      const isLastPanel =
        findPanelDataIndex(panelDataArray, panelData) ===
        panelDataArray.length - 1;
      const delta = isLastPanel
        ? panelSize - unsafePanelSize
        : unsafePanelSize - panelSize;
      const nextLayout = adjustLayoutByDelta({
        delta,
        initialLayout: prevLayout,
        panelConstraints: panelConstraintsArray,
        pivotIndices,
        prevLayout,
        trigger: "imperative-api",
      });
      if (!compareLayouts(prevLayout, nextLayout)) {
        setLayout(nextLayout);
        eagerValuesRef.current.layout = nextLayout;
        if (currentOnLayout) {
          currentOnLayout(nextLayout);
        }
        callPanelCallbacks(
          panelDataArray,
          nextLayout,
          panelIdToLastNotifiedSizeMapRef.current,
        );
      }
    },
    [],
  );

  const reevaluatePanelConstraints = useCallback(
    (panelData: PanelData, prevConstraints: PanelConstraints) => {
      const { layout: currentLayout, panelDataArray } = eagerValuesRef.current;
      const {
        collapsedSize: prevCollapsedSize = 0,
        collapsible: prevCollapsible,
      } = prevConstraints;
      const {
        collapsedSize: nextCollapsedSize = 0,
        collapsible: nextCollapsible,
        maxSize: nextMaxSize = 100,
        minSize: nextMinSize = 0,
      } = panelData.constraints;
      const { panelSize: prevPanelSize } = panelDataHelper(
        panelDataArray,
        panelData,
        currentLayout,
      );
      if (prevPanelSize == null) {
        return;
      }
      if (
        prevCollapsible &&
        nextCollapsible &&
        fuzzyNumbersEqual(prevPanelSize, prevCollapsedSize)
      ) {
        if (!fuzzyNumbersEqual(prevCollapsedSize, nextCollapsedSize)) {
          resizePanel(panelData, nextCollapsedSize);
        }
      } else if (prevPanelSize < nextMinSize) {
        resizePanel(panelData, nextMinSize);
      } else if (prevPanelSize > nextMaxSize) {
        resizePanel(panelData, nextMaxSize);
      }
    },
    [resizePanel],
  );

  const startDragging = useCallback(
    (dragHandleId: string, event: ResizeEvent) => {
      const { direction: currentDirection } = committedValuesRef.current;
      const { layout: currentLayout } = eagerValuesRef.current;
      if (!panelGroupElementRef.current) {
        return;
      }
      const handleElement = getResizeHandleElement(
        dragHandleId,
        panelGroupElementRef.current,
      );
      assert(
        handleElement,
        `Drag handle element not found for id "${dragHandleId}"`,
      );
      const initialCursorPosition = getResizeEventCursorPosition(
        currentDirection,
        event,
      );
      setDragState({
        dragHandleId,
        dragHandleRect: handleElement.getBoundingClientRect(),
        initialCursorPosition,
        initialLayout: currentLayout,
      });
    },
    [],
  );

  const stopDragging = useCallback(() => {
    setDragState(null);
  }, []);

  const unregisterPanel = useCallback(
    (panelData: PanelData) => {
      const { panelDataArray } = eagerValuesRef.current;
      const index = findPanelDataIndex(panelDataArray, panelData);
      if (index >= 0) {
        panelDataArray.splice(index, 1);
        delete panelIdToLastNotifiedSizeMapRef.current[panelData.id];
        eagerValuesRef.current.panelDataArrayChanged = true;
        forceUpdate();
      }
    },
    [forceUpdate],
  );

  const context = useMemo<PanelGroupContextValue>(
    () => ({
      collapsePanel,
      direction,
      dragState,
      expandPanel,
      getPanelSize,
      getPanelStyle,
      groupId,
      isPanelCollapsed,
      isPanelExpanded,
      reevaluatePanelConstraints,
      registerPanel,
      registerResizeHandle,
      resizePanel,
      startDragging,
      stopDragging,
      unregisterPanel,
      panelGroupElement: panelGroupElementRef.current,
    }),
    [
      collapsePanel,
      dragState,
      direction,
      expandPanel,
      getPanelSize,
      getPanelStyle,
      groupId,
      isPanelCollapsed,
      isPanelExpanded,
      reevaluatePanelConstraints,
      registerPanel,
      registerResizeHandle,
      resizePanel,
      startDragging,
      stopDragging,
      unregisterPanel,
    ],
  );

  const style: CSSProperties = {
    display: "flex",
    flexDirection: direction === "horizontal" ? "row" : "column",
    height: "100%",
    overflow: "hidden",
    width: "100%",
  };

  return createElement(
    PanelGroupContext.Provider,
    { value: context },
    createElement(Type, {
      ...rest,
      children,
      className: classNameFromProps,
      id: idFromProps ?? undefined,
      ref: panelGroupElementRef,
      style: {
        ...style,
        ...styleFromProps,
      },
      [DATA_ATTRIBUTES.group]: "",
      [DATA_ATTRIBUTES.groupDirection]: direction,
      [DATA_ATTRIBUTES.groupId]: groupId,
    }),
  );
}

PanelGroupWithForwardedRef.displayName = "PanelGroup";

export const PanelGroup = forwardRef<
  ImperativePanelGroupHandle,
  PanelGroupProps
>(function PanelGroupRender(props, ref) {
  "use no memo";
  return createElement(PanelGroupWithForwardedRef, {
    ...props,
    forwardedRef: ref,
  });
});
PanelGroup.displayName = "forwardRef(PanelGroup)";

// ============================================================================
// PanelResizeHandle
// ============================================================================

export function PanelResizeHandle({
  children = null,
  className: classNameFromProps = "",
  disabled = false,
  hitAreaMargins,
  id: idFromProps,
  onBlur,
  onClick,
  onDragging,
  onFocus,
  onPointerDown,
  onPointerUp,
  style: styleFromProps = {},
  tabIndex = 0,
  tagName: Type = "div",
  ...rest
}: PanelResizeHandleProps): ReactElement {
  "use no memo";
  const elementRef = useRef<HTMLElement | null>(null);
  const callbacksRef = useRef({
    onClick,
    onDragging,
    onPointerDown,
    onPointerUp,
  });

  useEffect(() => {
    callbacksRef.current.onClick = onClick;
    callbacksRef.current.onDragging = onDragging;
    callbacksRef.current.onPointerDown = onPointerDown;
    callbacksRef.current.onPointerUp = onPointerUp;
  });

  const panelGroupContext = useContext(PanelGroupContext);
  if (panelGroupContext === null) {
    throw Error(
      `PanelResizeHandle components must be rendered within a PanelGroup container`,
    );
  }
  const {
    direction,
    groupId,
    registerResizeHandle: registerResizeHandleWithParentGroup,
    startDragging,
    stopDragging,
    panelGroupElement,
  } = panelGroupContext;

  const resizeHandleId = useUniqueId(idFromProps);
  const [state, setState] = useState<ResizeHandlerState>("inactive");
  const [isFocused, setIsFocused] = useState(false);
  const [resizeHandler, setResizeHandler] = useState<ResizeHandler | null>(
    null,
  );
  const committedValuesRef = useRef({ state });

  useIsomorphicLayoutEffect(() => {
    committedValuesRef.current.state = state;
  });

  useEffect(() => {
    if (disabled) {
      setResizeHandler(null);
    } else {
      const nextResizeHandler =
        registerResizeHandleWithParentGroup(resizeHandleId);
      setResizeHandler(() => nextResizeHandler);
    }
  }, [disabled, resizeHandleId, registerResizeHandleWithParentGroup]);

  const coarseHitAreaMargins = hitAreaMargins?.coarse ?? 15;
  const fineHitAreaMargins = hitAreaMargins?.fine ?? 5;

  useEffect(() => {
    if (disabled || resizeHandler == null) {
      return;
    }
    const element = elementRef.current;
    assert(element, "Element ref not attached");

    let didMove = false;
    const setResizeHandlerState: SetResizeHandlerState = (
      action,
      isActive,
      event,
    ) => {
      if (!isActive) {
        setState("inactive");
        return;
      }
      switch (action) {
        case "down": {
          setState("drag");
          didMove = false;
          assert(event, 'Expected event to be defined for "down" action');
          startDragging(resizeHandleId, event);
          const {
            onDragging: currentOnDragging,
            onPointerDown: currentOnPointerDown,
          } = callbacksRef.current;
          currentOnDragging?.(true);
          currentOnPointerDown?.();
          break;
        }
        case "move": {
          const { state: currentState } = committedValuesRef.current;
          didMove = true;
          if (currentState !== "drag") {
            setState("hover");
          }
          assert(event, 'Expected event to be defined for "move" action');
          resizeHandler(event);
          break;
        }
        case "up": {
          setState("hover");
          stopDragging();
          const {
            onClick: currentOnClick,
            onDragging: currentOnDragging,
            onPointerUp: currentOnPointerUp,
          } = callbacksRef.current;
          currentOnDragging?.(false);
          currentOnPointerUp?.();
          if (!didMove) {
            currentOnClick?.();
          }
          break;
        }
      }
    };

    return registerResizeHandleInRegistry(
      resizeHandleId,
      element,
      direction,
      { coarse: coarseHitAreaMargins, fine: fineHitAreaMargins },
      setResizeHandlerState,
    );
  }, [
    coarseHitAreaMargins,
    direction,
    disabled,
    fineHitAreaMargins,
    registerResizeHandleWithParentGroup,
    resizeHandleId,
    resizeHandler,
    startDragging,
    stopDragging,
  ]);

  useWindowSplitterResizeHandlerBehavior({
    disabled,
    handleId: resizeHandleId,
    resizeHandler,
    panelGroupElement,
  });

  const style: CSSProperties = {
    touchAction: "none",
    userSelect: "none",
  };

  return createElement(Type, {
    ...rest,
    children,
    className: classNameFromProps,
    id: idFromProps ?? undefined,
    onBlur: () => {
      setIsFocused(false);
      onBlur?.();
    },
    onFocus: () => {
      setIsFocused(true);
      onFocus?.();
    },
    ref: elementRef,
    role: "separator",
    style: {
      ...style,
      ...styleFromProps,
    },
    tabIndex,
    [DATA_ATTRIBUTES.groupDirection]: direction,
    [DATA_ATTRIBUTES.groupId]: groupId,
    [DATA_ATTRIBUTES.resizeHandle]: "",
    [DATA_ATTRIBUTES.resizeHandleActive]:
      state === "drag" ? "pointer" : isFocused ? "keyboard" : undefined,
    [DATA_ATTRIBUTES.resizeHandleEnabled]: !disabled,
    [DATA_ATTRIBUTES.resizeHandleId]: resizeHandleId,
    [DATA_ATTRIBUTES.resizeHandleState]: state,
  });
}

PanelResizeHandle.displayName = "PanelResizeHandle";
