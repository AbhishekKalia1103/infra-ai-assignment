# Uptime Monitor

A lightweight full-stack uptime monitor. It pings a list of registered URLs on a
schedule, records the HTTP status code, response time and timestamp of every
check, and renders live up/down state on a dashboard.

```
┌──────────┐   /api/*    ┌──────────┐   pg    ┌────────────┐
│ frontend │ ──────────► │ backend  │ ──────► │  postgres  │
│ React +  │  (proxied   │ Express  │         │  monitors  │
│ nginx    │  by nginx)  │ + sched. │         │  checks    │
└──────────┘             └────┬─────┘         └────────────┘
                              │ every 60s
                              ▼  GET each registered URL
```

**Stack:** Node 20 + Express + Postgres 16 (backend) · React 18 + Vite behind
nginx (frontend) · Docker Compose (orchestration).

---

## 1-Line Setup

```bash
docker compose up --build
```

Then open **http://localhost:3080**.

That single command builds both images, starts Postgres, waits for it to pass a
healthcheck, creates the schema on boot, and starts the checker loop. No
migrations or seed steps to run by hand.

| Service  | URL                     | Notes                              |
| -------- | ----------------------- | ---------------------------------- |
| Frontend | http://localhost:3080   | Dashboard                          |
| Backend  | http://localhost:8080   | REST API (also proxied at `/api`)  |
| Postgres | internal only           | Data persists in the `pgdata` volume |

If a port is already taken on your machine, override it:

```bash
FRONTEND_PORT=4000 BACKEND_PORT=9000 docker compose up --build
```

Tear down with `docker compose down` (add `-v` to drop the database volume).

---

## Testing Steps — verifying "up" and "down"

The point of this test is that a healthy URL and a broken URL land in visibly
different states. Bring the stack up, then either use the UI or paste the curl
block below.

### Via the UI

1. Open http://localhost:3080.
2. In the URL field enter `https://example.com`, label it `Healthy`, click **Add URL**.
3. Add a second URL: `https://this-domain-should-not-resolve-abc123.com`, label `Broken`.
4. Each row is checked the moment it's added — no need to wait for the next sweep.
   Within a second or two the table shows:
   - **Healthy** → green `UP` pill, code `200`, a real response time.
   - **Broken** → red `DOWN` pill, `ENOTFOUND` in place of a status code.
5. The dashboard re-polls every 5s, so state updates without a manual refresh.

### Via curl

```bash
# a healthy URL
curl -X POST localhost:3080/api/monitors \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","name":"Healthy"}'

# an unreachable URL (DNS never resolves)
curl -X POST localhost:3080/api/monitors \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://this-domain-should-not-resolve-abc123.com","name":"Broken"}'

# a reachable host that returns an error status
curl -X POST localhost:3080/api/monitors \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/no-such-page","name":"404 page"}'

# read the dashboard payload back
curl -s localhost:3080/api/monitors | python3 -m json.tool
```

Actual output from a local run of exactly these commands:

| Target                                        | Status | Code        | Response |
| --------------------------------------------- | ------ | ----------- | -------- |
| `https://example.com/`                        | UP     | `200`       | 101 ms   |
| `https://this-domain-should-not-resolve-…com/`| DOWN   | `ENOTFOUND` | 6 ms     |
| `https://example.com/no-such-page`            | DOWN   | `HTTP 404`  | 193 ms   |

The third case is the interesting one: the host is perfectly reachable but the
response is an error, so **reachability alone isn't treated as health**. A URL
counts as up only on a 2xx/3xx; 4xx, 5xx, DNS failures, refused connections and
timeouts are all down.

To watch the scheduler work in real time:

```bash
docker compose logs -f backend
# [check] https://example.com/ -> UP (200) 101ms
# [check] https://this-domain-should-not-resolve-abc123.com/ -> DOWN (ENOTFOUND) 6ms
```

You can also flip a URL from up to down live: add `http://localhost:8080/api/health`
as a monitor (it will be UP), then `docker compose stop backend`… though of
course the checker stops with it. A better live demo is to monitor a container
you can kill independently, or simply unplug your network for a minute and watch
every row go red on the next sweep.

---

## API

