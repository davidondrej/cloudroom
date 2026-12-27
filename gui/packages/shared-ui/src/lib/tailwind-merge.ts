/**
 * @license
 * Local TypeScript port of tailwind-merge 3.4.0
 * (https://github.com/dcastil/tailwind-merge), including its twJoin helper
 * derived from clsx 1.2.1 (https://github.com/lukeed/clsx).
 *
 * MIT License
 *
 * Copyright (c) 2021 Dany Castillo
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
 * ---
 *
 * twJoin runtime and ClassNameValue types are derived from clsx 1.2.1:
 *
 * MIT License
 *
 * Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)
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

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ClassNameValue =
  | ClassNameArray
  | string
  | null
  | undefined
  | 0
  | 0n
  | false;
type ClassNameArray = ClassNameValue[];

export interface Config<
  ClassGroupIds extends string,
  ThemeGroupIds extends string,
>
  extends ConfigStaticPart, ConfigGroupsPart<ClassGroupIds, ThemeGroupIds> {}

interface ConfigStaticPart {
  cacheSize: number;
  prefix?: string;
  experimentalParseClassName?(
    param: ExperimentalParseClassNameParam,
  ): ParsedClassName;
}

export interface ExperimentalParseClassNameParam {
  className: string;
  parseClassName(className: string): ParsedClassName;
}

interface ParsedClassName {
  isExternal?: boolean;
  modifiers: string[];
  hasImportantModifier: boolean;
  baseClassName: string;
  maybePostfixModifierPosition: number | undefined;
}

export type { ParsedClassName as ExperimentalParsedClassName };

interface ConfigGroupsPart<
  ClassGroupIds extends string,
  ThemeGroupIds extends string,
> {
  theme: NoInfer<ThemeObject<ThemeGroupIds>>;
  classGroups: NoInfer<Record<ClassGroupIds, ClassGroup<ThemeGroupIds>>>;
  conflictingClassGroups: NoInfer<
    Partial<Record<ClassGroupIds, readonly ClassGroupIds[]>>
  >;
  conflictingClassGroupModifiers: NoInfer<
    Partial<Record<ClassGroupIds, readonly ClassGroupIds[]>>
  >;
  orderSensitiveModifiers: string[];
}

export interface ConfigExtension<
  ClassGroupIds extends string,
  ThemeGroupIds extends string,
> extends Partial<ConfigStaticPart> {
  override?: PartialPartial<ConfigGroupsPart<ClassGroupIds, ThemeGroupIds>>;
  extend?: PartialPartial<ConfigGroupsPart<ClassGroupIds, ThemeGroupIds>>;
}

type PartialPartial<T> = {
  [P in keyof T]?: T[P] extends any[] ? T[P] : Partial<T[P]>;
};

type ThemeObject<ThemeGroupIds extends string> = Record<
  ThemeGroupIds,
  ClassGroup<ThemeGroupIds>
>;
type ClassGroup<ThemeGroupIds extends string> =
  readonly ClassDefinition<ThemeGroupIds>[];
type ClassDefinition<ThemeGroupIds extends string> =
  | string
  | ClassValidator
  | ThemeGetter
  | ClassObject<ThemeGroupIds>;
export type ClassValidator = (classPart: string) => boolean;
interface ThemeGetter {
  (theme: ThemeObject<AnyThemeGroupIds>): ClassGroup<AnyClassGroupIds>;
  isThemeGetter: true;
}
type ClassObject<ThemeGroupIds extends string> = Record<
  string,
  readonly ClassDefinition<ThemeGroupIds>[]
>;

type NoInfer<T> = [T][T extends any ? 0 : never];

export type DefaultThemeGroupIds =
  | "animate"
  | "aspect"
  | "blur"
  | "breakpoint"
  | "color"
  | "container"
  | "drop-shadow"
  | "ease"
  | "font-weight"
  | "font"
  | "inset-shadow"
  | "leading"
  | "perspective"
  | "radius"
  | "shadow"
  | "spacing"
  | "text"
  | "text-shadow"
  | "tracking";

export type DefaultClassGroupIds =
  | "accent"
  | "align-content"
  | "align-items"
  | "align-self"
  | "animate"
  | "appearance"
  | "aspect"
  | "auto-cols"
  | "auto-rows"
  | "backdrop-blur"
  | "backdrop-brightness"
  | "backdrop-contrast"
  | "backdrop-filter"
  | "backdrop-grayscale"
  | "backdrop-hue-rotate"
  | "backdrop-invert"
  | "backdrop-opacity"
  | "backdrop-saturate"
  | "backdrop-sepia"
  | "backface"
  | "basis"
  | "bg-attachment"
  | "bg-blend"
  | "bg-clip"
  | "bg-color"
  | "bg-image"
  | "bg-origin"
  | "bg-position"
  | "bg-repeat"
  | "bg-size"
  | "blur"
  | "border-collapse"
  | "border-color-b"
  | "border-color-e"
  | "border-color-l"
  | "border-color-r"
  | "border-color-s"
  | "border-color-t"
  | "border-color-x"
  | "border-color-y"
  | "border-color"
  | "border-spacing-x"
  | "border-spacing-y"
  | "border-spacing"
  | "border-style"
  | "border-w-b"
  | "border-w-e"
  | "border-w-l"
  | "border-w-r"
  | "border-w-s"
  | "border-w-t"
  | "border-w-x"
  | "border-w-y"
  | "border-w"
  | "bottom"
  | "box-decoration"
  | "box"
  | "break-after"
  | "break-before"
  | "break-inside"
  | "break"
  | "brightness"
  | "caption"
  | "caret-color"
  | "clear"
  | "col-end"
  | "col-start-end"
  | "col-start"
  | "color-scheme"
  | "columns"
  | "container"
  | "content"
  | "contrast"
  | "cursor"
  | "delay"
  | "display"
  | "divide-color"
  | "divide-style"
  | "divide-x-reverse"
  | "divide-x"
  | "divide-y-reverse"
  | "divide-y"
  | "drop-shadow"
  | "drop-shadow-color"
  | "duration"
  | "ease"
  | "end"
  | "field-sizing"
  | "fill"
  | "filter"
  | "flex-direction"
  | "flex-wrap"
  | "flex"
  | "float"
  | "font-family"
  | "font-size"
  | "font-smoothing"
  | "font-stretch"
  | "font-style"
  | "font-weight"
  | "forced-color-adjust"
  | "fvn-figure"
  | "fvn-fraction"
  | "fvn-normal"
  | "fvn-ordinal"
  | "fvn-slashed-zero"
  | "fvn-spacing"
  | "gap-x"
  | "gap-y"
  | "gap"
  | "gradient-from-pos"
  | "gradient-from"
  | "gradient-to-pos"
  | "gradient-to"
  | "gradient-via-pos"
  | "gradient-via"
  | "grayscale"
  | "grid-cols"
  | "grid-flow"
  | "grid-rows"
  | "grow"
  | "h"
  | "hue-rotate"
  | "hyphens"
  | "indent"
  | "inset-ring-color"
  | "inset-ring-w"
  | "inset-shadow-color"
  | "inset-shadow"
  | "inset-x"
  | "inset-y"
  | "inset"
  | "invert"
  | "isolation"
  | "justify-content"
  | "justify-items"
  | "justify-self"
  | "leading"
  | "left"
  | "line-clamp"
  | "list-image"
  | "list-style-position"
  | "list-style-type"
  | "m"
  | "mask-clip"
  | "mask-composite"
  | "mask-image-b-from-color"
  | "mask-image-b-from-pos"
  | "mask-image-b-to-color"
  | "mask-image-b-to-pos"
  | "mask-image-conic-from-color"
  | "mask-image-conic-from-pos"
  | "mask-image-conic-pos"
  | "mask-image-conic-to-color"
  | "mask-image-conic-to-pos"
  | "mask-image-l-from-color"
  | "mask-image-l-from-pos"
  | "mask-image-l-to-color"
  | "mask-image-l-to-pos"
  | "mask-image-linear-from-color"
  | "mask-image-linear-from-pos"
  | "mask-image-linear-pos"
  | "mask-image-linear-to-color"
  | "mask-image-linear-to-pos"
  | "mask-image-r-from-color"
  | "mask-image-r-from-pos"
  | "mask-image-r-to-color"
  | "mask-image-r-to-pos"
  | "mask-image-radial-from-color"
  | "mask-image-radial-from-pos"
  | "mask-image-radial-pos"
  | "mask-image-radial-shape"
  | "mask-image-radial-size"
  | "mask-image-radial-to-color"
  | "mask-image-radial-to-pos"
  | "mask-image-radial"
  | "mask-image-t-from-color"
  | "mask-image-t-from-pos"
  | "mask-image-t-to-color"
  | "mask-image-t-to-pos"
  | "mask-image-x-from-color"
  | "mask-image-x-from-pos"
  | "mask-image-x-to-color"
  | "mask-image-x-to-pos"
  | "mask-image-y-from-color"
  | "mask-image-y-from-pos"
  | "mask-image-y-to-color"
  | "mask-image-y-to-pos"
  | "mask-image"
  | "mask-mode"
  | "mask-origin"
  | "mask-position"
  | "mask-repeat"
  | "mask-size"
  | "mask-type"
  | "max-h"
  | "max-w"
  | "mb"
  | "me"
  | "min-h"
  | "min-w"
  | "mix-blend"
  | "ml"
  | "mr"
  | "ms"
  | "mt"
  | "mx"
  | "my"
  | "object-fit"
  | "object-position"
  | "opacity"
  | "order"
  | "outline-color"
  | "outline-offset"
  | "outline-style"
  | "outline-w"
  | "overflow-x"
  | "overflow-y"
  | "overflow"
  | "overscroll-x"
  | "overscroll-y"
  | "overscroll"
  | "p"
  | "pb"
  | "pe"
  | "perspective-origin"
  | "perspective"
  | "pl"
  | "place-content"
  | "place-items"
  | "place-self"
  | "placeholder-color"
  | "pointer-events"
  | "position"
  | "pr"
  | "ps"
  | "pt"
  | "px"
  | "py"
  | "resize"
  | "right"
  | "ring-color"
  | "ring-offset-color"
  | "ring-offset-w"
  | "ring-w-inset"
  | "ring-w"
  | "rotate-x"
  | "rotate-y"
  | "rotate-z"
  | "rotate"
  | "rounded-b"
  | "rounded-bl"
  | "rounded-br"
  | "rounded-e"
  | "rounded-ee"
  | "rounded-es"
  | "rounded-l"
  | "rounded-r"
  | "rounded-s"
  | "rounded-se"
  | "rounded-ss"
  | "rounded-t"
  | "rounded-tl"
  | "rounded-tr"
  | "rounded"
  | "row-end"
  | "row-start-end"
  | "row-start"
  | "saturate"
  | "scale-3d"
  | "scale-x"
  | "scale-y"
  | "scale-z"
  | "scale"
  | "scroll-behavior"
  | "scroll-m"
  | "scroll-mb"
  | "scroll-me"
  | "scroll-ml"
  | "scroll-mr"
  | "scroll-ms"
  | "scroll-mt"
  | "scroll-mx"
  | "scroll-my"
  | "scroll-p"
  | "scroll-pb"
  | "scroll-pe"
  | "scroll-pl"
  | "scroll-pr"
  | "scroll-ps"
  | "scroll-pt"
  | "scroll-px"
  | "scroll-py"
  | "select"
  | "sepia"
  | "shadow-color"
  | "shadow"
  | "shrink"
  | "size"
  | "skew-x"
  | "skew-y"
  | "skew"
  | "snap-align"
  | "snap-stop"
  | "snap-strictness"
  | "snap-type"
  | "space-x-reverse"
  | "space-x"
  | "space-y-reverse"
  | "space-y"
  | "sr"
  | "start"
  | "stroke-w"
  | "stroke"
  | "table-layout"
  | "text-alignment"
  | "text-color"
  | "text-decoration-color"
  | "text-decoration-style"
  | "text-decoration-thickness"
  | "text-decoration"
  | "text-overflow"
  | "text-shadow"
  | "text-shadow-color"
  | "text-transform"
  | "text-wrap"
  | "top"
  | "touch-pz"
  | "touch-x"
  | "touch-y"
  | "touch"
  | "tracking"
  | "transform-origin"
  | "transform-style"
  | "transform"
  | "transition-behavior"
  | "transition"
  | "translate-none"
  | "translate-x"
  | "translate-y"
  | "translate-z"
  | "translate"
  | "underline-offset"
  | "vertical-align"
  | "visibility"
  | "w"
  | "whitespace"
  | "will-change"
  | "wrap"
  | "z";

type AnyClassGroupIds = string;
type AnyThemeGroupIds = string;
type AnyConfig = Config<AnyClassGroupIds, AnyThemeGroupIds>;

type CreateConfigFirst = () => AnyConfig;
type CreateConfigSubsequent = (config: AnyConfig) => AnyConfig;
type TailwindMerge = (...classLists: ClassNameValue[]) => string;

// ---------------------------------------------------------------------------
// Core utilities
// ---------------------------------------------------------------------------

const concatArrays = <T, U>(
  array1: readonly T[],
  array2: readonly U[],
): readonly (T | U)[] => {
  const combinedArray: (T | U)[] = new Array(array1.length + array2.length);
  for (let i = 0; i < array1.length; i++) {
    combinedArray[i] = array1[i]!;
  }
  for (let i = 0; i < array2.length; i++) {
    combinedArray[array1.length + i] = array2[i]!;
  }
  return combinedArray;
};

interface ClassPartObject {
  nextPart: Map<string, ClassPartObject>;
  validators: ClassValidatorObject[] | null;
  classGroupId: AnyClassGroupIds | undefined;
}

interface ClassValidatorObject {
  classGroupId: AnyClassGroupIds;
  validator: ClassValidator;
}

const createClassValidatorObject = (
  classGroupId: AnyClassGroupIds,
  validator: ClassValidator,
): ClassValidatorObject => ({
  classGroupId,
  validator,
});

const createClassPartObject = (
  nextPart: Map<string, ClassPartObject> = new Map(),
  validators: ClassValidatorObject[] | null = null,
  classGroupId?: AnyClassGroupIds,
): ClassPartObject => ({
  nextPart,
  validators,
  classGroupId,
});

const CLASS_PART_SEPARATOR = "-";
const EMPTY_CONFLICTS: readonly AnyClassGroupIds[] = [];
const ARBITRARY_PROPERTY_PREFIX = "arbitrary..";

const createClassGroupUtils = (config: AnyConfig) => {
  const classMap = createClassMap(config);
  const { conflictingClassGroups, conflictingClassGroupModifiers } = config;

  const getClassGroupId = (className: string) => {
    if (className.startsWith("[") && className.endsWith("]")) {
      return getGroupIdForArbitraryProperty(className);
    }

    const classParts = className.split(CLASS_PART_SEPARATOR);
    const startIndex = classParts[0] === "" && classParts.length > 1 ? 1 : 0;
    return getGroupRecursive(classParts, startIndex, classMap);
  };

  const getConflictingClassGroupIds = (
    classGroupId: AnyClassGroupIds,
    hasPostfixModifier: boolean,
  ): readonly AnyClassGroupIds[] => {
    if (hasPostfixModifier) {
      const modifierConflicts = conflictingClassGroupModifiers[classGroupId];
      const baseConflicts = conflictingClassGroups[classGroupId];

      if (modifierConflicts) {
        if (baseConflicts) {
          return concatArrays(baseConflicts, modifierConflicts);
        }
        return modifierConflicts;
      }
      return baseConflicts || EMPTY_CONFLICTS;
    }

    return conflictingClassGroups[classGroupId] || EMPTY_CONFLICTS;
  };

  return {
    getClassGroupId,
    getConflictingClassGroupIds,
  };
};

const getGroupRecursive = (
  classParts: string[],
  startIndex: number,
  classPartObject: ClassPartObject,
): AnyClassGroupIds | undefined => {
  const classPathsLength = classParts.length - startIndex;
  if (classPathsLength === 0) {
    return classPartObject.classGroupId;
  }

  const currentClassPart = classParts[startIndex]!;
  const nextClassPartObject = classPartObject.nextPart.get(currentClassPart);

  if (nextClassPartObject) {
    const result = getGroupRecursive(
      classParts,
      startIndex + 1,
      nextClassPartObject,
    );
    if (result) return result;
  }

  const classPartValidators = classPartObject.validators;
  if (classPartValidators === null) {
    return undefined;
  }

  const classRest =
    startIndex === 0
      ? classParts.join(CLASS_PART_SEPARATOR)
      : classParts.slice(startIndex).join(CLASS_PART_SEPARATOR);
  const validatorsLength = classPartValidators.length;

  for (let i = 0; i < validatorsLength; i++) {
    const validatorObj = classPartValidators[i]!;
    if (validatorObj.validator(classRest)) {
      return validatorObj.classGroupId;
    }
  }

  return undefined;
};

const getGroupIdForArbitraryProperty = (
  className: string,
): AnyClassGroupIds | undefined => {
  const content = className.slice(1, -1);
  const colonIndex = content.indexOf(":");
  if (colonIndex === -1) return undefined;
  const property = content.slice(0, colonIndex);
  return property ? ARBITRARY_PROPERTY_PREFIX + property : undefined;
};

const createClassMap = (config: Config<AnyClassGroupIds, AnyThemeGroupIds>) => {
  const { theme, classGroups } = config;
  return processClassGroups(classGroups, theme);
};

const processClassGroups = (
  classGroups: Record<AnyClassGroupIds, ClassGroup<AnyThemeGroupIds>>,
  theme: ThemeObject<AnyThemeGroupIds>,
): ClassPartObject => {
  const classMap = createClassPartObject();

  for (const classGroupId in classGroups) {
    const group = classGroups[classGroupId]!;
    processClassesRecursively(group, classMap, classGroupId, theme);
  }

  return classMap;
};

const processClassesRecursively = (
  classGroup: ClassGroup<AnyThemeGroupIds>,
  classPartObject: ClassPartObject,
  classGroupId: AnyClassGroupIds,
  theme: ThemeObject<AnyThemeGroupIds>,
) => {
  const len = classGroup.length;
  for (let i = 0; i < len; i++) {
    const classDefinition = classGroup[i]!;
    processClassDefinition(
      classDefinition,
      classPartObject,
      classGroupId,
      theme,
    );
  }
};

const processClassDefinition = (
  classDefinition: ClassGroup<AnyThemeGroupIds>[number],
  classPartObject: ClassPartObject,
  classGroupId: AnyClassGroupIds,
  theme: ThemeObject<AnyThemeGroupIds>,
) => {
  if (typeof classDefinition === "string") {
    processStringDefinition(classDefinition, classPartObject, classGroupId);
    return;
  }

  if (typeof classDefinition === "function") {
    processFunctionDefinition(
      classDefinition,
      classPartObject,
      classGroupId,
      theme,
    );
    return;
  }

  processObjectDefinition(
    classDefinition as Record<string, ClassGroup<AnyThemeGroupIds>>,
    classPartObject,
    classGroupId,
    theme,
  );
};

const processStringDefinition = (
  classDefinition: string,
  classPartObject: ClassPartObject,
  classGroupId: AnyClassGroupIds,
) => {
  const classPartObjectToEdit =
    classDefinition === ""
      ? classPartObject
      : getPart(classPartObject, classDefinition);
  classPartObjectToEdit.classGroupId = classGroupId;
};

const processFunctionDefinition = (
  classDefinition: ClassValidator | ThemeGetter,
  classPartObject: ClassPartObject,
  classGroupId: AnyClassGroupIds,
  theme: ThemeObject<AnyThemeGroupIds>,
) => {
  if (isThemeGetter(classDefinition)) {
    processClassesRecursively(
      classDefinition(theme),
      classPartObject,
      classGroupId,
      theme,
    );
    return;
  }

  if (classPartObject.validators === null) {
    classPartObject.validators = [];
  }
  classPartObject.validators.push(
    createClassValidatorObject(classGroupId, classDefinition),
  );
};

const processObjectDefinition = (
  classDefinition: Record<string, ClassGroup<AnyThemeGroupIds>>,
  classPartObject: ClassPartObject,
  classGroupId: AnyClassGroupIds,
  theme: ThemeObject<AnyThemeGroupIds>,
) => {
  const entries = Object.entries(classDefinition);
  const len = entries.length;
  for (let i = 0; i < len; i++) {
    const [key, value] = entries[i]!;
    processClassesRecursively(
      value,
      getPart(classPartObject, key),
      classGroupId,
      theme,
    );
  }
};

const getPart = (
  classPartObject: ClassPartObject,
  path: string,
): ClassPartObject => {
  let current = classPartObject;
  const parts = path.split(CLASS_PART_SEPARATOR);
  const len = parts.length;

  for (let i = 0; i < len; i++) {
    const part = parts[i]!;

    let next = current.nextPart.get(part);
    if (!next) {
      next = createClassPartObject();
      current.nextPart.set(part, next);
    }
    current = next;
  }

  return current;
};

const isThemeGetter = (
  func: ClassValidator | ThemeGetter,
): func is ThemeGetter =>
  "isThemeGetter" in func && func.isThemeGetter === true;

// ---------------------------------------------------------------------------
// LRU cache
// ---------------------------------------------------------------------------

interface LruCache<Key extends string, Value> {
  get(key: Key): Value | undefined;
  set(key: Key, value: Value): void;
}

const createLruCache = <Key extends string, Value>(
  maxCacheSize: number,
): LruCache<Key, Value> => {
  if (maxCacheSize < 1) {
    return {
      get: () => undefined,
      set: () => {},
    };
  }

  let cacheSize = 0;
  let cache: Record<Key, Value> = Object.create(null);
  let previousCache: Record<Key, Value> = Object.create(null);

  const update = (key: Key, value: Value) => {
    cache[key] = value;
    cacheSize++;

    if (cacheSize > maxCacheSize) {
      cacheSize = 0;
      previousCache = cache;
      cache = Object.create(null);
    }
  };

  return {
    get(key) {
      let value = cache[key];

      if (value !== undefined) {
        return value;
      }
      if ((value = previousCache[key]) !== undefined) {
        update(key, value);
        return value;
      }
      return undefined;
    },
    set(key, value) {
      if (key in cache) {
        cache[key] = value;
      } else {
        update(key, value);
      }
    },
  };
};

// ---------------------------------------------------------------------------
// Class-name parser, modifier sorting, and merging
// ---------------------------------------------------------------------------

const IMPORTANT_MODIFIER = "!";
const MODIFIER_SEPARATOR = ":";
const EMPTY_MODIFIERS: string[] = [];

const createResultObject = (
  modifiers: string[],
  hasImportantModifier: boolean,
  baseClassName: string,
  maybePostfixModifierPosition?: number,
  isExternal?: boolean,
): ParsedClassName =>
  ({
    modifiers,
    hasImportantModifier,
    baseClassName,
    maybePostfixModifierPosition,
    isExternal,
  }) as ParsedClassName;

const createParseClassName = (config: AnyConfig) => {
  const { prefix, experimentalParseClassName } = config;

  let parseClassName = (className: string): ParsedClassName => {
    const modifiers: string[] = [];

    let bracketDepth = 0;
    let parenDepth = 0;
    let modifierStart = 0;
    let postfixModifierPosition: number | undefined;

    const len = className.length;
    for (let index = 0; index < len; index++) {
      const currentCharacter = className[index]!;

      if (bracketDepth === 0 && parenDepth === 0) {
        if (currentCharacter === MODIFIER_SEPARATOR) {
          modifiers.push(className.slice(modifierStart, index));
          modifierStart = index + 1;
          continue;
        }

        if (currentCharacter === "/") {
          postfixModifierPosition = index;
          continue;
        }
      }

      if (currentCharacter === "[") bracketDepth++;
      else if (currentCharacter === "]") bracketDepth--;
      else if (currentCharacter === "(") parenDepth++;
      else if (currentCharacter === ")") parenDepth--;
    }

    const baseClassNameWithImportantModifier =
      modifiers.length === 0 ? className : className.slice(modifierStart);

    let baseClassName = baseClassNameWithImportantModifier;
    let hasImportantModifier = false;

    if (baseClassNameWithImportantModifier.endsWith(IMPORTANT_MODIFIER)) {
      baseClassName = baseClassNameWithImportantModifier.slice(0, -1);
      hasImportantModifier = true;
    } else if (
      baseClassNameWithImportantModifier.startsWith(IMPORTANT_MODIFIER)
    ) {
      baseClassName = baseClassNameWithImportantModifier.slice(1);
      hasImportantModifier = true;
    }

    const maybePostfixModifierPosition =
      postfixModifierPosition && postfixModifierPosition > modifierStart
        ? postfixModifierPosition - modifierStart
        : undefined;

    return createResultObject(
      modifiers,
      hasImportantModifier,
      baseClassName,
      maybePostfixModifierPosition,
    );
  };

  if (prefix) {
    const fullPrefix = prefix + MODIFIER_SEPARATOR;
    const parseClassNameOriginal = parseClassName;
    parseClassName = (className: string) =>
      className.startsWith(fullPrefix)
        ? parseClassNameOriginal(className.slice(fullPrefix.length))
        : createResultObject(
            EMPTY_MODIFIERS,
            false,
            className,
            undefined,
            true,
          );
  }

  if (experimentalParseClassName) {
    const parseClassNameOriginal = parseClassName;
    parseClassName = (className: string) =>
      experimentalParseClassName({
        className,
        parseClassName: parseClassNameOriginal,
      });
  }

  return parseClassName;
};

const createSortModifiers = (config: AnyConfig) => {
  const modifierWeights = new Map<string, number>();

  config.orderSensitiveModifiers.forEach((mod, index) => {
    modifierWeights.set(mod, 1000000 + index);
  });

  return (modifiers: readonly string[]): string[] => {
    const result: string[] = [];
    let currentSegment: string[] = [];

    for (let i = 0; i < modifiers.length; i++) {
      const modifier = modifiers[i]!;
      const isArbitrary = modifier[0] === "[";
      const isOrderSensitive = modifierWeights.has(modifier);

      if (isArbitrary || isOrderSensitive) {
        if (currentSegment.length > 0) {
          currentSegment.sort();
          result.push(...currentSegment);
          currentSegment = [];
        }
        result.push(modifier);
      } else {
        currentSegment.push(modifier);
      }
    }

    if (currentSegment.length > 0) {
      currentSegment.sort();
      result.push(...currentSegment);
    }

    return result;
  };
};

const createConfigUtils = (config: AnyConfig) => ({
  cache: createLruCache<string, string>(config.cacheSize),
  parseClassName: createParseClassName(config),
  sortModifiers: createSortModifiers(config),
  ...createClassGroupUtils(config),
});

type ConfigUtils = ReturnType<typeof createConfigUtils>;

const SPLIT_CLASSES_REGEX = /\s+/;

const mergeClassList = (classList: string, configUtils: ConfigUtils) => {
  const {
    parseClassName,
    getClassGroupId,
    getConflictingClassGroupIds,
    sortModifiers,
  } = configUtils;

  const classGroupsInConflict: string[] = [];
  const classNames = classList.trim().split(SPLIT_CLASSES_REGEX);

  let result = "";

  for (let index = classNames.length - 1; index >= 0; index -= 1) {
    const originalClassName = classNames[index]!;

    const {
      isExternal,
      modifiers,
      hasImportantModifier,
      baseClassName,
      maybePostfixModifierPosition,
    } = parseClassName(originalClassName);

    if (isExternal) {
      result = originalClassName + (result.length > 0 ? " " + result : result);
      continue;
    }

    let hasPostfixModifier = !!maybePostfixModifierPosition;
    let classGroupId = getClassGroupId(
      hasPostfixModifier
        ? baseClassName.substring(0, maybePostfixModifierPosition)
        : baseClassName,
    );

    if (!classGroupId) {
      if (!hasPostfixModifier) {
        result =
          originalClassName + (result.length > 0 ? " " + result : result);
        continue;
      }

      classGroupId = getClassGroupId(baseClassName);

      if (!classGroupId) {
        result =
          originalClassName + (result.length > 0 ? " " + result : result);
        continue;
      }

      hasPostfixModifier = false;
    }

    const variantModifier =
      modifiers.length === 0
        ? ""
        : modifiers.length === 1
          ? modifiers[0]!
          : sortModifiers(modifiers).join(":");

    const modifierId = hasImportantModifier
      ? variantModifier + IMPORTANT_MODIFIER
      : variantModifier;

    const classId = modifierId + classGroupId;

    if (classGroupsInConflict.indexOf(classId) > -1) {
      continue;
    }

    classGroupsInConflict.push(classId);

    const conflictGroups = getConflictingClassGroupIds(
      classGroupId,
      hasPostfixModifier,
    );
    for (let i = 0; i < conflictGroups.length; ++i) {
      const group = conflictGroups[i]!;
      classGroupsInConflict.push(modifierId + group);
    }

    result = originalClassName + (result.length > 0 ? " " + result : result);
  }

  return result;
};

// ---------------------------------------------------------------------------
// Public helpers: twJoin, createTailwindMerge, fromTheme, validators
// ---------------------------------------------------------------------------

export const twJoin = (...classLists: ClassNameValue[]): string => {
  let index = 0;
  let argument: ClassNameValue;
  let resolvedValue: string;
  let string = "";

  while (index < classLists.length) {
    if ((argument = classLists[index++])) {
      if ((resolvedValue = toValue(argument))) {
        string && (string += " ");
        string += resolvedValue;
      }
    }
  }
  return string;
};

const toValue = (mix: ClassNameArray | string): string => {
  if (typeof mix === "string") {
    return mix;
  }

  let resolvedValue: string;
  let string = "";

  for (let k = 0; k < mix.length; k++) {
    if (mix[k]) {
      if ((resolvedValue = toValue(mix[k] as ClassNameArray | string))) {
        string && (string += " ");
        string += resolvedValue;
      }
    }
  }

  return string;
};

export const createTailwindMerge = (
  createConfigFirst: CreateConfigFirst,
  ...createConfigRest: CreateConfigSubsequent[]
): TailwindMerge => {
  let configUtils: ConfigUtils;
  let cacheGet: ConfigUtils["cache"]["get"];
  let cacheSet: ConfigUtils["cache"]["set"];
  let functionToCall: (classList: string) => string;

  const initTailwindMerge = (classList: string) => {
    const config = createConfigRest.reduce(
      (previousConfig, createConfigCurrent) =>
        createConfigCurrent(previousConfig),
      createConfigFirst() as AnyConfig,
    );

    configUtils = createConfigUtils(config);
    cacheGet = configUtils.cache.get;
    cacheSet = configUtils.cache.set;
    functionToCall = tailwindMerge;

    return tailwindMerge(classList);
  };

  const tailwindMerge = (classList: string) => {
    const cachedResult = cacheGet(classList);

    if (cachedResult) {
      return cachedResult;
    }

    const result = mergeClassList(classList, configUtils);
    cacheSet(classList, result);

    return result;
  };

  functionToCall = initTailwindMerge;

  return (...args: ClassNameValue[]) => functionToCall(twJoin(...args));
};

const fallbackThemeArr: ThemeObject<DefaultThemeGroupIds>[DefaultThemeGroupIds] =
  [];

export const fromTheme = <
  AdditionalThemeGroupIds extends string = never,
  DefaultThemeGroupIdsInner extends string = DefaultThemeGroupIds,
>(
  key: NoInfer<DefaultThemeGroupIdsInner | AdditionalThemeGroupIds>,
): ThemeGetter => {
  const themeGetter = (
    theme: ThemeObject<DefaultThemeGroupIdsInner | AdditionalThemeGroupIds>,
  ) => theme[key] || fallbackThemeArr;

  themeGetter.isThemeGetter = true as const;

  return themeGetter;
};

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

const arbitraryValueRegex = /^\[(?:(\w[\w-]*):)?(.+)\]$/i;
const arbitraryVariableRegex = /^\((?:(\w[\w-]*):)?(.+)\)$/i;
const fractionRegex = /^\d+\/\d+$/;
const tshirtUnitRegex = /^(\d+(\.\d+)?)?(xs|sm|md|lg|xl)$/;
const lengthUnitRegex =
  /\d+(%|px|r?em|[sdl]?v([hwib]|min|max)|pt|pc|in|cm|mm|cap|ch|ex|r?lh|cq(w|h|i|b|min|max))|\b(calc|min|max|clamp)\(.+\)|^0$/;
const colorFunctionRegex = /^(rgba?|hsla?|hwb|(ok)?(lab|lch)|color-mix)\(.+\)$/;
const shadowRegex =
  /^(inset_)?-?((\d+)?\.?(\d+)[a-z]+|0)_-?((\d+)?\.?(\d+)[a-z]+|0)/;
const imageRegex =
  /^(url|image|image-set|cross-fade|element|(repeating-)?(linear|radial|conic)-gradient)\(.+\)$/;

const isFraction = (value: string) => fractionRegex.test(value);
const isNumber = (value: string) => !!value && !Number.isNaN(Number(value));
const isInteger = (value: string) => !!value && Number.isInteger(Number(value));
const isPercent = (value: string) =>
  value.endsWith("%") && isNumber(value.slice(0, -1));
const isTshirtSize = (value: string) => tshirtUnitRegex.test(value);
const isAny = () => true;

const isLengthOnly = (value: string) =>
  lengthUnitRegex.test(value) && !colorFunctionRegex.test(value);
const isNever = () => false;
const isShadow = (value: string) => shadowRegex.test(value);
const isImage = (value: string) => imageRegex.test(value);

const isAnyNonArbitrary = (value: string) =>
  !isArbitraryValue(value) && !isArbitraryVariable(value);
const isArbitrarySize = (value: string) =>
  getIsArbitraryValue(value, isLabelSize, isNever);
const isArbitraryValue = (value: string) => arbitraryValueRegex.test(value);
const isArbitraryLength = (value: string) =>
  getIsArbitraryValue(value, isLabelLength, isLengthOnly);
const isArbitraryNumber = (value: string) =>
  getIsArbitraryValue(value, isLabelNumber, isNumber);
const isArbitraryPosition = (value: string) =>
  getIsArbitraryValue(value, isLabelPosition, isNever);
const isArbitraryImage = (value: string) =>
  getIsArbitraryValue(value, isLabelImage, isImage);
const isArbitraryShadow = (value: string) =>
  getIsArbitraryValue(value, isLabelShadow, isShadow);
const isArbitraryVariable = (value: string) =>
  arbitraryVariableRegex.test(value);
const isArbitraryVariableLength = (value: string) =>
  getIsArbitraryVariable(value, isLabelLength);
const isArbitraryVariableFamilyName = (value: string) =>
  getIsArbitraryVariable(value, isLabelFamilyName);
const isArbitraryVariablePosition = (value: string) =>
  getIsArbitraryVariable(value, isLabelPosition);
const isArbitraryVariableSize = (value: string) =>
  getIsArbitraryVariable(value, isLabelSize);
const isArbitraryVariableImage = (value: string) =>
  getIsArbitraryVariable(value, isLabelImage);
const isArbitraryVariableShadow = (value: string) =>
  getIsArbitraryVariable(value, isLabelShadow, true);

const getIsArbitraryValue = (
  value: string,
  testLabel: (label: string) => boolean,
  testValue: (value: string) => boolean,
) => {
  const result = arbitraryValueRegex.exec(value);
  if (result) {
    if (result[1]) {
      return testLabel(result[1]);
    }
    return testValue(result[2]!);
  }
  return false;
};

const getIsArbitraryVariable = (
  value: string,
  testLabel: (label: string) => boolean,
  shouldMatchNoLabel = false,
) => {
  const result = arbitraryVariableRegex.exec(value);
  if (result) {
    if (result[1]) {
      return testLabel(result[1]);
    }
    return shouldMatchNoLabel;
  }
  return false;
};

const isLabelPosition = (label: string) =>
  label === "position" || label === "percentage";
const isLabelImage = (label: string) => label === "image" || label === "url";
const isLabelSize = (label: string) =>
  label === "length" || label === "size" || label === "bg-size";
const isLabelLength = (label: string) => label === "length";
const isLabelNumber = (label: string) => label === "number";
const isLabelFamilyName = (label: string) => label === "family-name";
const isLabelShadow = (label: string) => label === "shadow";

export const validators = /*#__PURE__*/ Object.defineProperty(
  Object.assign(Object.create(null) as Record<string, never>, {
    isAny,
    isAnyNonArbitrary,
    isArbitraryImage,
    isArbitraryLength,
    isArbitraryNumber,
    isArbitraryPosition,
    isArbitraryShadow,
    isArbitrarySize,
    isArbitraryValue,
    isArbitraryVariable,
    isArbitraryVariableFamilyName,
    isArbitraryVariableImage,
    isArbitraryVariableLength,
    isArbitraryVariablePosition,
    isArbitraryVariableShadow,
    isArbitraryVariableSize,
    isFraction,
    isInteger,
    isNumber,
    isPercent,
    isTshirtSize,
  }),
  Symbol.toStringTag,
  { value: "Module" },
) as {
  readonly isAny: typeof isAny;
  readonly isAnyNonArbitrary: typeof isAnyNonArbitrary;
  readonly isArbitraryImage: typeof isArbitraryImage;
  readonly isArbitraryLength: typeof isArbitraryLength;
  readonly isArbitraryNumber: typeof isArbitraryNumber;
  readonly isArbitraryPosition: typeof isArbitraryPosition;
  readonly isArbitraryShadow: typeof isArbitraryShadow;
  readonly isArbitrarySize: typeof isArbitrarySize;
  readonly isArbitraryValue: typeof isArbitraryValue;
  readonly isArbitraryVariable: typeof isArbitraryVariable;
  readonly isArbitraryVariableFamilyName: typeof isArbitraryVariableFamilyName;
  readonly isArbitraryVariableImage: typeof isArbitraryVariableImage;
  readonly isArbitraryVariableLength: typeof isArbitraryVariableLength;
  readonly isArbitraryVariablePosition: typeof isArbitraryVariablePosition;
  readonly isArbitraryVariableShadow: typeof isArbitraryVariableShadow;
  readonly isArbitraryVariableSize: typeof isArbitraryVariableSize;
  readonly isFraction: typeof isFraction;
  readonly isInteger: typeof isInteger;
  readonly isNumber: typeof isNumber;
  readonly isPercent: typeof isPercent;
  readonly isTshirtSize: typeof isTshirtSize;
};

