import { lazy } from "react";
import { viewingOtherMac } from "@/cloud/mac-connection";
import { isPhoneRelay } from "@/cloud/phone-relay";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { OptionalLazy } from "./AppErrorBoundary";
import { ActivationChecklist } from "./ActivationChecklist";
import { CallTicket } from "./CallTicket";
import { CheckoutCard } from "./CheckoutCard";
import { CreditsExplainer } from "./CloudQueue";
import { CloudroomAccountPanels } from "./CloudroomAccountPanels";
import { CornerHost } from "./CornerHost";
import { CloudLoginBanner } from "./layout/CloudLoginBanner";
import { CloudPausedBanner } from "./layout/CloudPausedBanner";
import {
  DesktopUpdateBanner,
  GitForWindowsBanner,
} from "./layout/DesktopUpdateBanner";
import { LowDiskBanner } from "./layout/LowDiskBanner";
import { RenewalBanner } from "./layout/RenewalBanner";
import { GiftCard } from "./GiftCard";
import { HalfOffPopup } from "./HalfOffPopup";
import { InstallAppSheet } from "./InstallAppSheet";
import { LoopCard } from "./LoopCard";
import { MalwareWarning } from "./MalwareWarning";
import { MoveToApplicationsPrompt } from "./MoveToApplicationsPrompt";
import { PartnerCard } from "./PartnerCard";
import { PlanLoops } from "./PlanLoops";
import { ProviderCliInstallLogDialogHost } from "./provider-cli/provider-cli-install";
import { ReleaseNotesCard } from "./ReleaseNotesCard";
import { RoomCliPopup } from "./RoomCliPopup";
import { ProviderLoginListener } from "./settings/ProviderLoginButton";
import { SharedThreadOpener } from "./SharedThreadOpener";
import { StarPrompt } from "./StarPrompt";
import { StrikeWarning } from "./StrikeWarning";
import { TalkCard } from "./TalkCard";
import { Wrapped } from "./Wrapped";

const LazyTalkBar = lazy(() =>
  import("./TalkBar").then((m) => ({ default: m.TalkBar })),
);
const LazyOnboarding = lazy(() =>
  import("./Onboarding").then((m) => ({ default: m.Onboarding })),
);

export function AppTopBanners({
  threadId,
  onLoops,
}: {
  threadId: string | null;
  onLoops: boolean;
}) {
  const phone = isPhoneRelay() && !viewingOtherMac();
  return (
    <>
      {!phone ? (
        <>
          <GitForWindowsBanner />
          <DesktopUpdateBanner />
        </>
      ) : null}
      <LowDiskBanner />
      <CloudPausedBanner />
      <RenewalBanner />
      <CloudLoginBanner threadId={threadId} onLoops={onLoops} />
    </>
  );
}

export function AppOverlays() {
  const phone = isPhoneRelay() && !viewingOtherMac();
  return (
    <>
      <ProviderCliInstallLogDialogHost />
      <ProviderLoginListener />
      <CornerHost />
      {!phone ? (
        <>
          <ActivationChecklist />
          <OptionalLazy>
            <LazyOnboarding />
          </OptionalLazy>
          <MoveToApplicationsPrompt />
          <PlanLoops />
          <HalfOffPopup />
          <RoomCliPopup />
          <StarPrompt />
          <ReleaseNotesCard />
          <SharedThreadOpener />
          {getRoomDesktopInfo()?.talkBar ? (
            <>
              <OptionalLazy>
                <LazyTalkBar />
              </OptionalLazy>
              <TalkCard />
            </>
          ) : null}
        </>
      ) : null}
      <CreditsExplainer />
      <StrikeWarning />
      <MalwareWarning />
      <GiftCard />
      <CheckoutCard />
      <Wrapped />
      <LoopCard />
      <PartnerCard />
      <CallTicket />
      <InstallAppSheet />
      <CloudroomAccountPanels />
    </>
  );
}
