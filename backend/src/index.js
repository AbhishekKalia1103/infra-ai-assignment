import express from 'express';
import cors from 'cors';
import { init, query } from './db.js';
import { startScheduler, checkMonitor } from './checker.js';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 8080);

function parseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return null;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
}

app.get('/api/health', (_req, res) => res.json({ ok: true }));

// Dashboard payload: every monitor joined to its most recent check, plus a
// 24h uptime ratio. DISTINCT ON keeps this a single round trip.
app.get('/api/monitors', async (_req, res, next) => {
  try {
    const { rows } = await query(`
      SELECT
        m.id,
        m.url,
        m.name,
        m.created_at,
        c.status_code,
        c.response_ms,
        c.is_up,
        c.error,
        c.checked_at,
        s.uptime_24h,
        s.checks_24h
      FROM monitors m
      LEFT JOIN LATERAL (
        SELECT status_code, response_ms, is_up, error, checked_at
        FROM checks
        WHERE monitor_id = m.id
        ORDER BY checked_at DESC
        LIMIT 1
      ) c ON true
      LEFT JOIN LATERAL (
        SELECT
          ROUND(100.0 * COUNT(*) FILTER (WHERE is_up) / NULLIF(COUNT(*), 0), 1) AS uptime_24h,
          COUNT(*) AS checks_24h
        FROM checks
        WHERE monitor_id = m.id AND checked_at > now() - interval '24 hours'
      ) s ON true
      ORDER BY m.created_at ASC
    `);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.post('/api/monitors', async (req, res, next) => {
  try {
    const url = parseUrl(req.body?.url || '');
    if (!url) {
      return res.status(400).json({ error: 'A valid http(s) URL is required' });
    }
    const name = String(req.body?.name || '').trim() || new URL(url).hostname;

    const { rows } = await query(
      `INSERT INTO monitors (url, name) VALUES ($1, $2)
       ON CONFLICT (url) DO NOTHING
       RETURNING id, url, name, created_at`,
      [url, name]
    );
    if (rows.length === 0) {
      return res.status(409).json({ error: 'That URL is already monitored' });
    }

    // Check immediately so the row shows a real state instead of "pending"
    // until the next sweep. Don't block the response on a slow host.
    checkMonitor(rows[0]).catch((err) => console.error('[first-check]', err));
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

app.get('/api/monitors/:id/checks', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT status_code, response_ms, is_up, error, checked_at
       FROM checks WHERE monitor_id = $1
       ORDER BY checked_at DESC LIMIT 50`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/monitors/:id', async (req, res, next) => {
  try {
    const { rowCount } = await query('DELETE FROM monitors WHERE id = $1', [req.params.id]);
    if (rowCount === 0) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  console.error('[error]', err);
  res.status(500).json({ error: 'Internal server error' });
});

await init();
startScheduler();
app.listen(PORT, () => console.log(`[api] listening on :${PORT}`));
