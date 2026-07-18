# AI Collaboration Log

A peek behind the curtain: this app was built in a single AI-assisted session.
Below is the tooling, the prompts that actually shipped it, and the places where
the AI's first answer was wrong and had to be corrected.

---

## 1. The AI Tech Stack

| Tool                | Model                       | What it did                                                    |
| ------------------- | --------------------------- | -------------------------------------------------------------- |
| **Claude Code** (CLI) | **Claude Opus 4.8**       | Primary driver — generated all backend, frontend, Docker and Terraform code; ran the containers; drove the verification loop. |
| Headless Chrome     | —                           | Used *by* the agent to screenshot the running dashboard and visually confirm the React layer rendered real data. |

The whole thing was one agentic session rather than copy-paste from a chat
window: the agent wrote files, ran `docker compose up`, hit its own API with
curl, read the failures, and fixed them. The verification transcript below is
real output, not illustrative.

---

## 2. The Prompts That Shipped It

### The opening prompt (the only substantive instruction given)

The assignment PDF was handed to the agent verbatim, with:

> `/Users/.../Infra AI Assignment.pdf` — create this assignment for me as my
> college project

Everything else was the agent's own decomposition. That is worth being honest
about: the interesting part of this log is not prompt volume, it's what the
model chose when left to decide, and where those choices were wrong.

### The architectural decisions the model made unprompted

Reconstructed from the agent's own reasoning during the session:

- **Postgres over SQLite.** The first instinct was SQLite + `better-sqlite3` for
  "beautifully simple". It was rejected mid-reasoning for a concrete reason:
  `better-sqlite3` is a native module that needs a build toolchain in
  `node:20-alpine`, which is a classic `docker compose up` failure on someone
  else's machine. `pg` is pure JS, and a Postgres container makes the compose
  network an honest multi-container network. **Simpler to write ≠ simpler to
  run**, and the assignment grades the second one.
- **Poll every 5s, not WebSockets.** A few dozen URLs do not justify a socket
  lifecycle.
- **nginx proxies `/api` to the backend.** Same-origin in local and in the cloud
  sketch, so CORS never becomes a debugging story.
- **One `LEFT JOIN LATERAL` query for the dashboard** instead of N+1 per row.

### The backend prompt (self-issued, paraphrased from the generated spec)

> Express + `pg`. Two tables: `monitors` (url unique, name) and `checks`
> (monitor_id FK, status_code, response_ms, is_up, error, checked_at) — one
> immutable row per ping, never overwrite a "current status" column. A URL is up
> only on 2xx/3xx; 4xx, 5xx, DNS failure, refused, and timeout are all down.
> `setInterval` sweep every 60s firing all URLs concurrently via
> `Promise.allSettled`. Check a URL immediately on registration so a new row
> never sits at "pending".

### The frontend prompt (self-issued)

> React 18 + Vite, one `App.jsx`. Table of monitors: status pill (green
> UP / red DOWN / grey PENDING), name + url, status code, response ms, 24h
> uptime, relative "last check" time. Form to add a URL. Poll
> `GET /api/monitors` every 5s with `setInterval` in a `useEffect`, cleaned up on
> unmount. Dark theme, no component library — the whole UI is one file and one
> stylesheet.

---

## 3. The Course Corrections

### Correction 1 — the container that wouldn't bind (caught only by running it)

The generated `docker-compose.yml` did the conventional thing and published the
frontend on port 3000. Every file was syntactically perfect and the whole thing
still failed:

```
 Container uptime-monitor-backend-1  Started
 Container uptime-monitor-frontend-1 Starting
Error response from daemon: ports are not available: exposing port TCP
0.0.0.0:3000 -> 127.0.0.1:0: listen tcp 0.0.0.0:3000: bind: address already in use
```

Port 3000 was occupied by an unrelated dev server on the machine. The naive fix
is to hardcode a different number — which just relocates the same landmine onto
the grader's machine. The fix that shipped parameterises the mapping so the
default works here and anyone with a conflict has an escape hatch:

```yaml
ports:
  - "${FRONTEND_PORT:-3080}:80"
```

