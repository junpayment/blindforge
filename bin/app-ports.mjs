// The ports appCommand listens on (appPorts; [8787] by default). 8787 always comes first: the healthcheck, the
// preview and BASE_URL use it. Several copies of the app spread the hidden tests' requests when one server is the
// bottleneck of a long run (each Playwright worker gets one of them through BASE_URLS)
export function appPorts(app) {
  const ports = Array.isArray(app?.appPorts) ? app.appPorts.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536) : [];
  return [8787, ...new Set(ports.filter((p) => p !== 8787))];
}

// BASE_URLS for the hidden tests: every app URL, comma-separated, or "" with a single port (BASE_URL alone)
export function baseUrls(app) {
  const ports = appPorts(app);
  return ports.length > 1 ? ports.map((p) => `http://localhost:${p}`).join(",") : "";
}
