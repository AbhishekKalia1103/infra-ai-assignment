import { query } from './db.js';

const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS || 10000);
const INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 60000);

/**
 * Ping a single URL and return the shape we persist.
 * A URL is "up" only on a 2xx/3xx response. Anything else — 4xx, 5xx, DNS
 * failure, connection refused, timeout — is "down", so an unreachable host and
 * a broken host are both caught without special-casing either.
 */
export async function pingUrl(url) {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'uptime-monitor/1.0' },
    });
    return {
      status_code: res.status,
      response_ms: Math.round(performance.now() - started),
      is_up: res.status >= 200 && res.status < 400,
      error: res.status >= 400 ? `HTTP ${res.status}` : null,
    };
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    return {
      status_code: null,
      response_ms: Math.round(performance.now() - started),
      is_up: false,
      error: isTimeout ? `Timed out after ${TIMEOUT_MS}ms` : String(err.cause?.code || err.message),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkMonitor(monitor) {
  const result = await pingUrl(monitor.url);
  await query(
    `INSERT INTO checks (monitor_id, status_code, response_ms, is_up, error)
     VALUES ($1, $2, $3, $4, $5)`,
    [monitor.id, result.status_code, result.response_ms, result.is_up, result.error]
  );
  console.log(
    `[check] ${monitor.url} -> ${result.is_up ? 'UP' : 'DOWN'} ` +
      `(${result.status_code ?? result.error}) ${result.response_ms}ms`
  );
  return result;
}

async function runAll() {
  const { rows } = await query('SELECT id, url FROM monitors');
  if (rows.length === 0) return;
  // A few dozen URLs at MVP scale — fire them concurrently and let a single
  // slow host fail on its own timeout instead of delaying the whole sweep.
  await Promise.allSettled(rows.map(checkMonitor));
}

export function startScheduler() {
  const tick = () => runAll().catch((err) => console.error('[scheduler]', err));
  tick();
  setInterval(tick, INTERVAL_MS);
  console.log(`[scheduler] checking every ${INTERVAL_MS}ms`);
}
