import type {
  ComposerCustomization,
  PluginComposerScope,
  PluginComposerThreadRowStatus,
} from "@cloudroom/plugin-sdk";

export const PLUGIN_SLOT_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

const DIRECTIVE_ID_REGEX = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

const VALID_ROW_TONES = new Set<
  NonNullable<PluginComposerThreadRowStatus["tone"]>
>(["default", "running", "success", "error"]);

const VALID_COMPOSER_SCOPES = new Set<PluginComposerScope["kind"]>([
  "thread",
  "queued-message",
  "side-chat",
  "new-thread",
]);

const VALID_BANNER_CHROME = new Set<"card" | "bare">(["card", "bare"]);

type RejectionReporter = (reason: string) => void;
type ComposerMenuEntry = NonNullable<ComposerCustomization["plusMenu"]>[number];
type ComposerActionEntry = NonNullable<
  ComposerCustomization["actions"]
>[number];
type ComposerBannerEntry = NonNullable<
  ComposerCustomization["banners"]
>[number];
type ComposerPopupEntry = NonNullable<
  ComposerCustomization["experimental_popups"]
>[number];
type ComposerRichTextEffect = NonNullable<
  NonNullable<ComposerCustomization["richText"]>["effects"]
>[number];

function assertPatternField(
  context: string,
  field: string,
  pattern: RegExp,
  candidate: unknown,
): string {
  if (typeof candidate !== "string" || !pattern.test(candidate)) {
    throw new Error(
      `${context}: "${field}" must match ${String(pattern)}, got ${JSON.stringify(candidate)}`,
    );
  }
  return candidate;
}

function asNullableRecord(input: unknown): Record<string, unknown> | null {
  return input as Record<string, unknown> | null;
}

function assertCallable<T>(
  context: string,
  field: string,
  candidate: unknown,
): T {
  if (typeof candidate !== "function") {
    throw new Error(`${context}: "${field}" must be a function`);
  }
  return candidate as T;
}

export function normalizePluginThreadRowStatus(
  value: unknown,
  onRejected: RejectionReporter,
): PluginComposerThreadRowStatus | null | undefined {
  const scope = "contentScript.experimental_setThreadRowStatus";
  if (value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    onRejected(`${scope}: status must be null or a non-array object`);
    return undefined;
  }

  const record = value as Record<string, unknown>;
  if (typeof record.icon !== "string" || record.icon.trim().length === 0) {
    onRejected(`${scope}: "icon" must be a non-blank string`);
    return undefined;
  }
  if (typeof record.label !== "string" || record.label.trim().length === 0) {
    onRejected(`${scope}: "label" must be a non-blank string`);
    return undefined;
  }

  const tone = record.tone;
  if (
    tone !== undefined &&
    (typeof tone !== "string" ||
      !VALID_ROW_TONES.has(
        tone as NonNullable<PluginComposerThreadRowStatus["tone"]>,
      ))
  ) {
    onRejected(
      `${scope}: "tone" must be "default", "running", "success", or "error" when set`,
    );
    return undefined;
  }

  const normalized: PluginComposerThreadRowStatus = {
    icon: record.icon.trim(),
    label: record.label.trim(),
  };
  if (tone !== undefined) {
    normalized.tone = tone as NonNullable<
      PluginComposerThreadRowStatus["tone"]
    >;
  }
  return normalized;
}

export function requireSlotId(kind: string, value: unknown): string {
  return assertPatternField(kind, "id", PLUGIN_SLOT_ID_PATTERN, value);
}

export function requireEnvironmentProviderId(
  kind: string,
  value: unknown,
): string {
  return assertPatternField(
    kind,
    "environmentProviderId",
    PLUGIN_SLOT_ID_PATTERN,
    value,
  );
}

export function requireProviderId(kind: string, value: unknown): string {
  return assertPatternField(kind, "providerId", PLUGIN_SLOT_ID_PATTERN, value);
}

export const PLUGIN_TIMELINE_RENDERER_KIND_PATTERN =
  /^(tool|[a-z0-9-]+\/[a-z0-9-]+)$/u;

