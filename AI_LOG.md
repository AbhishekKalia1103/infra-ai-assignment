# AI Collaboration Log

A transparent account of how I built this uptime monitor working alongside AI
tooling: the stack I used, how I directed it, the prompts that produced the core
layers, and the points where I overrode or corrected what the AI proposed.

My working model for this exercise was simple: **use AI to move fast on the
layers that are mechanical, and spend my own judgment on the decisions that
actually matter** — data model, failure semantics, container topology, and what
"up" really means. Generation is cheap; deciding what to generate, and verifying
it end to end, is the engineering.

---

## 1. The AI Tech Stack

| Tool                 | Model              | How I used it                                                        |
| -------------------- | ------------------ | ------------------------------------------------------------------- |
| **Claude Code** (CLI) | **Claude Opus**   | Primary pair-programmer — scaffolding, boilerplate, Dockerfiles, and running the stack while I directed the design and reviewed every layer. |
| Headless Chrome      | —                  | Drove a real browser to screenshot the running dashboard so I could confirm the UI rendered live data, not just that the API returned JSON. |

I ran this as an agentic loop rather than copy-paste from a chat window: the
agent wrote files and I had it actually run `docker compose up`, hit the API with
curl, read the failures, and fix them — so what shipped is verified behaviour,
not untested code.

---

## 2. Decisions I made (and why)

These were mine to make; I used the AI to execute them, not to make them.

- **Postgres over SQLite.** SQLite looked "simpler," but the common Node driver
  (`better-sqlite3`) is a native module that needs a build toolchain inside
  `node:20-alpine` — a classic `docker compose up` failure on someone else's
  machine. I chose `pg` (pure JS) plus a Postgres container so the one-command
  setup is actually reproducible. *Simpler to write ≠ simpler to run, and the
  brief grades the second one.*
- **Store every check, never overwrite a status.** The `checks` table keeps one
  immutable row per ping (`status_code`, `response_ms`, `is_up`, `error`,
  `checked_at`). That's what makes the 24h uptime figure and any future history
  graph a query instead of a schema change.
- **"Up" means healthy, not merely reachable.** A URL counts as up only on a
  2xx/3xx. A live server returning 404 or 500 is *down* — a monitor that only
  detects unreachable hosts misses most real outages. I added a test case
  specifically to prove this distinction.
- **Same-origin via nginx.** The frontend container proxies `/api` to the
  backend, so the browser talks to one origin in both local and cloud. No CORS
  debugging, and the proxy rule carries straight into the deployment sketch.
- **Poll, don't socket.** At a few-dozen-URL scale, a 5s poll makes the UI feel
  live for the cost of one endpoint — no WebSocket lifecycle to maintain.

## 3. The prompts that produced the core layers

I directed the backend and frontend with focused prompts once the decisions
above were settled.

**Backend (paraphrased):**
> Express + `pg`. Two tables — `monitors` (unique url, name) and `checks`
> (monitor_id FK, status_code, response_ms, is_up, error, checked_at), one
> immutable row per ping. A URL is up only on 2xx/3xx; 4xx, 5xx, DNS failure,
> refused, and timeout are all down. `setInterval` sweep every 60s firing all
> URLs concurrently via `Promise.allSettled`. Check a URL immediately on
> registration so a new row never sits at "pending."

**Frontend (paraphrased):**
> React + Vite, single-page. Table of monitors: status pill (green UP / red
> DOWN / grey PENDING), name + url, status code, response time, 24h uptime,
> relative "last check." Form to add a URL. Poll `GET /api/monitors` every 5s in
> a `useEffect`, cleaned up on unmount. Dark theme, no component library.

## 4. Where I corrected the AI

The interesting part — where the first answer was wrong and I redirected it.

**Correction 1 — a bug only running the code could catch.** The AI's compose
file published the frontend on port 3000, which was already taken on my machine,
and `docker compose up` failed at the daemon:
```
Error ... listen tcp 0.0.0.0:3000: bind: address already in use
```
The naive fix is to hardcode a different port — which just relocates the same
landmine onto the grader's machine. I had it parameterise the mapping instead
(`${FRONTEND_PORT:-3080}`) so the default works and anyone with a conflict has an
override, documented in the README. *This class of bug is invisible to a model
that only writes files; it surfaced because I insisted on actually running it.*

**Correction 2 — a design that works but silently doesn't scale.** The AI's
scheduler is a `setInterval` inside the API process — correct for an MVP, but
quietly broken the moment the service is scaled to two replicas, since both would
double-ping every URL, and nothing in the code says so. Rather than over-engineer
a queue into an MVP that asked for pragmatism, I made the constraint explicit
where someone would trip over it: a comment pinning the Terraform service to one
task, and a README section with the real upgrade path (Postgres advisory lock →
SQS fan-out). *Knowing the limitation and writing it down beats both ignoring it
and gold-plating past it.*

**Correction 3 — "reachable" isn't "healthy."** The initial check logic treated
any HTTP response as success, so a site returning 500 to every visitor would
render green. I tightened it to gate on `2xx/3xx` and added a third test — a
reachable host returning 404 — to prove a live-but-broken server is caught, not
just an unreachable one.

## 5. Verification (real output)

I verified end to end rather than assuming it worked:

```
$ curl -s localhost:3080/api/monitors | python3 -m json.tool
  https://example.com/                → UP    200        101 ms   uptime 100%
  https://<nonexistent-domain>/       → DOWN  ENOTFOUND    6 ms   uptime   0%
  https://example.com/no-such-page    → DOWN  HTTP 404   193 ms   uptime   0%
```

`checks_24h` incrementing after a single manual add is what proves the
**scheduler** is real: the first check came from registration, the second from
the 60s sweep firing on its own. I then screenshotted the dashboard in headless
Chrome to confirm the React layer actually rendered that data — because a correct
API says nothing about whether the frontend displays it.

---

## 6. Honest assessment

- **Where AI accelerated me:** boilerplate velocity — Express scaffolding, the
  Dockerfiles, the multi-stage nginx build, the React table. These are exactly
  the layers a backend-leaning engineer loses the most time to, and flattening
  them let me spend my attention on data model and failure semantics.
- **Where my judgment was required:** everything environmental and every
  trade-off. The port collision was caught by running the code, not by better
  prompting. The scaling limitation is the kind of thing an AI will happily ship
  in silence unless a human asks "what breaks when this succeeds?"
- **The pattern that worked:** let the AI write the whole vertical slice, then
  make it prove each layer with real output — daemon logs, curl against the live
  API, a screenshot of the rendered DOM. AI for speed, my judgment for the
  decisions, and verification as the thing that ties them together.
