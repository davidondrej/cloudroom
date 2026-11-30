import { fetchLocalHostId } from "@cloudroom/sdk/node";

let localHostIdMemo: string | null | undefined;

export async function resolveLocalHostId(): Promise<string> {
  localHostIdMemo ??= await fetchLocalHostId();
  if (!localHostIdMemo) throw new Error("Cannot reach local host daemon. Is it running?");
  return localHostIdMemo;
}
