import { isIP } from 'node:net';

function loopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const version = isIP(normalized);
  if (version === 4) return Number(normalized.split('.')[0]) === 127;
  return normalized === 'localhost' || (version === 6 && normalized === '::1');
}

/** Validate a TEST browser HTTP endpoint before any request or connection. */
export function validateLoopbackTestEndpoint(endpoint: string): URL {
  let parsed: URL;
  try { parsed = new URL(endpoint); }
  catch { throw new Error('CDP_ENDPOINT_INVALID'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('CDP_ENDPOINT_INVALID');
  }
  if (!loopbackHostname(parsed.hostname)) throw new Error('CDP_ENDPOINT_LOOPBACK_REQUIRED');
  return parsed;
}

/** The actual TEST socket must use an IP literal so hostname resolution cannot escape loopback. */
export function validateNumericLoopbackTestEndpoint(endpoint: string): URL {
  const parsed = validateLoopbackTestEndpoint(endpoint);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(hostname) === 0) throw new Error('CDP_ENDPOINT_NUMERIC_LOOPBACK_REQUIRED');
  return parsed;
}

/** Validate the browser-advertised WebSocket URL against the exact TEST HTTP authority. */
export function validateLoopbackTestWebSocket(endpoint: string, websocketEndpoint: string): URL {
  const http = validateLoopbackTestEndpoint(endpoint);
  let websocket: URL;
  try { websocket = new URL(websocketEndpoint); }
  catch { throw new Error('CDP_WEBSOCKET_ENDPOINT_INVALID'); }
  const expectedProtocol = http.protocol === 'https:' ? 'wss:' : 'ws:';
  const httpPort = Number(http.port || (http.protocol === 'https:' ? 443 : 80));
  const websocketPort = Number(websocket.port || (websocket.protocol === 'wss:' ? 443 : 80));
  if (websocket.protocol !== expectedProtocol || websocket.username || websocket.password
    || !loopbackHostname(websocket.hostname) || websocket.hostname.toLowerCase() !== http.hostname.toLowerCase()
    || websocketPort !== httpPort) {
    throw new Error('CDP_WEBSOCKET_DESTINATION_REJECTED');
  }
  return websocket;
}

/**
 * The current public Playwright CDP path follows WebSocket redirects, while the pinned GAS
 * connector re-reads its advertised URL internally. CDLD cannot enforce the final destination
 * on either path without replacing/bypassing those transports, so TEST connection stays closed.
 */
/** GAS/OOPIF TEST has no fixture-owned target receipt in the existing supported lifecycle. */
export function requireVerifiedGasTestOwnership(): void {
  throw new Error('GAS_OOPIF_TEST_OWNERSHIP_UNVERIFIED');
}
