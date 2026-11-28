export function resolveKalshiApiBaseUrl(mode: string): string {
  const isLive = mode === "live";
  const envKey = isLive ? "KALSHI_LIVE_BASE_URL" : "KALSHI_DEMO_BASE_URL";
  const fallback = isLive ? "https://api.elections.kalshi.com" : "https://demo-api.kalshi.co";
  const configured = String(process.env[envKey] || "").trim();
  if (!configured) return fallback;

  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error(`${envKey} must be a valid HTTPS origin.`);
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${envKey} must be an HTTPS origin without credentials, path, query, or fragment.`);
  }
  return url.origin;
}

export function resolveKalshiWsUrl(mode: string): string {
  const isLive = mode === "live";
  const envKey = isLive ? "KALSHI_LIVE_WS_URL" : "KALSHI_DEMO_WS_URL";
  const fallback = isLive
    ? "wss://api.elections.kalshi.com/trade-api/ws/v2"
    : "wss://demo-api.kalshi.co/trade-api/ws/v2";
  const configured = String(process.env[envKey] || "").trim();
  if (!configured) return fallback;

  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error(`${envKey} must be a valid WSS URL.`);
  }
  if (url.protocol !== "wss:" || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error(`${envKey} must be a WSS URL without credentials, query, or fragment.`);
  }
  return url.toString();
}
