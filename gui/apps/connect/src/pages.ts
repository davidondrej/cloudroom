import { connectPage } from "@cloudroom/domain/connect-page";

// Phones name a page they save to the Home Screen after its title.
function page(content: Omit<Parameters<typeof connectPage>[0], "tab">, status: number): Response {
  return new Response(connectPage({ ...content, tab: "Cloudroom" }), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

const reload = (label: string, attributes: string) =>
  `<button type="button" ${attributes} onclick="location.reload()">${label}</button>`;

export function phoneSignInPage(websiteUrl: string, status: number): Response {
  const signIn = new URL("/m", websiteUrl).href.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return page({
    peer: "phone", link: "idle", title: "Open Cloudroom on your phone",
    text: "Use the same Cloudroom account as on your computer.",
    actions: `<a class="connect-button" href="${signIn}">Sign in</a>`,
  }, status);
}

function ago(at: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

export const OFFLINE_HEADER = "x-cloudroom-offline";

/** Reloads itself every 10 seconds. The button fills up until then. */
export function offlinePage(lastSeenAt: number | null): Response {
  const lastSeen = lastSeenAt === null ? "" : ` It was last online ${ago(lastSeenAt)}.`;
  const response = page({
    peer: "laptop", link: "bad", title: "Your computer is offline",
    text: `Open Cloudroom on your computer and keep it awake.${lastSeen}`,
    head: `<meta http-equiv="refresh" content="10">`,
    actions: reload("Retry now", `class="connect-button" data-retry`),
  }, 503);
  response.headers.set(OFFLINE_HEADER, "1");
  return response;
}

/** A page load the tunnel dropped. Reloads itself up to 3 times within 5 minutes (each try can wait 30 s), then waits for a tap. */
export function reconnectingPage(status: number): Response {
  return page({
    peer: "laptop", link: "busy", title: "Reconnecting to your computer…", text: "This takes a few seconds.",
    actions: `${reload("Try again", `class="connect-button quiet"`)}
     <script>try{var s=sessionStorage,t=Date.now(),n=t-(+s.crAt||0)<300000?+(s.crN||0):0;if(n<3){s.crN=n+1;s.crAt=t;setTimeout(function(){location.reload()},2000)}else{s.crN=0;document.querySelector(".connect-link").dataset.link="idle";document.getElementById("text").textContent="Your computer isn't answering. Check that it's awake and online."}}catch(e){}</script>`,
  }, status);
}

export function messagePage(title: string, text: string, status: number): Response {
  return page({ peer: "phone", link: "bad", title, text }, status);
}
