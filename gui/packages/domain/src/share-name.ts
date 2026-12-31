/** The readable name in a shared port's link, like `vertical-ai-canvas` in vertical-ai-canvas.cloudroom.run: two or more
 *  words with one dash between them. A computer's address and our own (`app`) have no dash, and `<id>--<port>` has two,
 *  so a name can't be read as either. None may pose as us. */
const SHARE_NAME = /^(?=.{3,40}$)[a-z0-9]+(?:-[a-z0-9]+)+$/u;

export const isShareName = (value: unknown): value is string =>
  typeof value === "string" && SHARE_NAME.test(value) && !value.includes("cloudroom");

/** Most names the relay takes in one ask, best first. */
export const MAX_SHARE_NAMES = 20;
