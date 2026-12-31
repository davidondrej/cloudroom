const search = document.querySelector("#guide-query");
const results = document.querySelector("#search-results");
const status = document.querySelector("#search-status");
const controls = document.querySelector("#guide-search-controls");
let index;
const reportedFailures = new Set();

function reportFailure(error) {
  const kind = error?.name === "TimeoutError" ? "timeout" : error instanceof SyntaxError ? "index" : "unavailable";
  if (reportedFailures.has(kind)) return;
  reportedFailures.add(kind);
  fetch("/api/docs/search-failure/" + kind, {
    method: "POST", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

async function loadSections() {
  const response = await fetch(controls.dataset.index, { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Guide index unavailable");
  return response.json();
}

async function showMatches() {
  const query = search.value.trim().toLowerCase();
  results.replaceChildren();
  status.textContent = "";
  if (!query) return;

  try {
    index ??= loadSections().catch(error => {
      index = undefined;
      throw error;
    });
    const sections = await index;
    if (search.value.trim().toLowerCase() !== query) return;
    const words = query.split(/\s+/);
    const matches = [];
    for (const section of sections) {
      const title = section.title.toLowerCase();
      const body = (section.guide + " " + title + " " + section.text).toLowerCase();
      if (words.every(word => body.includes(word))) {
        matches.push({ section, score: words.filter(word => title.includes(word)).length });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    const items = matches.slice(0, 12).map(({ section }) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = section.url;
      link.textContent = section.title === section.guide ? section.title : section.guide + " · " + section.title;
      item.append(link);
      return item;
    });
    results.replaceChildren(...items);
    status.textContent = matches.length > items.length ? `Showing ${items.length} of ${matches.length} sections.` :
      matches.length ? `${matches.length} matching section${matches.length === 1 ? "" : "s"}.` : "No matching sections.";
  } catch (error) {
    reportFailure(error);
    if (search.value.trim().toLowerCase() === query) status.textContent = "Search is unavailable. Choose a guide from the documentation menu or edit your search to retry.";
  }
}

controls.hidden = false;
document.querySelector("#guide-search-fallback").hidden = true;
search.addEventListener("input", showMatches);
if (location.hash === "#guide-search") search.focus();