| Method   | Route                      | Purpose                                        |
| -------- | -------------------------- | ---------------------------------------------- |
| `GET`    | `/api/health`              | Liveness probe                                 |
| `GET`    | `/api/monitors`            | All monitors + latest check + 24h uptime       |
| `POST`   | `/api/monitors`            | Register a URL — `{"url": "...", "name": "…"}` |
| `GET`    | `/api/monitors/:id/checks` | Last 50 individual checks for one monitor      |
| `DELETE` | `/api/monitors/:id`        | Stop monitoring a URL                          |

Configurable via environment (see `docker-compose.yml`): `CHECK_INTERVAL_MS`
(default `60000`), `CHECK_TIMEOUT_MS` (default `10000`), `DATABASE_URL`, `PORT`.

### Data model

`monitors` holds the registered URLs. `checks` holds one immutable row per ping
(`status_code`, `response_ms`, `is_up`, `error`, `checked_at`) with a
`monitor_id` foreign key. Keeping every check rather than overwriting a "current
status" column is what makes the 24h uptime figure and any future history graph
a query rather than a rewrite.

---

## Deployment Sketch

A hypothetical Terraform sketch lives in [`infra/main.tf`](infra/main.tf). It is
illustrative and not meant to be applied as-is. The topology:

```
Route53 ──► ALB (ACM/TLS)
              ├── /api/*  ──► ECS Fargate: backend  ──► RDS Postgres (private subnet)
              └── /*      ──► ECS Fargate: frontend (nginx)
```

**The reasoning:**

- **Same artifacts.** The two images built by `docker compose` are pushed to ECR
  and run unchanged on Fargate. Local and prod run the same thing; no separate
  build path to drift.
- **ECS Fargate over EC2/Kubernetes.** Two small stateless services do not
  justify a cluster to babysit. Fargate is the least infrastructure that still
  gives rolling deploys, health checks and log shipping. For an MVP this small,
  Fly.io or Render would be an equally defensible call with even less YAML.
- **RDS over a Postgres container.** The one stateful component is the one worth
  paying someone else to run: backups, patching and PITR for free.
- **Path-based routing on one ALB** keeps the frontend and API same-origin, so
  the nginx proxy rule from local dev carries over and there's no CORS or cookie
  domain story to get wrong.
- **Secrets** come from Secrets Manager and are injected as task secrets, so the
  DB password is never in an image or in state output.

**The known scaling limit (the honest part).** The scheduler is a `setInterval`
inside the API process. That is deliberate for MVP scale — a few dozen URLs at
one check per minute is trivial work, and an in-process loop means no queue, no
broker, no extra container. But it means **the backend service cannot be scaled
past one task**: two tasks would each run the loop and double-ping every URL.

The first thing to fix when this stops being an MVP is to split the checker out
of the API and give it a leader election or a work queue — a Postgres advisory
lock is the cheapest option that requires no new infrastructure, an SQS fan-out
with a Lambda per check is the natural next step, and it's also what unlocks
checking from multiple regions. Until then, `desired_count = 1` on the backend
and horizontal scale on the (stateless) frontend only.

---

## Repository Structure

```
.
├── backend/            # Express API + scheduler
│   ├── src/
│   │   ├── index.js    # routes, bootstrap
│   │   ├── db.js       # pool, schema, boot-time retry
│   │   └── checker.js  # ping logic + interval loop
│   └── Dockerfile
├── frontend/           # React + Vite dashboard
│   ├── src/
│   │   ├── App.jsx     # table, add form, 5s poll
│   │   └── styles.css
│   ├── nginx.conf      # static serving + /api proxy
│   └── Dockerfile      # multi-stage: node build -> nginx
├── infra/main.tf       # hypothetical deployment sketch
├── docker-compose.yml  # db + backend + frontend
└── AI_LOG.md           # how this was built with AI
```

## Design notes

- **Polling, not WebSockets.** At this scale a 5s `GET /api/monitors` is enough
  for the UI to feel live, and it costs one endpoint instead of a socket
  lifecycle to manage.
- **One query per dashboard load.** `GET /api/monitors` uses `LEFT JOIN LATERAL`
  to fetch each monitor's most recent check and its 24h uptime in a single round
  trip, instead of N+1 queries per row.
- **Boot-time DB retry.** Compose's healthcheck gates startup, but the backend
  still retries its first connection — a healthcheck-passing Postgres can still
  refuse a connection for a moment, and a crash-looping API is a bad first
  impression of `docker compose up`.
- **Checks are concurrent.** A sweep fires all URLs at once via
  `Promise.allSettled`, so one slow host times out on its own without holding up
  the rest.
