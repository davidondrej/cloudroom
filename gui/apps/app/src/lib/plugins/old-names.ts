import { createElement, type ComponentType } from "react";

const warned = new Set<string>();
const componentAliases = new WeakMap<object, ComponentType<never>>();

export function deprecatedAlias<Args extends unknown[], Result>(
  oldName: string,
  newName: string,
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    if (!warned.has(oldName)) {
      warned.add(oldName);
      console.warn(
        `${oldName} is deprecated; use ${newName}. Removed in bb 0.42`,
      );
    }
    return fn(...args);
  };
}

/** One alias per component, or React would remount it on every render. It warns when it renders, not when it is read. */
export function deprecatedComponentAlias<Props extends object>(
  oldName: string,
  newName: string,
  Component: ComponentType<Props>,
): ComponentType<Props> {
  const known = componentAliases.get(Component);
  if (known !== undefined) return known as ComponentType<Props>;
  const alias = deprecatedAlias(oldName, newName, (props: Props) =>
    createElement(Component, props),
  );
  componentAliases.set(Component, alias);
  return alias;
}

export function deprecatedOriginalAlias(
  Original: ComponentType,
): ComponentType {
  return deprecatedComponentAlias(
    "experimental_Original",
    "Original",
    Original,
  );
}

export function resetDeprecatedAliasWarningsForTests(): void {
  warned.clear();
}