// ---------------------------------------------------------------------------
// Default Tailwind CSS v4 config
// ---------------------------------------------------------------------------

export const getDefaultConfig = () => {
  const themeColor = fromTheme("color");
  const themeFont = fromTheme("font");
  const themeText = fromTheme("text");
  const themeFontWeight = fromTheme("font-weight");
  const themeTracking = fromTheme("tracking");
  const themeLeading = fromTheme("leading");
  const themeBreakpoint = fromTheme("breakpoint");
  const themeContainer = fromTheme("container");
  const themeSpacing = fromTheme("spacing");
  const themeRadius = fromTheme("radius");
  const themeShadow = fromTheme("shadow");
  const themeInsetShadow = fromTheme("inset-shadow");
  const themeTextShadow = fromTheme("text-shadow");
  const themeDropShadow = fromTheme("drop-shadow");
  const themeBlur = fromTheme("blur");
  const themePerspective = fromTheme("perspective");
  const themeAspect = fromTheme("aspect");
  const themeEase = fromTheme("ease");
  const themeAnimate = fromTheme("animate");

  const scaleBreak = () =>
    [
      "auto",
      "avoid",
      "all",
      "avoid-page",
      "page",
      "left",
      "right",
      "column",
    ] as const;
  const scalePosition = () =>
    [
      "center",
      "top",
      "bottom",
      "left",
      "right",
      "top-left",
      "left-top",
      "top-right",
      "right-top",
      "bottom-right",
      "right-bottom",
      "bottom-left",
      "left-bottom",
    ] as const;
  const scalePositionWithArbitrary = () =>
    [...scalePosition(), isArbitraryVariable, isArbitraryValue] as const;
  const scaleOverflow = () =>
    ["auto", "hidden", "clip", "visible", "scroll"] as const;
  const scaleOverscroll = () => ["auto", "contain", "none"] as const;
  const scaleUnambiguousSpacing = () =>
    [isArbitraryVariable, isArbitraryValue, themeSpacing] as const;
  const scaleInset = () =>
    [isFraction, "full", "auto", ...scaleUnambiguousSpacing()] as const;
  const scaleGridTemplateColsRows = () =>
    [
      isInteger,
      "none",
      "subgrid",
      isArbitraryVariable,
      isArbitraryValue,
    ] as const;
  const scaleGridColRowStartAndEnd = () =>
    [
      "auto",
      { span: ["full", isInteger, isArbitraryVariable, isArbitraryValue] },
      isInteger,
      isArbitraryVariable,
      isArbitraryValue,
    ] as const;
  const scaleGridColRowStartOrEnd = () =>
    [isInteger, "auto", isArbitraryVariable, isArbitraryValue] as const;
  const scaleGridAutoColsRows = () =>
    [
      "auto",
      "min",
      "max",
      "fr",
      isArbitraryVariable,
      isArbitraryValue,
    ] as const;
  const scaleAlignPrimaryAxis = () =>
    [
      "start",
      "end",
      "center",
      "between",
      "around",
      "evenly",
      "stretch",
      "baseline",
      "center-safe",
      "end-safe",
    ] as const;
  const scaleAlignSecondaryAxis = () =>
    ["start", "end", "center", "stretch", "center-safe", "end-safe"] as const;
  const scaleMargin = () => ["auto", ...scaleUnambiguousSpacing()] as const;
  const scaleSizing = () =>
    [
      isFraction,
      "auto",
      "full",
      "dvw",
      "dvh",
      "lvw",
      "lvh",
      "svw",
      "svh",
      "min",
      "max",
      "fit",
      ...scaleUnambiguousSpacing(),
    ] as const;
  const scaleColor = () =>
    [themeColor, isArbitraryVariable, isArbitraryValue] as const;
  const scaleBgPosition = () =>
    [
      ...scalePosition(),
      isArbitraryVariablePosition,
      isArbitraryPosition,
      { position: [isArbitraryVariable, isArbitraryValue] },
    ] as const;
  const scaleBgRepeat = () =>
    ["no-repeat", { repeat: ["", "x", "y", "space", "round"] }] as const;
  const scaleBgSize = () =>
    [
      "auto",
      "cover",
      "contain",
      isArbitraryVariableSize,
      isArbitrarySize,
      { size: [isArbitraryVariable, isArbitraryValue] },
    ] as const;
  const scaleGradientStopPosition = () =>
    [isPercent, isArbitraryVariableLength, isArbitraryLength] as const;
  const scaleRadius = () =>
    [
      "",
      "none",
      "full",
      themeRadius,
      isArbitraryVariable,
      isArbitraryValue,
    ] as const;
  const scaleBorderWidth = () =>
    ["", isNumber, isArbitraryVariableLength, isArbitraryLength] as const;
  const scaleLineStyle = () => ["solid", "dashed", "dotted", "double"] as const;
  const scaleBlendMode = () =>
    [
      "normal",
      "multiply",
      "screen",
      "overlay",
      "darken",
      "lighten",
      "color-dodge",
      "color-burn",
      "hard-light",
      "soft-light",
      "difference",
      "exclusion",
      "hue",
      "saturation",
      "color",
      "luminosity",
    ] as const;
  const scaleMaskImagePosition = () =>
    [
      isNumber,
      isPercent,
      isArbitraryVariablePosition,
      isArbitraryPosition,
    ] as const;
  const scaleBlur = () =>
    ["", "none", themeBlur, isArbitraryVariable, isArbitraryValue] as const;
  const scaleRotate = () =>
    ["none", isNumber, isArbitraryVariable, isArbitraryValue] as const;
  const scaleScale = () =>
    ["none", isNumber, isArbitraryVariable, isArbitraryValue] as const;
  const scaleSkew = () =>
    [isNumber, isArbitraryVariable, isArbitraryValue] as const;
  const scaleTranslate = () =>
    [isFraction, "full", ...scaleUnambiguousSpacing()] as const;

  return {
    cacheSize: 500,
    theme: {
      animate: ["spin", "ping", "pulse", "bounce"],
      aspect: ["video"],
      blur: [isTshirtSize],
      breakpoint: [isTshirtSize],
      color: [isAny],
      container: [isTshirtSize],
      "drop-shadow": [isTshirtSize],
      ease: ["in", "out", "in-out"],
      font: [isAnyNonArbitrary],
      "font-weight": [
        "thin",
        "extralight",
        "light",
        "normal",
        "medium",
        "semibold",
        "bold",
        "extrabold",
        "black",
      ],
      "inset-shadow": [isTshirtSize],
      leading: ["none", "tight", "snug", "normal", "relaxed", "loose"],
      perspective: [
        "dramatic",
        "near",
        "normal",
        "midrange",
        "distant",
        "none",
      ],
      radius: [isTshirtSize],
      shadow: [isTshirtSize],
      spacing: ["px", isNumber],
      text: [isTshirtSize],
      "text-shadow": [isTshirtSize],
      tracking: ["tighter", "tight", "normal", "wide", "wider", "widest"],
    },
    classGroups: {
      // Layout
      aspect: [
        {
          aspect: [
            "auto",
            "square",
            isFraction,
            isArbitraryValue,
            isArbitraryVariable,
            themeAspect,
          ],
        },
      ],
      container: ["container"],
      columns: [
        {
          columns: [
            isNumber,
            isArbitraryValue,
            isArbitraryVariable,
            themeContainer,
          ],
        },
      ],
      "break-after": [{ "break-after": scaleBreak() }],
      "break-before": [{ "break-before": scaleBreak() }],
      "break-inside": [
        { "break-inside": ["auto", "avoid", "avoid-page", "avoid-column"] },
      ],
      "box-decoration": [{ "box-decoration": ["slice", "clone"] }],
      box: [{ box: ["border", "content"] }],
      display: [
        "block",
        "inline-block",
        "inline",
        "flex",
        "inline-flex",
        "table",
        "inline-table",
        "table-caption",
        "table-cell",
        "table-column",
        "table-column-group",
        "table-footer-group",
        "table-header-group",
        "table-row-group",
        "table-row",
        "flow-root",
        "grid",
        "inline-grid",
        "contents",
        "list-item",
        "hidden",
      ],
      sr: ["sr-only", "not-sr-only"],
      float: [{ float: ["right", "left", "none", "start", "end"] }],
      clear: [{ clear: ["left", "right", "both", "none", "start", "end"] }],
      isolation: ["isolate", "isolation-auto"],
      "object-fit": [
        { object: ["contain", "cover", "fill", "none", "scale-down"] },
      ],
      "object-position": [{ object: scalePositionWithArbitrary() }],
      overflow: [{ overflow: scaleOverflow() }],
      "overflow-x": [{ "overflow-x": scaleOverflow() }],
      "overflow-y": [{ "overflow-y": scaleOverflow() }],
      overscroll: [{ overscroll: scaleOverscroll() }],
      "overscroll-x": [{ "overscroll-x": scaleOverscroll() }],
      "overscroll-y": [{ "overscroll-y": scaleOverscroll() }],
      position: ["static", "fixed", "absolute", "relative", "sticky"],
      inset: [{ inset: scaleInset() }],
      "inset-x": [{ "inset-x": scaleInset() }],
      "inset-y": [{ "inset-y": scaleInset() }],
      start: [{ start: scaleInset() }],
      end: [{ end: scaleInset() }],
      top: [{ top: scaleInset() }],
      right: [{ right: scaleInset() }],
      bottom: [{ bottom: scaleInset() }],
      left: [{ left: scaleInset() }],
      visibility: ["visible", "invisible", "collapse"],
      z: [{ z: [isInteger, "auto", isArbitraryVariable, isArbitraryValue] }],

      // Flexbox and Grid
      basis: [
        {
          basis: [
            isFraction,
            "full",
            "auto",
            themeContainer,
            ...scaleUnambiguousSpacing(),
          ],
        },
      ],
      "flex-direction": [
        { flex: ["row", "row-reverse", "col", "col-reverse"] },
      ],
      "flex-wrap": [{ flex: ["nowrap", "wrap", "wrap-reverse"] }],
      flex: [
        {
          flex: [
            isNumber,
            isFraction,
            "auto",
            "initial",
            "none",
            isArbitraryValue,
          ],
        },
      ],
      grow: [{ grow: ["", isNumber, isArbitraryVariable, isArbitraryValue] }],
      shrink: [
        { shrink: ["", isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      order: [
        {
          order: [
            isInteger,
            "first",
            "last",
            "none",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "grid-cols": [{ "grid-cols": scaleGridTemplateColsRows() }],
      "col-start-end": [{ col: scaleGridColRowStartAndEnd() }],
      "col-start": [{ "col-start": scaleGridColRowStartOrEnd() }],
      "col-end": [{ "col-end": scaleGridColRowStartOrEnd() }],
      "grid-rows": [{ "grid-rows": scaleGridTemplateColsRows() }],
      "row-start-end": [{ row: scaleGridColRowStartAndEnd() }],
      "row-start": [{ "row-start": scaleGridColRowStartOrEnd() }],
      "row-end": [{ "row-end": scaleGridColRowStartOrEnd() }],
      "grid-flow": [
        { "grid-flow": ["row", "col", "dense", "row-dense", "col-dense"] },
      ],
      "auto-cols": [{ "auto-cols": scaleGridAutoColsRows() }],
      "auto-rows": [{ "auto-rows": scaleGridAutoColsRows() }],
      gap: [{ gap: scaleUnambiguousSpacing() }],
      "gap-x": [{ "gap-x": scaleUnambiguousSpacing() }],
      "gap-y": [{ "gap-y": scaleUnambiguousSpacing() }],
      "justify-content": [{ justify: [...scaleAlignPrimaryAxis(), "normal"] }],
      "justify-items": [
        { "justify-items": [...scaleAlignSecondaryAxis(), "normal"] },
      ],
      "justify-self": [
        { "justify-self": ["auto", ...scaleAlignSecondaryAxis()] },
      ],
      "align-content": [{ content: ["normal", ...scaleAlignPrimaryAxis()] }],
      "align-items": [
        { items: [...scaleAlignSecondaryAxis(), { baseline: ["", "last"] }] },
      ],
      "align-self": [
        {
          self: [
            "auto",
            ...scaleAlignSecondaryAxis(),
            { baseline: ["", "last"] },
          ],
        },
      ],
      "place-content": [{ "place-content": scaleAlignPrimaryAxis() }],
      "place-items": [
        { "place-items": [...scaleAlignSecondaryAxis(), "baseline"] },
      ],
      "place-self": [{ "place-self": ["auto", ...scaleAlignSecondaryAxis()] }],

      // Spacing
      p: [{ p: scaleUnambiguousSpacing() }],
      px: [{ px: scaleUnambiguousSpacing() }],
      py: [{ py: scaleUnambiguousSpacing() }],
      ps: [{ ps: scaleUnambiguousSpacing() }],
      pe: [{ pe: scaleUnambiguousSpacing() }],
      pt: [{ pt: scaleUnambiguousSpacing() }],
      pr: [{ pr: scaleUnambiguousSpacing() }],
      pb: [{ pb: scaleUnambiguousSpacing() }],
      pl: [{ pl: scaleUnambiguousSpacing() }],
      m: [{ m: scaleMargin() }],
      mx: [{ mx: scaleMargin() }],
      my: [{ my: scaleMargin() }],
      ms: [{ ms: scaleMargin() }],
      me: [{ me: scaleMargin() }],
      mt: [{ mt: scaleMargin() }],
      mr: [{ mr: scaleMargin() }],
      mb: [{ mb: scaleMargin() }],
      ml: [{ ml: scaleMargin() }],
      "space-x": [{ "space-x": scaleUnambiguousSpacing() }],
      "space-x-reverse": ["space-x-reverse"],
      "space-y": [{ "space-y": scaleUnambiguousSpacing() }],
      "space-y-reverse": ["space-y-reverse"],

      // Sizing
      size: [{ size: scaleSizing() }],
      w: [{ w: [themeContainer, "screen", ...scaleSizing()] }],
      "min-w": [
        { "min-w": [themeContainer, "screen", "none", ...scaleSizing()] },
      ],
      "max-w": [
        {
          "max-w": [
            themeContainer,
            "screen",
            "none",
            "prose",
            { screen: [themeBreakpoint] },
            ...scaleSizing(),
          ],
        },
      ],
      h: [{ h: ["screen", "lh", ...scaleSizing()] }],
      "min-h": [{ "min-h": ["screen", "lh", "none", ...scaleSizing()] }],
      "max-h": [{ "max-h": ["screen", "lh", ...scaleSizing()] }],

      // Typography
      "font-size": [
        {
          text: [
            "base",
            themeText,
            isArbitraryVariableLength,
            isArbitraryLength,
          ],
        },
      ],
      "font-smoothing": ["antialiased", "subpixel-antialiased"],
      "font-style": ["italic", "not-italic"],
      "font-weight": [
        { font: [themeFontWeight, isArbitraryVariable, isArbitraryNumber] },
      ],
      "font-stretch": [
        {
          "font-stretch": [
            "ultra-condensed",
            "extra-condensed",
            "condensed",
            "semi-condensed",
            "normal",
            "semi-expanded",
            "expanded",
            "extra-expanded",
            "ultra-expanded",
            isPercent,
            isArbitraryValue,
          ],
        },
      ],
      "font-family": [
        { font: [isArbitraryVariableFamilyName, isArbitraryValue, themeFont] },
      ],
      "fvn-normal": ["normal-nums"],
      "fvn-ordinal": ["ordinal"],
      "fvn-slashed-zero": ["slashed-zero"],
      "fvn-figure": ["lining-nums", "oldstyle-nums"],
      "fvn-spacing": ["proportional-nums", "tabular-nums"],
      "fvn-fraction": ["diagonal-fractions", "stacked-fractions"],
      tracking: [
        { tracking: [themeTracking, isArbitraryVariable, isArbitraryValue] },
      ],
      "line-clamp": [
        {
          "line-clamp": [
            isNumber,
            "none",
            isArbitraryVariable,
            isArbitraryNumber,
          ],
        },
      ],
      leading: [{ leading: [themeLeading, ...scaleUnambiguousSpacing()] }],
      "list-image": [
        { "list-image": ["none", isArbitraryVariable, isArbitraryValue] },
      ],
      "list-style-position": [{ list: ["inside", "outside"] }],
      "list-style-type": [
        {
          list: [
            "disc",
            "decimal",
            "none",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "text-alignment": [
        { text: ["left", "center", "right", "justify", "start", "end"] },
      ],
      "placeholder-color": [{ placeholder: scaleColor() }],
      "text-color": [{ text: scaleColor() }],
      "text-decoration": [
        "underline",
        "overline",
        "line-through",
        "no-underline",
      ],
      "text-decoration-style": [{ decoration: [...scaleLineStyle(), "wavy"] }],
      "text-decoration-thickness": [
        {
          decoration: [
            isNumber,
            "from-font",
            "auto",
            isArbitraryVariable,
            isArbitraryLength,
          ],
        },
      ],
      "text-decoration-color": [{ decoration: scaleColor() }],
      "underline-offset": [
        {
          "underline-offset": [
            isNumber,
            "auto",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "text-transform": ["uppercase", "lowercase", "capitalize", "normal-case"],
      "text-overflow": ["truncate", "text-ellipsis", "text-clip"],
      "text-wrap": [{ text: ["wrap", "nowrap", "balance", "pretty"] }],
      indent: [{ indent: scaleUnambiguousSpacing() }],
      "vertical-align": [
        {
          align: [
            "baseline",
            "top",
            "middle",
            "bottom",
            "text-top",
            "text-bottom",
            "sub",
            "super",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      whitespace: [
        {
          whitespace: [
            "normal",
            "nowrap",
            "pre",
            "pre-line",
            "pre-wrap",
            "break-spaces",
          ],
        },
      ],
      break: [{ break: ["normal", "words", "all", "keep"] }],
      wrap: [{ wrap: ["break-word", "anywhere", "normal"] }],
      hyphens: [{ hyphens: ["none", "manual", "auto"] }],
      content: [{ content: ["none", isArbitraryVariable, isArbitraryValue] }],

      // Backgrounds
      "bg-attachment": [{ bg: ["fixed", "local", "scroll"] }],
      "bg-clip": [{ "bg-clip": ["border", "padding", "content", "text"] }],
      "bg-origin": [{ "bg-origin": ["border", "padding", "content"] }],
      "bg-position": [{ bg: scaleBgPosition() }],
      "bg-repeat": [{ bg: scaleBgRepeat() }],
      "bg-size": [{ bg: scaleBgSize() }],
      "bg-image": [
        {
          bg: [
            "none",
            {
              linear: [
                { to: ["t", "tr", "r", "br", "b", "bl", "l", "tl"] },
                isInteger,
                isArbitraryVariable,
                isArbitraryValue,
              ],
              radial: ["", isArbitraryVariable, isArbitraryValue],
              conic: [isInteger, isArbitraryVariable, isArbitraryValue],
            },
            isArbitraryVariableImage,
            isArbitraryImage,
          ],
        },
      ],
      "bg-color": [{ bg: scaleColor() }],
      "gradient-from-pos": [{ from: scaleGradientStopPosition() }],
      "gradient-via-pos": [{ via: scaleGradientStopPosition() }],
      "gradient-to-pos": [{ to: scaleGradientStopPosition() }],
      "gradient-from": [{ from: scaleColor() }],
      "gradient-via": [{ via: scaleColor() }],
      "gradient-to": [{ to: scaleColor() }],

      // Borders
      rounded: [{ rounded: scaleRadius() }],
      "rounded-s": [{ "rounded-s": scaleRadius() }],
      "rounded-e": [{ "rounded-e": scaleRadius() }],
      "rounded-t": [{ "rounded-t": scaleRadius() }],
      "rounded-r": [{ "rounded-r": scaleRadius() }],
      "rounded-b": [{ "rounded-b": scaleRadius() }],
      "rounded-l": [{ "rounded-l": scaleRadius() }],
      "rounded-ss": [{ "rounded-ss": scaleRadius() }],
      "rounded-se": [{ "rounded-se": scaleRadius() }],
      "rounded-ee": [{ "rounded-ee": scaleRadius() }],
      "rounded-es": [{ "rounded-es": scaleRadius() }],
      "rounded-tl": [{ "rounded-tl": scaleRadius() }],
      "rounded-tr": [{ "rounded-tr": scaleRadius() }],
      "rounded-br": [{ "rounded-br": scaleRadius() }],
      "rounded-bl": [{ "rounded-bl": scaleRadius() }],
      "border-w": [{ border: scaleBorderWidth() }],
      "border-w-x": [{ "border-x": scaleBorderWidth() }],
      "border-w-y": [{ "border-y": scaleBorderWidth() }],
      "border-w-s": [{ "border-s": scaleBorderWidth() }],
      "border-w-e": [{ "border-e": scaleBorderWidth() }],
      "border-w-t": [{ "border-t": scaleBorderWidth() }],
      "border-w-r": [{ "border-r": scaleBorderWidth() }],
      "border-w-b": [{ "border-b": scaleBorderWidth() }],
      "border-w-l": [{ "border-l": scaleBorderWidth() }],
      "divide-x": [{ "divide-x": scaleBorderWidth() }],
      "divide-x-reverse": ["divide-x-reverse"],
      "divide-y": [{ "divide-y": scaleBorderWidth() }],
      "divide-y-reverse": ["divide-y-reverse"],
      "border-style": [{ border: [...scaleLineStyle(), "hidden", "none"] }],
      "divide-style": [{ divide: [...scaleLineStyle(), "hidden", "none"] }],
      "border-color": [{ border: scaleColor() }],
      "border-color-x": [{ "border-x": scaleColor() }],
      "border-color-y": [{ "border-y": scaleColor() }],
      "border-color-s": [{ "border-s": scaleColor() }],
      "border-color-e": [{ "border-e": scaleColor() }],
      "border-color-t": [{ "border-t": scaleColor() }],
      "border-color-r": [{ "border-r": scaleColor() }],
      "border-color-b": [{ "border-b": scaleColor() }],
      "border-color-l": [{ "border-l": scaleColor() }],
      "divide-color": [{ divide: scaleColor() }],
      "outline-style": [{ outline: [...scaleLineStyle(), "none", "hidden"] }],
      "outline-offset": [
        { "outline-offset": [isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      "outline-w": [
        {
          outline: ["", isNumber, isArbitraryVariableLength, isArbitraryLength],
        },
      ],
      "outline-color": [{ outline: scaleColor() }],

      // Effects
      shadow: [
        {
          shadow: [
            "",
            "none",
            themeShadow,
            isArbitraryVariableShadow,
            isArbitraryShadow,
          ],
        },
      ],
      "shadow-color": [{ shadow: scaleColor() }],
      "inset-shadow": [
        {
          "inset-shadow": [
            "none",
            themeInsetShadow,
            isArbitraryVariableShadow,
            isArbitraryShadow,
          ],
        },
      ],
      "inset-shadow-color": [{ "inset-shadow": scaleColor() }],
      "ring-w": [{ ring: scaleBorderWidth() }],
      "ring-w-inset": ["ring-inset"],
      "ring-color": [{ ring: scaleColor() }],
      "ring-offset-w": [{ "ring-offset": [isNumber, isArbitraryLength] }],
      "ring-offset-color": [{ "ring-offset": scaleColor() }],
      "inset-ring-w": [{ "inset-ring": scaleBorderWidth() }],
      "inset-ring-color": [{ "inset-ring": scaleColor() }],
      "text-shadow": [
        {
          "text-shadow": [
            "none",
            themeTextShadow,
            isArbitraryVariableShadow,
            isArbitraryShadow,
          ],
        },
      ],
      "text-shadow-color": [{ "text-shadow": scaleColor() }],
      opacity: [{ opacity: [isNumber, isArbitraryVariable, isArbitraryValue] }],
      "mix-blend": [
        { "mix-blend": [...scaleBlendMode(), "plus-darker", "plus-lighter"] },
      ],
      "bg-blend": [{ "bg-blend": scaleBlendMode() }],
      "mask-clip": [
        {
          "mask-clip": [
            "border",
            "padding",
            "content",
            "fill",
            "stroke",
            "view",
          ],
        },
        "mask-no-clip",
      ],
      "mask-composite": [{ mask: ["add", "subtract", "intersect", "exclude"] }],
      "mask-image-linear-pos": [{ "mask-linear": [isNumber] }],
      "mask-image-linear-from-pos": [
        { "mask-linear-from": scaleMaskImagePosition() },
      ],
      "mask-image-linear-to-pos": [
        { "mask-linear-to": scaleMaskImagePosition() },
      ],
      "mask-image-linear-from-color": [{ "mask-linear-from": scaleColor() }],
      "mask-image-linear-to-color": [{ "mask-linear-to": scaleColor() }],
      "mask-image-t-from-pos": [{ "mask-t-from": scaleMaskImagePosition() }],
      "mask-image-t-to-pos": [{ "mask-t-to": scaleMaskImagePosition() }],
      "mask-image-t-from-color": [{ "mask-t-from": scaleColor() }],
      "mask-image-t-to-color": [{ "mask-t-to": scaleColor() }],
      "mask-image-r-from-pos": [{ "mask-r-from": scaleMaskImagePosition() }],
      "mask-image-r-to-pos": [{ "mask-r-to": scaleMaskImagePosition() }],
      "mask-image-r-from-color": [{ "mask-r-from": scaleColor() }],
      "mask-image-r-to-color": [{ "mask-r-to": scaleColor() }],
      "mask-image-b-from-pos": [{ "mask-b-from": scaleMaskImagePosition() }],
      "mask-image-b-to-pos": [{ "mask-b-to": scaleMaskImagePosition() }],
      "mask-image-b-from-color": [{ "mask-b-from": scaleColor() }],
      "mask-image-b-to-color": [{ "mask-b-to": scaleColor() }],
      "mask-image-l-from-pos": [{ "mask-l-from": scaleMaskImagePosition() }],
      "mask-image-l-to-pos": [{ "mask-l-to": scaleMaskImagePosition() }],
      "mask-image-l-from-color": [{ "mask-l-from": scaleColor() }],
      "mask-image-l-to-color": [{ "mask-l-to": scaleColor() }],
      "mask-image-x-from-pos": [{ "mask-x-from": scaleMaskImagePosition() }],
      "mask-image-x-to-pos": [{ "mask-x-to": scaleMaskImagePosition() }],
      "mask-image-x-from-color": [{ "mask-x-from": scaleColor() }],
      "mask-image-x-to-color": [{ "mask-x-to": scaleColor() }],
      "mask-image-y-from-pos": [{ "mask-y-from": scaleMaskImagePosition() }],
      "mask-image-y-to-pos": [{ "mask-y-to": scaleMaskImagePosition() }],
      "mask-image-y-from-color": [{ "mask-y-from": scaleColor() }],
      "mask-image-y-to-color": [{ "mask-y-to": scaleColor() }],
      "mask-image-radial": [
        { "mask-radial": [isArbitraryVariable, isArbitraryValue] },
      ],
      "mask-image-radial-from-pos": [
        { "mask-radial-from": scaleMaskImagePosition() },
      ],
      "mask-image-radial-to-pos": [
        { "mask-radial-to": scaleMaskImagePosition() },
      ],
      "mask-image-radial-from-color": [{ "mask-radial-from": scaleColor() }],
      "mask-image-radial-to-color": [{ "mask-radial-to": scaleColor() }],
      "mask-image-radial-shape": [{ "mask-radial": ["circle", "ellipse"] }],
      "mask-image-radial-size": [
        {
          "mask-radial": [
            { closest: ["side", "corner"], farthest: ["side", "corner"] },
          ],
        },
      ],
      "mask-image-radial-pos": [{ "mask-radial-at": scalePosition() }],
      "mask-image-conic-pos": [{ "mask-conic": [isNumber] }],
      "mask-image-conic-from-pos": [
        { "mask-conic-from": scaleMaskImagePosition() },
      ],
      "mask-image-conic-to-pos": [
        { "mask-conic-to": scaleMaskImagePosition() },
      ],
      "mask-image-conic-from-color": [{ "mask-conic-from": scaleColor() }],
      "mask-image-conic-to-color": [{ "mask-conic-to": scaleColor() }],
      "mask-mode": [{ mask: ["alpha", "luminance", "match"] }],
      "mask-origin": [
        {
          "mask-origin": [
            "border",
            "padding",
            "content",
            "fill",
            "stroke",
            "view",
          ],
        },
      ],
      "mask-position": [{ mask: scaleBgPosition() }],
      "mask-repeat": [{ mask: scaleBgRepeat() }],
      "mask-size": [{ mask: scaleBgSize() }],
      "mask-type": [{ "mask-type": ["alpha", "luminance"] }],
      "mask-image": [{ mask: ["none", isArbitraryVariable, isArbitraryValue] }],

      // Filters
      filter: [{ filter: ["", "none", isArbitraryVariable, isArbitraryValue] }],
      blur: [{ blur: scaleBlur() }],
      brightness: [
        { brightness: [isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      contrast: [
        { contrast: [isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      "drop-shadow": [
        {
          "drop-shadow": [
            "",
            "none",
            themeDropShadow,
            isArbitraryVariableShadow,
            isArbitraryShadow,
          ],
        },
      ],
      "drop-shadow-color": [{ "drop-shadow": scaleColor() }],
      grayscale: [
        { grayscale: ["", isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      "hue-rotate": [
        { "hue-rotate": [isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      invert: [
        { invert: ["", isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      saturate: [
        { saturate: [isNumber, isArbitraryVariable, isArbitraryValue] },
      ],
      sepia: [{ sepia: ["", isNumber, isArbitraryVariable, isArbitraryValue] }],
      "backdrop-filter": [
        {
          "backdrop-filter": [
            "",
            "none",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-blur": [{ "backdrop-blur": scaleBlur() }],
      "backdrop-brightness": [
        {
          "backdrop-brightness": [
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-contrast": [
        {
          "backdrop-contrast": [
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-grayscale": [
        {
          "backdrop-grayscale": [
            "",
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-hue-rotate": [
        {
          "backdrop-hue-rotate": [
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-invert": [
        {
          "backdrop-invert": [
            "",
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-opacity": [
        {
          "backdrop-opacity": [isNumber, isArbitraryVariable, isArbitraryValue],
        },
      ],
      "backdrop-saturate": [
        {
          "backdrop-saturate": [
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "backdrop-sepia": [
        {
          "backdrop-sepia": [
            "",
            isNumber,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],

      // Tables
      "border-collapse": [{ border: ["collapse", "separate"] }],
      "border-spacing": [{ "border-spacing": scaleUnambiguousSpacing() }],
      "border-spacing-x": [{ "border-spacing-x": scaleUnambiguousSpacing() }],
      "border-spacing-y": [{ "border-spacing-y": scaleUnambiguousSpacing() }],
      "table-layout": [{ table: ["auto", "fixed"] }],
      caption: [{ caption: ["top", "bottom"] }],

      // Transitions and Animation
      transition: [
        {
          transition: [
            "",
            "all",
            "colors",
            "opacity",
            "shadow",
            "transform",
            "none",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "transition-behavior": [{ transition: ["normal", "discrete"] }],
      duration: [
        {
          duration: [
            isNumber,
            "initial",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      ease: [
        {
          ease: [
            "linear",
            "initial",
            themeEase,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      delay: [{ delay: [isNumber, isArbitraryVariable, isArbitraryValue] }],
      animate: [
        {
          animate: [
            "none",
            themeAnimate,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],

      // Transforms
      backface: [{ backface: ["hidden", "visible"] }],
      perspective: [
        {
          perspective: [
            themePerspective,
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "perspective-origin": [
        { "perspective-origin": scalePositionWithArbitrary() },
      ],
      rotate: [{ rotate: scaleRotate() }],
      "rotate-x": [{ "rotate-x": scaleRotate() }],
      "rotate-y": [{ "rotate-y": scaleRotate() }],
      "rotate-z": [{ "rotate-z": scaleRotate() }],
      scale: [{ scale: scaleScale() }],
      "scale-x": [{ "scale-x": scaleScale() }],
      "scale-y": [{ "scale-y": scaleScale() }],
      "scale-z": [{ "scale-z": scaleScale() }],
      "scale-3d": ["scale-3d"],
      skew: [{ skew: scaleSkew() }],
      "skew-x": [{ "skew-x": scaleSkew() }],
      "skew-y": [{ "skew-y": scaleSkew() }],
      transform: [
        {
          transform: [
            isArbitraryVariable,
            isArbitraryValue,
            "",
            "none",
            "gpu",
            "cpu",
          ],
        },
      ],
      "transform-origin": [{ origin: scalePositionWithArbitrary() }],
      "transform-style": [{ transform: ["3d", "flat"] }],
      translate: [{ translate: scaleTranslate() }],
      "translate-x": [{ "translate-x": scaleTranslate() }],
      "translate-y": [{ "translate-y": scaleTranslate() }],
      "translate-z": [{ "translate-z": scaleTranslate() }],
      "translate-none": ["translate-none"],

      // Interactivity
      accent: [{ accent: scaleColor() }],
      appearance: [{ appearance: ["none", "auto"] }],
      "caret-color": [{ caret: scaleColor() }],
      "color-scheme": [
        {
          scheme: [
            "normal",
            "dark",
            "light",
            "light-dark",
            "only-dark",
            "only-light",
          ],
        },
      ],
      cursor: [
        {
          cursor: [
            "auto",
            "default",
            "pointer",
            "wait",
            "text",
            "move",
            "help",
            "not-allowed",
            "none",
            "context-menu",
            "progress",
            "cell",
            "crosshair",
            "vertical-text",
            "alias",
            "copy",
            "no-drop",
            "grab",
            "grabbing",
            "all-scroll",
            "col-resize",
            "row-resize",
            "n-resize",
            "e-resize",
            "s-resize",
            "w-resize",
            "ne-resize",
            "nw-resize",
            "se-resize",
            "sw-resize",
            "ew-resize",
            "ns-resize",
            "nesw-resize",
            "nwse-resize",
            "zoom-in",
            "zoom-out",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],
      "field-sizing": [{ "field-sizing": ["fixed", "content"] }],
      "pointer-events": [{ "pointer-events": ["auto", "none"] }],
      resize: [{ resize: ["none", "", "y", "x"] }],
      "scroll-behavior": [{ scroll: ["auto", "smooth"] }],
      "scroll-m": [{ "scroll-m": scaleUnambiguousSpacing() }],
      "scroll-mx": [{ "scroll-mx": scaleUnambiguousSpacing() }],
      "scroll-my": [{ "scroll-my": scaleUnambiguousSpacing() }],
      "scroll-ms": [{ "scroll-ms": scaleUnambiguousSpacing() }],
      "scroll-me": [{ "scroll-me": scaleUnambiguousSpacing() }],
      "scroll-mt": [{ "scroll-mt": scaleUnambiguousSpacing() }],
      "scroll-mr": [{ "scroll-mr": scaleUnambiguousSpacing() }],
      "scroll-mb": [{ "scroll-mb": scaleUnambiguousSpacing() }],
      "scroll-ml": [{ "scroll-ml": scaleUnambiguousSpacing() }],
      "scroll-p": [{ "scroll-p": scaleUnambiguousSpacing() }],
      "scroll-px": [{ "scroll-px": scaleUnambiguousSpacing() }],
      "scroll-py": [{ "scroll-py": scaleUnambiguousSpacing() }],
      "scroll-ps": [{ "scroll-ps": scaleUnambiguousSpacing() }],
      "scroll-pe": [{ "scroll-pe": scaleUnambiguousSpacing() }],
      "scroll-pt": [{ "scroll-pt": scaleUnambiguousSpacing() }],
      "scroll-pr": [{ "scroll-pr": scaleUnambiguousSpacing() }],
      "scroll-pb": [{ "scroll-pb": scaleUnambiguousSpacing() }],
      "scroll-pl": [{ "scroll-pl": scaleUnambiguousSpacing() }],
      "snap-align": [{ snap: ["start", "end", "center", "align-none"] }],
      "snap-stop": [{ snap: ["normal", "always"] }],
      "snap-type": [{ snap: ["none", "x", "y", "both"] }],
      "snap-strictness": [{ snap: ["mandatory", "proximity"] }],
      touch: [{ touch: ["auto", "none", "manipulation"] }],
      "touch-x": [{ "touch-pan": ["x", "left", "right"] }],
      "touch-y": [{ "touch-pan": ["y", "up", "down"] }],
      "touch-pz": ["touch-pinch-zoom"],
      select: [{ select: ["none", "text", "all", "auto"] }],
      "will-change": [
        {
          "will-change": [
            "auto",
            "scroll",
            "contents",
            "transform",
            isArbitraryVariable,
            isArbitraryValue,
          ],
        },
      ],

      // SVG
      fill: [{ fill: ["none", ...scaleColor()] }],
      "stroke-w": [
        {
          stroke: [
            isNumber,
            isArbitraryVariableLength,
            isArbitraryLength,
            isArbitraryNumber,
          ],
        },
      ],
      stroke: [{ stroke: ["none", ...scaleColor()] }],

      // Accessibility
      "forced-color-adjust": [{ "forced-color-adjust": ["auto", "none"] }],
    },
    conflictingClassGroups: {
      overflow: ["overflow-x", "overflow-y"],
      overscroll: ["overscroll-x", "overscroll-y"],
      inset: [
        "inset-x",
        "inset-y",
        "start",
        "end",
        "top",
        "right",
        "bottom",
        "left",
      ],
      "inset-x": ["right", "left"],
      "inset-y": ["top", "bottom"],
      flex: ["basis", "grow", "shrink"],
      gap: ["gap-x", "gap-y"],
      p: ["px", "py", "ps", "pe", "pt", "pr", "pb", "pl"],
      px: ["pr", "pl"],
      py: ["pt", "pb"],
      m: ["mx", "my", "ms", "me", "mt", "mr", "mb", "ml"],
      mx: ["mr", "ml"],
      my: ["mt", "mb"],
      size: ["w", "h"],
      "font-size": ["leading"],
      "fvn-normal": [
        "fvn-ordinal",
        "fvn-slashed-zero",
        "fvn-figure",
        "fvn-spacing",
        "fvn-fraction",
      ],
      "fvn-ordinal": ["fvn-normal"],
      "fvn-slashed-zero": ["fvn-normal"],
      "fvn-figure": ["fvn-normal"],
      "fvn-spacing": ["fvn-normal"],
      "fvn-fraction": ["fvn-normal"],
      "line-clamp": ["display", "overflow"],
      rounded: [
        "rounded-s",
        "rounded-e",
        "rounded-t",
        "rounded-r",
        "rounded-b",
        "rounded-l",
        "rounded-ss",
        "rounded-se",
        "rounded-ee",
        "rounded-es",
        "rounded-tl",
        "rounded-tr",
        "rounded-br",
        "rounded-bl",
      ],
      "rounded-s": ["rounded-ss", "rounded-es"],
      "rounded-e": ["rounded-se", "rounded-ee"],
      "rounded-t": ["rounded-tl", "rounded-tr"],
      "rounded-r": ["rounded-tr", "rounded-br"],
      "rounded-b": ["rounded-br", "rounded-bl"],
      "rounded-l": ["rounded-tl", "rounded-bl"],
      "border-spacing": ["border-spacing-x", "border-spacing-y"],
      "border-w": [
        "border-w-x",
        "border-w-y",
        "border-w-s",
        "border-w-e",
        "border-w-t",
        "border-w-r",
        "border-w-b",
        "border-w-l",
      ],
      "border-w-x": ["border-w-r", "border-w-l"],
      "border-w-y": ["border-w-t", "border-w-b"],
      "border-color": [
        "border-color-x",
        "border-color-y",
        "border-color-s",
        "border-color-e",
        "border-color-t",
        "border-color-r",
        "border-color-b",
        "border-color-l",
      ],
      "border-color-x": ["border-color-r", "border-color-l"],
      "border-color-y": ["border-color-t", "border-color-b"],
      translate: ["translate-x", "translate-y", "translate-none"],
      "translate-none": [
        "translate",
        "translate-x",
        "translate-y",
        "translate-z",
      ],
      "scroll-m": [
        "scroll-mx",
        "scroll-my",
        "scroll-ms",
        "scroll-me",
        "scroll-mt",
        "scroll-mr",
        "scroll-mb",
        "scroll-ml",
      ],
      "scroll-mx": ["scroll-mr", "scroll-ml"],
      "scroll-my": ["scroll-mt", "scroll-mb"],
      "scroll-p": [
        "scroll-px",
        "scroll-py",
        "scroll-ps",
        "scroll-pe",
        "scroll-pt",
        "scroll-pr",
        "scroll-pb",
        "scroll-pl",
      ],
      "scroll-px": ["scroll-pr", "scroll-pl"],
      "scroll-py": ["scroll-pt", "scroll-pb"],
      touch: ["touch-x", "touch-y", "touch-pz"],
      "touch-x": ["touch"],
      "touch-y": ["touch"],
      "touch-pz": ["touch"],
    },
    conflictingClassGroupModifiers: {
      "font-size": ["leading"],
    },
    orderSensitiveModifiers: [
      "*",
      "**",
      "after",
      "backdrop",
      "before",
      "details-content",
      "file",
      "first-letter",
      "first-line",
      "marker",
      "placeholder",
      "selection",
    ],
  } as const satisfies Config<DefaultClassGroupIds, DefaultThemeGroupIds>;
};

// ---------------------------------------------------------------------------
// Config merging and default twMerge instance
// ---------------------------------------------------------------------------

export const mergeConfigs = <
  ClassGroupIds extends string,
  ThemeGroupIds extends string = never,
>(
  baseConfig: AnyConfig,
  {
    cacheSize,
    prefix,
    experimentalParseClassName,
    extend = {},
    override = {},
  }: ConfigExtension<ClassGroupIds, ThemeGroupIds>,
) => {
  overrideProperty(baseConfig, "cacheSize", cacheSize);
  overrideProperty(baseConfig, "prefix", prefix);
  overrideProperty(
    baseConfig,
    "experimentalParseClassName",
    experimentalParseClassName,
  );

  overrideConfigProperties(baseConfig.theme, override.theme);
  overrideConfigProperties(baseConfig.classGroups, override.classGroups);
  overrideConfigProperties(
    baseConfig.conflictingClassGroups,
    override.conflictingClassGroups,
  );
  overrideConfigProperties(
    baseConfig.conflictingClassGroupModifiers,
    override.conflictingClassGroupModifiers,
  );
  overrideProperty(
    baseConfig,
    "orderSensitiveModifiers",
    override.orderSensitiveModifiers,
  );

  mergeConfigProperties(baseConfig.theme, extend.theme);
  mergeConfigProperties(baseConfig.classGroups, extend.classGroups);
  mergeConfigProperties(
    baseConfig.conflictingClassGroups,
    extend.conflictingClassGroups,
  );
  mergeConfigProperties(
    baseConfig.conflictingClassGroupModifiers,
    extend.conflictingClassGroupModifiers,
  );
  mergeArrayProperties(baseConfig, extend, "orderSensitiveModifiers");

  return baseConfig;
};

const overrideProperty = <T extends object, K extends keyof T>(
  baseObject: T,
  overrideKey: K,
  overrideValue: T[K] | undefined,
) => {
  if (overrideValue !== undefined) {
    baseObject[overrideKey] = overrideValue;
  }
};

const overrideConfigProperties = (
  baseObject: Partial<Record<string, readonly unknown[]>>,
  overrideObject: Partial<Record<string, readonly unknown[]>> | undefined,
) => {
  if (overrideObject) {
    for (const key in overrideObject) {
      overrideProperty(baseObject, key, overrideObject[key]);
    }
  }
};

const mergeConfigProperties = (
  baseObject: Partial<Record<string, readonly unknown[]>>,
  mergeObject: Partial<Record<string, readonly unknown[]>> | undefined,
) => {
  if (mergeObject) {
    for (const key in mergeObject) {
      mergeArrayProperties(baseObject, mergeObject, key);
    }
  }
};

const mergeArrayProperties = <Key extends string>(
  baseObject: Partial<Record<NoInfer<Key>, readonly unknown[]>>,
  mergeObject: Partial<Record<NoInfer<Key>, readonly unknown[]>>,
  key: Key,
) => {
  const mergeValue = mergeObject[key];

  if (mergeValue !== undefined) {
    baseObject[key] = baseObject[key]
      ? baseObject[key].concat(mergeValue)
      : mergeValue;
  }
};

export const extendTailwindMerge = <
  AdditionalClassGroupIds extends string = never,
  AdditionalThemeGroupIds extends string = never,
>(
  configExtension:
    | ConfigExtension<
        DefaultClassGroupIds | AdditionalClassGroupIds,
        DefaultThemeGroupIds | AdditionalThemeGroupIds
      >
    | CreateConfigSubsequent,
  ...createConfig: CreateConfigSubsequent[]
) =>
  typeof configExtension === "function"
    ? createTailwindMerge(getDefaultConfig, configExtension, ...createConfig)
    : createTailwindMerge(
        () => mergeConfigs(getDefaultConfig(), configExtension),
        ...createConfig,
      );

export const twMerge = /*#__PURE__*/ createTailwindMerge(getDefaultConfig);