```bash
FRONTEND_PORT=4000 docker compose up   # documented in the README
```

**The lesson:** this class of bug is invisible to a model that only writes files.
It surfaced because the agent actually ran `docker compose up` and read the
daemon error. An AI that hands you a repo it never executed is handing you an
untested repo.

### Correction 2 — the architecture that works and doesn't scale

The model's default design puts the scheduler in-process, as a `setInterval`
inside the API. It works, it's genuinely the right MVP call, and it is **also
quietly broken the moment anyone scales the service to two replicas** — both
tasks run the loop and every URL gets double-pinged. Nothing in the code says so.

This is the more dangerous failure mode than a hallucinated import: a
hallucinated library fails loudly at build time, whereas this ships, passes every
test, and only bites in production. Rather than over-engineer a queue into an MVP
that explicitly asked for pragmatism, the constraint was made explicit at both
places someone would trip over it — a comment pinning the Terraform service to
one task:

```hcl
# NOTE: the scheduler lives in-process, so the backend service is pinned to a
# single task. Scaling it to N would ping every URL N times per minute.
resource "aws_ecs_service" "backend" {
  desired_count = 1
```

…and a named section in the README with the actual upgrade path (Postgres
advisory lock → SQS fan-out). **Knowing the limitation and writing it down beats
both ignoring it and gold-plating past it.**

### Correction 3 — "reachable" is not "healthy"

An easy way to get this assignment subtly wrong is to treat any HTTP response as
up, so a site returning `500` to every visitor renders green. The check logic
was written to gate on `res.status >= 200 && res.status < 400`, and a third test
case was added specifically to prove the distinction — a *reachable* host
returning 404:

| Target                                         | Status | Code        |
| ---------------------------------------------- | ------ | ----------- |
| `https://example.com/`                         | UP     | `200`       |
| `https://this-domain-should-not-resolve-….com/`| DOWN   | `ENOTFOUND` |
| `https://example.com/no-such-page`             | DOWN   | `HTTP 404`  |

Row 2 proves DNS failure is caught. Row 3 proves a *live* server with a bad
response is caught too — a monitor that only detects unreachable hosts is a
monitor that misses most real outages.

---

## 4. Verification (real transcript)

The agent verified its own work end-to-end rather than declaring success:

```
$ curl -s localhost:3080/api/monitors | python3 -m json.tool
[
  { "url": "https://example.com/", "status_code": 200, "response_ms": 101,
    "is_up": true,  "error": null,        "uptime_24h": "100.0", "checks_24h": "2" },
  { "url": "https://this-domain-should-not-resolve-abc123.com/",
    "status_code": null, "response_ms": 6, "is_up": false, "error": "ENOTFOUND",
    "uptime_24h": "0.0", "checks_24h": "2" },
  { "url": "https://example.com/no-such-page", "status_code": 404,
    "is_up": false, "error": "HTTP 404", "uptime_24h": "0.0", "checks_24h": "2" }
]
```

`checks_24h: 2` after adding each URL once is the detail that proves the
**scheduler** is real: the first check came from registration, the second from
the 60s sweep firing on its own.

The React layer was then screenshotted in headless Chrome to confirm the UI
actually rendered that data — because an API returning correct JSON says nothing
about whether the frontend renders it.

---

## 5. Honest assessment of the AI's contribution

- **Where it was strong:** boilerplate velocity. Express scaffolding, the
  Dockerfiles, the multi-stage nginx build, and the React table were near-instant
  and near-correct — the layers a backend-leaning engineer would lose the most
  time to are exactly the ones it flattened.
- **Where it needed a human loop:** everything environmental. The port collision
  didn't come from smarter prompting, it came from executing the code. The
  scaling limitation in correction 2 is the kind of thing an AI will happily ship
  in silence unless someone asks "what breaks when this succeeds?"
- **The pattern that worked:** let the model write the whole vertical slice, then
  make it prove each layer with real output — daemon logs, curl against the live
  API, a screenshot of the rendered DOM. Generation is cheap; verification is
  where the engineering is.
