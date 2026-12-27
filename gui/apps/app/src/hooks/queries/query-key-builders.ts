export type OptionalId = string | null | undefined;

export const tagPrefix =
  <T extends string>(tag: T) =>
  (): readonly [T] =>
    [tag] as const;

export const tagKey =
  <T extends string, Id = string>(tag: T) =>
  (id: Id): readonly [T, Id] =>
    [tag, id] as const;
