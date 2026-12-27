/**
 * Browser extensions, page translation and plugin scripts move nodes that React owns, and React then crashes the whole
 * app on `removeChild`. This patches the DOM's own methods once, at startup:
 * - always: a call about a node that is no longer a child here does the sensible thing and doesn't throw;
 * - while plugin code runs ("isolation"): React's nodes stay where they are.
 */
type Method = (this: unknown, ...args: unknown[]) => unknown;

const MAX_LOGGED = 3;
/** React's own marks on the nodes it made (the second one is from React 16). */
const REACT_MARKS = ["__reactFiber$", "__reactInternalInstance$"];

const isolations: { label: string | undefined }[] = [];
let installed = false;
let foreignMutations = 0;
let refusedMoves = 0;

function describeNode(node: Node): string {
  if (node instanceof Element) {
    const { id, localName } = node;
    const testId = node.getAttribute("data-testid");
    const suffix = testId ? `[data-testid=${testId}]` : "";
    return `<${localName}${id && `#${id}`}${suffix}>`;
  }
  return node.nodeType === Node.TEXT_NODE ? "#text" : `#node(${node.nodeType})`;
}

/** True, and logged a few times, when `child` was moved away from `parent` behind React's back. */
function isGone(operation: string, child: Node, parent: Node): boolean {
  if (child.parentNode === parent) return false;
  foreignMutations += 1;
  if (foreignMutations <= MAX_LOGGED) {
    console.warn(
      `[Cloudroom] ${operation}: ${describeNode(child)} is no longer a child of ${describeNode(parent)}. Something outside React moved or removed it (a browser extension, plugin content script, or page translation is the usual cause); the call was suppressed instead of crashing the app.`,
      { node: child, expectedParent: parent, actualParent: child.parentNode },
    );
  }
  return true;
}

function isReactNode(node: Node): boolean {
  return Object.keys(node).some((key) =>
    REACT_MARKS.some((mark) => key.startsWith(mark)),
  );
}

/** True, and logged a few times, when plugin code would take React's `node` to another parent. */
function refusesMove(node: Node | string, target: Node | null): boolean {
  if (typeof node === "string") return false;
  const parent = node.parentNode;
  if (!isReactNode(node) || (parent === target && parent !== null))
    return false;
  // A detached React node going into a React parent is React rendering.
  if (parent === null && target !== null && isReactNode(target)) return false;
  refusedMoves += 1;
  if (refusedMoves <= MAX_LOGGED) {
    const label = isolations.at(-1)?.label;
    const owner =
      label === undefined ? "a plugin content script" : `plugin "${label}"`;
    console.warn(
      `[Cloudroom] ${owner} tried to move ${describeNode(node)} out of React's tree. The move was blocked so the app does not crash when that node is later removed or reordered.`,
      { node, attemptedParent: target, actualParent: parent },
    );
  }
  return true;
}

function enterIsolation(label: string | undefined): () => void {
  const isolation = { label };
  isolations.push(isolation);
  return () => {
    const index = isolations.indexOf(isolation);
    if (index !== -1) isolations.splice(index, 1);
  };
}

function runIsolated<T>(fn: () => T, label: string | undefined): T {
  const leave = enterIsolation(label);
  try {
    return fn();
  } finally {
    leave();
  }
}

/** Isolated until `fn` ends or `signal` aborts: a hanging plugin must not keep the whole app isolated. */
export async function runWithPluginDomIsolationAsync<T>(
  fn: () => T | Promise<T>,
  label?: string,
  signal?: AbortSignal,
): Promise<T> {
  const leave = enterIsolation(label);
  const result = Promise.resolve().then(fn);
  const aborted = new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
  try {
    await Promise.race([result, aborted]);
  } finally {
    leave();
  }
  return result;
}

const isMethod = (value: unknown): value is Method =>
  typeof value === "function";

/** A plugin's callbacks run isolated later too, under the same plugin's name. */
function isolated(callback: unknown): unknown {
  const isolation = isolations.at(-1);
  if (isolation === undefined || !isMethod(callback)) return callback;
  return function (this: unknown, ...args: unknown[]) {
    return runIsolated(() => callback.apply(this, args), isolation.label);
  };
}

/** Not `instanceof`: it can come from another window, or have no prototype. */
const isListener = (value: unknown): value is Method | EventListenerObject =>
  isMethod(value) || (typeof value === "object" && value !== null);

const isolatedListeners = new WeakMap<object, unknown>();

function isolatedListener(listener: unknown): unknown {
  if (isolations.length === 0 || !isListener(listener)) return listener;
  // One per listener, so adding it twice still counts once and removing it works.
  const wrapped =
    isolatedListeners.get(listener) ??
    isolated(
      isMethod(listener)
        ? listener
        : (event: Event) => listener.handleEvent(event),
    );
  isolatedListeners.set(listener, wrapped);
  return wrapped;
}

function patch(
  owner: object,
  name: string,
  createPatch: (native: Method) => unknown,
): void {
  const before = Object.getOwnPropertyDescriptor(owner, name);
  const native: unknown = Reflect.get(owner, name);
  if (before === undefined || !isMethod(native)) return;
  Object.defineProperty(owner, name, {
    configurable: true,
    enumerable: before.enumerable ?? true,
    writable: true,
    value: createPatch(native),
  });
}

