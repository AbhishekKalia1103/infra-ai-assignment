import pg from 'pg';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
});

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS monitors (
    id          SERIAL PRIMARY KEY,
    url         TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS checks (
    id            SERIAL PRIMARY KEY,
    monitor_id    INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    status_code   INTEGER,
    response_ms   INTEGER,
    is_up         BOOLEAN NOT NULL,
    error         TEXT,
    checked_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS checks_monitor_time_idx
    ON checks (monitor_id, checked_at DESC);
`;

// Postgres inside compose accepts connections a moment after the container is up,
// so the first connection is retried rather than crash-looping the API.
export async function init(retries = 10) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await pool.query(SCHEMA);
      console.log('[db] schema ready');
      return;
    } catch (err) {
      if (attempt === retries) throw err;
      console.log(`[db] not ready (${err.code || err.message}), retry ${attempt}/${retries}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

export const query = (text, params) => pool.query(text, params);
