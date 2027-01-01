// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { MemoryRouter } from "react-router";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import { markMacOff } from "@/cloud/cloud-mode";
import { ConversationMessageContent } from "./ConversationMessageContent";

afterEach(cleanup);

// Its own file: Mac-off mode lasts until the page reloads.
it("with the Mac off, an agent's image loads from the Cloud thread's sandbox, not the offline Mac", () => {
  markMacOff();
  render(
    <MemoryRouter>
      <RouteNavigationProvider>
        <ConversationMessageContent
          role="assistant"
          attachments={null}
          id="msg_image"
          threadId="thr_image"
          turnId="turn_image"
          showActions={false}
          mobileActionDisplay="overflow"
          streaming={false}
          text="![Chart](/home/cloudroom-agent/chart.png)"
        />
      </RouteNavigationProvider>
    </MemoryRouter>,
  );
  // An <img> never reaches the in-page stand-in, so /api/v1/threads/…/host-files went to the offline Mac and broke.
  expect(screen.getByRole("img", { name: "Chart" }).getAttribute("src")).toBe(
    "/__cloud/threads/thr_image/image?path=%2Fhome%2Fcloudroom-agent%2Fchart.png&message=msg_image",
  );
});