export function requireTimelineRendererKind(
  kind: string,
  value: unknown,
): string {
  if (
    typeof value !== "string" ||
    !PLUGIN_TIMELINE_RENDERER_KIND_PATTERN.test(value)
  ) {
    throw new Error(
      `${kind}: "kind" must be "tool" or "<pluginId>/<name>" (lowercase letters, digits, "-"), got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function requireMessageDirectiveId(
  kind: string,
  value: unknown,
): string {
  return assertPatternField(kind, "id", DIRECTIVE_ID_REGEX, value);
}

export function requireNonEmptyString(
  kind: string,
  field: string,
  value: unknown,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${kind}: "${field}" must be a non-empty string`);
  }
  return value;
}

export function requireOptionalString(
  kind: string,
  field: string,
  value: unknown,
): string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${kind}: "${field}" must be a string when set`);
  }
  return value;
}

export function requireComponent<T>(kind: string, value: unknown): T {
  if (typeof value !== "function") {
    throw new Error(`${kind}: "component" must be a React component function`);
  }
  return value as T;
}

export function requireUniqueId(
  kind: string,
  seen: Set<string>,
  id: string,
): void {
  if (seen.has(id)) {
    throw new Error(`${kind}: duplicate id "${id}"`);
  }
  seen.add(id);
}

function collectKeyedEntries<Entry extends { id: string }>(
  sectionName: string,
  rawList: unknown,
  onRejected: RejectionReporter,
  decodeEntry: (itemScope: string, item: unknown) => Entry,
  seenIds = new Set<string>(),
): readonly Entry[] | undefined {
  if (rawList === undefined) {
    return undefined;
  }
  if (!Array.isArray(rawList)) {
    onRejected(`${sectionName}: must be an array when set`);
    return undefined;
  }
  const accepted: Entry[] = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const itemScope = `${sectionName}[${idx}]`;
    try {
      const decoded = decodeEntry(itemScope, rawList[idx]);
      requireUniqueId(itemScope, seenIds, decoded.id);
      accepted.push(decoded);
    } catch (err) {
      onRejected(err instanceof Error ? err.message : String(err));
    }
  }
  return accepted;
}

function decodeMenuEntry(scope: string, item: unknown): ComposerMenuEntry {
  const record = asNullableRecord(item);
  const id = requireSlotId(scope, record?.id);
  const icon = requireOptionalString(scope, "icon", record?.icon);
  const description = requireOptionalString(
    scope,
    "description",
    record?.description,
  );
  const disabled = record?.disabled;
  if (
    disabled !== undefined &&
    typeof disabled !== "boolean" &&
    typeof disabled !== "function"
  ) {
    throw new Error(
      `${scope}: "disabled" must be a boolean or function when set`,
    );
  }
  const result: ComposerMenuEntry = {
    id,
    label: requireNonEmptyString(scope, "label", record?.label),
    run: assertCallable<ComposerMenuEntry["run"]>(scope, "run", record?.run),
  };
  if (icon !== undefined) result.icon = icon;
  if (description !== undefined) result.description = description;
  if (disabled !== undefined) {
    result.disabled = disabled as NonNullable<ComposerMenuEntry["disabled"]>;
  }
  return result;
}

function decodeActionEntry(scope: string, item: unknown): ComposerActionEntry {
  const record = asNullableRecord(item);
  return {
    id: requireSlotId(scope, record?.id),
    component: requireComponent(scope, record?.component),
  };
}

function decodeBannerEntry(scope: string, item: unknown): ComposerBannerEntry {
  const record = asNullableRecord(item);
  const id = requireSlotId(scope, record?.id);
  const chrome = record?.chrome;
  if (
    chrome !== undefined &&
    (typeof chrome !== "string" ||
      !VALID_BANNER_CHROME.has(chrome as "card" | "bare"))
  ) {
    throw new Error(`${scope}: "chrome" must be "card" or "bare" when set`);
  }
  const banner: ComposerBannerEntry = {
    id,
    component: requireComponent(scope, record?.component),
  };
  if (chrome !== undefined) {
    banner.chrome = chrome as "card" | "bare";
  }
  return banner;
}

function decodePopupEntry(scope: string, item: unknown): ComposerPopupEntry {
  const record = asNullableRecord(item);
  return {
    id: requireSlotId(scope, record?.id),
    label: requireNonEmptyString(scope, "label", record?.label),
    component: requireComponent(scope, record?.component),
  };
}

function decodeRichTextEffect(
  scope: string,
  item: unknown,
): ComposerRichTextEffect {
  const record = asNullableRecord(item);
  return {
    id: requireSlotId(scope, record?.id),
    match: assertCallable<ComposerRichTextEffect["match"]>(
      scope,
      "match",
      record?.match,
    ),
    className: requireNonEmptyString(scope, "className", record?.className),
  };
}

function decodeRichTextConfig(
  baseScope: string,
  raw: unknown,
  onRejected: RejectionReporter,
): ComposerCustomization["richText"] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    onRejected(`${baseScope}.richText: must be an object when set`);
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const effects = collectKeyedEntries(
    `${baseScope}.richText.effects`,
    record.effects,
    onRejected,
    decodeRichTextEffect,
  );
  const onDraftChange = record.onDraftChange;
  if (onDraftChange !== undefined && typeof onDraftChange !== "function") {
    onRejected(
      `${baseScope}.richText: "onDraftChange" must be a function when set`,
    );
  }
  const config: NonNullable<ComposerCustomization["richText"]> = {};
  if (effects !== undefined) {
    config.effects = effects;
  }
  if (typeof onDraftChange === "function") {
    config.onDraftChange = onDraftChange as NonNullable<
      ComposerCustomization["richText"]
    >["onDraftChange"];
  }
  return config;
}

function decodeScopeList(
  scope: string,
  rawScopes: unknown,
): PluginComposerScope["kind"][] | undefined {
  if (rawScopes === undefined) {
    return undefined;
  }
  if (!Array.isArray(rawScopes)) {
    throw new Error(`${scope}: "scopes" must be an array when set`);
  }
  for (const item of rawScopes) {
    if (
      typeof item !== "string" ||
      !VALID_COMPOSER_SCOPES.has(item as PluginComposerScope["kind"])
    ) {
      throw new Error(`${scope}: invalid scope kind ${JSON.stringify(item)}`);
    }
  }
  // Preserves Cloudroom's side-chat composer scope (ADR 0189).
  return rawScopes as PluginComposerScope["kind"][];
}

export function collectComposerCustomization(
  registration: unknown,
  seenIds: Set<string>,
  onRejected: RejectionReporter,
  seenPopupIds = new Set<string>(),
): ComposerCustomization | null {
  const scope = "composer.customize";
  try {
    const record = asNullableRecord(registration);
    const id = requireSlotId(scope, record?.id);
    const scopes = decodeScopeList(scope, record?.scopes);
    requireUniqueId(scope, seenIds, id);

    const regionScope = `${scope}(${id})`;
    const body = record ?? {};
    const actions = collectKeyedEntries(
      `${regionScope}.actions`,
      body.actions,
      onRejected,
      decodeActionEntry,
    );
    const banners = collectKeyedEntries(
      `${regionScope}.banners`,
      body.banners,
      onRejected,
      decodeBannerEntry,
    );
    const plusMenu = collectKeyedEntries(
      `${regionScope}.plusMenu`,
      body.plusMenu,
      onRejected,
      decodeMenuEntry,
    );
    const sendMenu = collectKeyedEntries(
      `${regionScope}.sendMenu`,
      body.sendMenu,
      onRejected,
      decodeMenuEntry,
    );
    const popups = collectKeyedEntries(
      `${regionScope}.experimental_popups`,
      body.experimental_popups,
      onRejected,
      decodePopupEntry,
      seenPopupIds,
    );
    const richText = decodeRichTextConfig(
      regionScope,
      body.richText,
      onRejected,
    );

    const customization: ComposerCustomization = { id };
    if (scopes !== undefined) customization.scopes = scopes;
    if (actions !== undefined) customization.actions = actions;
    if (banners !== undefined) customization.banners = banners;
    if (plusMenu !== undefined) customization.plusMenu = plusMenu;
    if (sendMenu !== undefined) customization.sendMenu = sendMenu;
    if (richText !== undefined) customization.richText = richText;
    if (popups !== undefined) customization.experimental_popups = popups;
    return customization;
  } catch (err) {
    onRejected(err instanceof Error ? err.message : String(err));
    return null;
  }
}
