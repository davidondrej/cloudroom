import type { User } from "../users.js";

export type AdminAction =
  | "view-all"
  | "create"
  | "invite"
  | "promote"
  | "demote"
  | "disable"
  | "enable"
  | "delete"
  | "set-cap"
  | "set-domains"
  | "set-tailnet"
  | "set-baseline"
  | "remove-legacy";

export const isStaff = (user: User) =>
  user.role === "owner" || user.role === "admin";

/** The single role rule. The owner can never be the target of demote, disable or delete. */
export function can(actor: User, action: AdminAction, target?: User): boolean {
  if (actor.disabled) return false;
  if (
    target?.role === "owner" &&
    ["demote", "disable", "delete", "invite"].includes(action)
  ) {
    // The owner may make their own reset link.
    return action === "invite" && actor.role === "owner";
  }
  // The owner's cap and sites are the owner's to change: an admin could otherwise lock the owner out.
  if (
    target?.role === "owner" &&
    ["set-cap", "set-domains", "set-tailnet"].includes(action)
  ) {
    return actor.role === "owner";
  }
  switch (action) {
    case "set-domains":
      return isStaff(actor) || actor.id === target?.id;
    case "set-tailnet":
      return isStaff(actor);
    case "remove-legacy":
      return actor.role === "owner";
    case "demote":
      return actor.role === "owner" && target?.role === "admin";
    case "promote":
      return isStaff(actor) && target?.role === "user";
    case "disable":
    case "enable":
    case "delete":
    case "invite":
      return (
        actor.role === "owner" ||
        (actor.role === "admin" && target?.role === "user")
      );
    default:
      // view-all, create, set-cap, set-baseline
      return isStaff(actor);
  }
}