type Child = Node | string;

/** When the browser refuses the repair too, there is nothing left to do. */
function attempt(repair: () => void): void {
  try {
    repair();
  } catch {
    // Throwing here is the crash we are here to prevent.
  }
}

function patchNodeRepairs(): void {
  patch(
    Node.prototype,
    "removeChild",
    (native) =>
      function (this: Node, child: Node) {
        return isGone("removeChild", child, this)
          ? child
          : native.call(this, child);
      },
  );
  patch(
    Node.prototype,
    "insertBefore",
    (native) =>
      function (this: Node, node: Node, before: Node | null) {
        if (!before || !isGone("insertBefore", before, this)) {
          return native.call(this, node, before);
        }
        attempt(() => native.call(this, node, null));
        return node;
      },
  );
  patch(
    Node.prototype,
    "replaceChild",
    (native) =>
      function (this: Node, node: Node, old: Node) {
        if (!isGone("replaceChild", old, this)) {
          return native.call(this, node, old);
        }
        attempt(() => {
          if (node.parentNode !== this) this.appendChild(node);
        });
        return old;
      },
  );
}

interface MoveRule {
  owners: readonly object[];
  methods: readonly string[];
  /** Where the nodes would end up. */
  parentOf(self: Node & Range, args: Child[]): Node | null;
  /** Which argument is the moved node. Without it, every argument is one. */
  moved?: number;
  /** What a refused call answers. */
  refused?(args: Child[]): unknown;
}

function getMoveRules(): MoveRule[] {
  const parents = [
    Element.prototype,
    Document.prototype,
    DocumentFragment.prototype,
  ];
  return [
    {
      owners: [Node.prototype],
      methods: ["appendChild", "insertBefore"],
      parentOf: (self) => self,
      moved: 0,
      refused: (args) => args[0],
    },
    {
      owners: [Node.prototype],
      methods: ["replaceChild"],
      parentOf: (self) => self,
      moved: 0,
      refused: (args) => args[1],
    },
    {
      owners: [Element.prototype],
      methods: ["insertAdjacentElement"],
      parentOf: (self, [where]) =>
        /^(beforebegin|afterend)$/iu.test(String(where))
          ? self.parentNode
          : self,
      moved: 1,
      refused: () => null,
    },
    {
      owners: [Range.prototype],
      methods: ["insertNode"],
      parentOf: ({ startContainer }) =>
        startContainer instanceof CharacterData
          ? startContainer.parentNode
          : startContainer,
      moved: 0,
    },
    {
      owners: parents,
      methods: ["append", "prepend", "replaceChildren"],
      parentOf: (self) => self,
    },
    {
      // Text nodes have these too, and never had a guard.
      owners: [Element.prototype],
      methods: ["before", "after", "replaceWith"],
      parentOf: (self) => self.parentNode,
    },
  ];
}

function guardMove(name: string, rule: MoveRule, native: Method): unknown {
  const { moved, parentOf, refused } = rule;
  return function (this: Node & Range, ...args: Child[]) {
    const refuses = (node: Child) =>
      isolations.length > 0 && refusesMove(node, parentOf(this, args));
    if (moved !== undefined) {
      return refuses(args[moved]) ? refused?.(args) : native.apply(this, args);
    }
    const kept = args.filter((node) => !refuses(node));
    // Without nodes only replaceChildren has something to do. (So an empty `replaceWith()` has always done nothing.)
    if (kept.length > 0 || name === "replaceChildren") native.apply(this, kept);
    return undefined;
  };
}

export function installForeignDomMutationGuard(): void {
  if (installed) return;
  installed = true;
  patchNodeRepairs();
  for (const rule of getMoveRules()) {
    for (const owner of rule.owners) {
      for (const name of rule.methods) {
        patch(owner, name, (native) => guardMove(name, rule, native));
      }
    }
  }
  for (const name of ["setTimeout", "setInterval", "queueMicrotask"]) {
    patch(
      globalThis,
      name,
      (native) =>
        function (this: unknown, callback: unknown, ...rest: unknown[]) {
          return native.call(this, isolated(callback), ...rest);
        },
    );
  }
  patch(
    EventTarget.prototype,
    "addEventListener",
    (native) =>
      function (
        this: unknown,
        type: unknown,
        listener: unknown,
        ...options: unknown[]
      ) {
        return native.call(this, type, isolatedListener(listener), ...options);
      },
  );
  patch(
    EventTarget.prototype,
    "removeEventListener",
    (native) =>
      function (
        this: unknown,
        type: unknown,
        listener: unknown,
        ...options: unknown[]
      ) {
        const wrapped = isListener(listener)
          ? isolatedListeners.get(listener)
          : undefined;
        if (wrapped !== undefined) {
          native.call(this, type, wrapped, ...options);
        }
        return native.call(this, type, listener, ...options);
      },
  );
  const NativeObserver = MutationObserver;
  patch(
    globalThis,
    "MutationObserver",
    () =>
      class extends NativeObserver {
        constructor(callback: MutationCallback) {
          super(isolated(callback) as MutationCallback);
        }
      },
  );
}
