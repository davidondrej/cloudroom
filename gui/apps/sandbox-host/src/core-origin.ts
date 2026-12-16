/** Where Core answers for a sandbox, or a target made from its record: its network address, else the host's loopback. */
export const coreOrigin = (target: { address?: string; port: number }) =>
  `http://${target.address ?? "127.0.0.1"}:${target.port}`;
