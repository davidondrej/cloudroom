import { useMemo } from "react";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import {
  BUILT_IN_FILE_OPENER_PREFERENCE,
  BUILT_IN_PREVIEW_EXTENSIONS,
  buildFileOpenerRef,
  useFileOpenerPreference,
} from "@/lib/file-opener-preference";
import { usePluginSlots, type PluginFileOpenerSlot } from "@/lib/plugin-slots";
import { SettingsDropdown } from "./settings-dropdown";

const AUTOMATIC_FILE_OPENER_PREFERENCE = "__automatic__";
const BUILTIN_LABEL = "Built-in preview";

export function FileOpenersSettingsSection() {
  const { fileOpeners } = usePluginSlots();
  const [preference, setPreference] = useFileOpenerPreference();

  const extensions = useMemo(
    () =>
      [...new Set(fileOpeners.flatMap((opener) => opener.extensions))].sort(),
    [fileOpeners],
  );

  if (extensions.length === 0) return null;

  return (
    <SettingsSection
      title="File openers"
      description="Automatically use matching plugins, or choose a viewer for each file type. Right-click a file link for a one-off choice."
    >
      <div className="space-y-5">
        {extensions.map((extension) => (
          <ExtensionOpenerControl
            key={extension}
            extension={extension}
            openers={fileOpeners.filter((opener) =>
              opener.extensions.includes(extension),
            )}
            preference={
              preference[extension] ?? AUTOMATIC_FILE_OPENER_PREFERENCE
            }
            onSelect={(selection) =>
              setPreference((previous) => {
                const next = { ...previous };
                if (selection === AUTOMATIC_FILE_OPENER_PREFERENCE) {
                  delete next[extension];
                } else {
                  next[extension] = selection;
                }
                return next;
              })
            }
          />
        ))}
      </div>
    </SettingsSection>
  );
}

function ExtensionOpenerControl({
  extension,
  onSelect,
  openers,
  preference,
}: {
  extension: string;
  onSelect: (selection: string) => void;
  openers: PluginFileOpenerSlot[];
  preference: string;
}) {
  const automaticOpener = openers[0];
  if (automaticOpener === undefined) return null;

  const options = [
    {
      value: AUTOMATIC_FILE_OPENER_PREFERENCE,
      label: `Automatic (${
        BUILT_IN_PREVIEW_EXTENSIONS.has(extension)
          ? BUILTIN_LABEL
          : automaticOpener.title
      })`,
    },
    { value: BUILT_IN_FILE_OPENER_PREFERENCE, label: BUILTIN_LABEL },
    ...openers.map((opener) => ({
      value: buildFileOpenerRef(opener),
      label: `${opener.title} (${opener.pluginId})`,
    })),
  ];
  const selected =
    options.find((option) => option.value === preference) ?? options[1];
  if (selected === undefined) return null;

  return (
    <SettingsWithControl label={`.${extension} files`}>
      <SettingsDropdown
        label={`Default opener for .${extension} files`}
        options={options}
        selected={selected.value}
        triggerLabel={selected.label}
        onSelect={onSelect}
      />
    </SettingsWithControl>
  );
}
