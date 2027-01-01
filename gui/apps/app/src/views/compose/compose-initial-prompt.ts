export const INITIAL_PROMPT_MAX_LENGTH = 8000;
export const INITIAL_PROMPT_SEARCH_PARAM = "initialPrompt";

const toParams = (search: string) => {
  try { return new URLSearchParams(search); } catch { return null; }
};

export function readInitialPromptFromSearch(search: string): string | null {
  const text = toParams(search)?.get(INITIAL_PROMPT_SEARCH_PARAM)?.trim();
  return text ? text.slice(0, INITIAL_PROMPT_MAX_LENGTH) : null;
}

export function stripInitialPromptFromSearch(search: string): string {
  const params = toParams(search);
  if (!params) return search;
  params.delete(INITIAL_PROMPT_SEARCH_PARAM);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}
