import { useCallback, useEffect, useState } from 'react';

const POLL_MS = 5000;

function timeAgo(iso) {
  if (!iso) return 'never';
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  return `${Math.floor(secs / 3600)}h ago`;
}

function StatusPill({ monitor }) {
  if (monitor.checked_at == null) return <span className="pill pill-pending">PENDING</span>;
  return monitor.is_up ? (
    <span className="pill pill-up">UP</span>
  ) : (
    <span className="pill pill-down">DOWN</span>
  );
}

function MonitorRow({ monitor, onDelete }) {
  return (
    <tr>
      <td>
        <StatusPill monitor={monitor} />
      </td>
      <td>
        <div className="name">{monitor.name}</div>
        <a className="url" href={monitor.url} target="_blank" rel="noreferrer">
          {monitor.url}
        </a>
      </td>
      <td className="mono">
        {monitor.status_code ?? <span className="muted">{monitor.error || '—'}</span>}
      </td>
      <td className="mono">{monitor.response_ms != null ? `${monitor.response_ms} ms` : '—'}</td>
      <td className="mono">{monitor.uptime_24h != null ? `${monitor.uptime_24h}%` : '—'}</td>
      <td className="muted">{timeAgo(monitor.checked_at)}</td>
      <td>
        <button className="link-btn" onClick={() => onDelete(monitor.id)}>
          remove
        </button>
      </td>
    </tr>
  );
}

export default function App() {
  const [monitors, setMonitors] = useState([]);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/monitors');
      if (!res.ok) throw new Error(`API returned ${res.status}`);
      setMonitors(await res.json());
      setError(null);
    } catch (err) {
      setError(`Could not reach the API: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, []);

  // Poll rather than push: at a few-dozen-URL MVP scale this keeps the whole
  // real-time story to one fetch and no socket lifecycle to babysit.
  useEffect(() => {
    load();
    const id = setInterval(load, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  async function addMonitor(e) {
    e.preventDefault();
    setError(null);
    try {
      const res = await fetch('/api/monitors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
      setUrl('');
      setName('');
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function deleteMonitor(id) {
    await fetch(`/api/monitors/${id}`, { method: 'DELETE' });
    load();
  }

  const upCount = monitors.filter((m) => m.is_up).length;
  const downCount = monitors.filter((m) => m.checked_at && !m.is_up).length;

  return (
    <div className="page">
      <header>
        <h1>Uptime Monitor</h1>
        <p className="subtitle">
          {monitors.length} monitored · <span className="up-text">{upCount} up</span> ·{' '}
          <span className="down-text">{downCount} down</span> · refreshing every {POLL_MS / 1000}s
        </p>
      </header>

      <form className="add-form" onSubmit={addMonitor}>
        <input
          type="text"
          placeholder="https://example.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          required
        />
        <input
          type="text"
          placeholder="Label (optional)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit">Add URL</button>
      </form>

      {error && <div className="error">{error}</div>}

      {loading ? (
        <p className="muted">Loading…</p>
      ) : monitors.length === 0 ? (
        <p className="muted">No URLs yet. Add one above to start checking.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Status</th>
              <th>Target</th>
              <th>Code</th>
              <th>Response</th>
              <th>24h uptime</th>
              <th>Last check</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {monitors.map((m) => (
              <MonitorRow key={m.id} monitor={m} onDelete={deleteMonitor} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
