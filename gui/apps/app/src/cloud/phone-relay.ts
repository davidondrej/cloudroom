// Its own file so modules that load in Node tests can import it: cloud-mode.ts reads `window` at load.
export const isPhoneRelay = () =>
  window.location.hostname.endsWith(".cloudroom.run");

/** The phone app's own address, where the relay answers `/__cloud/*` with the Mac on or off. */
export const isPhoneApp = () => window.location.hostname === "app.cloudroom.run";
