import { SaxesParser, type SaxesTagNS } from "saxes";
import { PLUGIN_ICON_MAX_BYTES } from "@cloudroom/domain";

const SVG_NS = "http://www.w3.org/2000/svg";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const EXEC_TAGS = new Set(["script", "handler", "listener"]);
const BLOCKED_ICON_TAGS = new Set([
  ...EXEC_TAGS,
  "foreignobject",
  "iframe",
  "image",
  "video",
  "audio",
  "a",
  "style",
]);

function containsExternalCssUrl(val: string): boolean {
  for (const m of val.matchAll(/(?:url|src|image-set|image)\(\s*["']?\s*/giu)) {
    if (val[m.index + m[0].length] !== "#") return true;
  }
  return false;
}

const isJsHref = (val: string) =>
  val
    .replace(/[\t\n\r]/gu, "")
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/gu, "")
    .toLowerCase()
    .startsWith("javascript:");

const isBlockedAnimTarget = (val: string) => {
  const norm = val.trim().toLowerCase();
  return norm.startsWith("on") || norm === "href" || norm.endsWith(":href");
};

function checkLogoTag(tag: SaxesTagNS): string | null {
  if (EXEC_TAGS.has(tag.local.toLowerCase()))
    return `must not contain a <${tag.name}> element`;
  for (const attr of Object.values(tag.attributes)) {
    const key = attr.local.toLowerCase();
    if (key.startsWith("on")) {
      return `must not contain a <${tag.name} ${attr.name}> event handler attribute`;
    }
    if (key === "href" && isJsHref(attr.value)) {
      return `must not contain a javascript: URL in <${tag.name} ${attr.name}>`;
    }
  }
  return null;
}

function checkDeclaredIconTag(tag: SaxesTagNS): string | null {
  if (tag.uri !== "" && tag.uri !== SVG_NS) {
    return `contains a <${tag.name}> element outside the SVG namespace`;
  }
  if (BLOCKED_ICON_TAGS.has(tag.local.toLowerCase())) {
    return `must not contain a <${tag.local}> element`;
  }
  for (const attr of Object.values(tag.attributes)) {
    const key = attr.local.toLowerCase();
    if (key.startsWith("on")) {
      return `must not contain a <${tag.local} ${attr.name}> event handler attribute`;
    }
    if (key === "href" && !attr.value.startsWith("#")) {
      return `must not reference ${JSON.stringify(attr.value)} through <${tag.local} ${attr.name}>; only same-document "#" references are allowed`;
    }
    if (attr.value.includes("\\")) {
      return `must not contain a CSS escape in <${tag.local} ${attr.name}>`;
    }
    if (containsExternalCssUrl(attr.value)) {
      return `must not reference ${JSON.stringify(attr.value)} through <${tag.local} ${attr.name}>; only same-document "url(#…)" references are allowed`;
    }
    if (key === "attributename" && isBlockedAnimTarget(attr.value)) {
      return `must not animate ${JSON.stringify(attr.value)} through <${tag.local} ${attr.name}>`;
    }
    if (key === "base" && attr.uri === XML_NS) {
      return `must not contain a <${tag.local} ${attr.name}> attribute`;
    }
  }
  return null;
}

function validateSvg(
  bytes: Uint8Array,
  subject: string,
  strictStructure: boolean,
  inspectTag: ((tag: SaxesTagNS) => string | null) | null,
): void {
  let xml: string;
  if (strictStructure) {
    try {
      xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`${subject} must contain valid UTF-8 SVG bytes`);
    }
  } else {
    xml = new TextDecoder("utf-8").decode(bytes);
  }

  const state: {
    root: { local: string; uri: string } | null;
    xmlErr: string | null;
    sawDoctype: boolean;
    sawPi: boolean;
    violation: string | null;
  } = {
    root: null,
    xmlErr: null,
    sawDoctype: false,
    sawPi: false,
    violation: null,
  };

  const parser = new SaxesParser({ xmlns: true });
  parser.on("opentag", (tag) => {
    state.root ??= { local: tag.local, uri: tag.uri };
    if (inspectTag) state.violation ??= inspectTag(tag);
  });
  parser.on("doctype", () => {
    state.sawDoctype = true;
  });
  parser.on("processinginstruction", () => {
    state.sawPi = true;
  });
  parser.on("error", (err) => {
    state.xmlErr ??= err.message;
  });
  parser.write(xml).close();

  if (strictStructure) {
    if (state.sawDoctype)
      throw new Error(`${subject} must not contain a doctype declaration`);
    if (state.sawPi)
      throw new Error(`${subject} must not contain processing instructions`);
    if (state.xmlErr !== null)
      throw new Error(`${subject} is not valid SVG XML: ${state.xmlErr}`);
    if (
      !state.root ||
      state.root.local !== "svg" ||
      (state.root.uri !== "" && state.root.uri !== SVG_NS)
    ) {
      throw new Error(`${subject} must have an <svg> root element`);
    }
  }
  if (state.violation !== null)
    throw new Error(`${subject} ${state.violation}`);
}

export function assertValidPluginCompactIconSvg(
  bytes: Uint8Array,
  label = "bb.branding.icon",
): void {
  validateSvg(bytes, `manifest ${label}`, true, null);
}

export function assertValidPluginLogoSvg(
  bytes: Uint8Array,
  subject: string,
): void {
  validateSvg(bytes, subject, false, checkLogoTag);
}

export function assertValidPluginIconSvg(
  bytes: Uint8Array,
  label: string,
): void {
  if (bytes.byteLength > PLUGIN_ICON_MAX_BYTES) {
    throw new Error(
      `manifest ${label} is ${bytes.byteLength} bytes; the limit is ${PLUGIN_ICON_MAX_BYTES}`,
    );
  }
  validateSvg(bytes, `manifest ${label}`, true, checkDeclaredIconTag);
}
