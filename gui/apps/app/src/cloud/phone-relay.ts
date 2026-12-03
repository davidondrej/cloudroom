// Its own file so modules that load in Node tests can import it: cloud-mode.ts reads `window` at load.
export const isPhoneRelay = () =>
  window.location.hostname.endsWith(".cloudroom.run");
