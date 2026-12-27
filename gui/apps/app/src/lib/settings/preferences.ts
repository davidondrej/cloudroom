import { useAtom, useAtomValue } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
  createBooleanPreferenceAtom,
  createLocalStorageSyncStorage,
} from "@/lib/settings/storage";

/** Null is the system's default microphone. */
export type PreferredAudioInputDeviceId = string | null;

const MAX_DEVICE_ID_LENGTH = 1024;

const richTextEditingAtom = createBooleanPreferenceAtom(
  "room.promptbox.rich-text-editing",
  false,
);
const navigateAfterCreateAtom = createBooleanPreferenceAtom(
  "room.root-compose.navigate-after-create",
  true,
);

function parsePreferredAudioInputDeviceId(
  storedValue: string | null,
  initialValue: PreferredAudioInputDeviceId,
): PreferredAudioInputDeviceId {
  return storedValue?.trim() && storedValue.length <= MAX_DEVICE_ID_LENGTH
    ? storedValue
    : initialValue;
}

const audioInputDeviceAtom = atomWithStorage<PreferredAudioInputDeviceId>(
  "room.voiceInput.audioInputDeviceId",
  null,
  createLocalStorageSyncStorage<PreferredAudioInputDeviceId>({
    parse: parsePreferredAudioInputDeviceId,
    serialize: (id) => id ?? "",
  }),
  { getOnInit: true },
);

export const buildAudioInputConstraints = (
  preferredDeviceId: PreferredAudioInputDeviceId,
): MediaStreamConstraints => ({
  audio: preferredDeviceId === null || {
    deviceId: { exact: preferredDeviceId },
  },
});

export const useRichTextEditingPreference = () => useAtom(richTextEditingAtom);
export const useNavigateToThreadAfterCreatePreference = () =>
  useAtom(navigateAfterCreateAtom);
export const useAudioInputDevicePreference = () =>
  useAtom(audioInputDeviceAtom);
export const useAudioInputDevicePreferenceValue = () =>
  useAtomValue(audioInputDeviceAtom);
