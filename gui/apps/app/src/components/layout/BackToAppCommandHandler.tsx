import { useNavigate } from "react-router";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { isEditableKeyboardTarget } from "@/lib/app-keybindings";

export function BackToAppCommandHandler({ routePath }: { routePath: string }) {
  const navigate = useNavigate();

  useAppCommandHandler("app.back", ({ target }) => {
    // Esc while typing stays with the field, so a draft is never lost.
    if (isEditableKeyboardTarget(target)) return false;
    void navigate(routePath);
    return true;
  });

  return null;
}
