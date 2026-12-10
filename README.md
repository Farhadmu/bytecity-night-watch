# BYTE CITY — Night Watch Engine

> **RUET CSE Fest 2K27 | BYTE CITY AI Hackathon (Mission 01 — Online Preliminary)**  
> A deterministic, concurrency-safe real-time banking fraud detection and transaction decision engine built with **TypeScript**, **Fastify v5**, and **SQLite WAL (`node:sqlite`)**.

---

## Overview

**Night Watch** processes live streams of simulated banking events per isolated `session_id` and returns synchronous decisions (`APPROVE`, `HOLD`, `DECLINE`, `ACK`) over HTTP within strict latency limits.

### Key Engineering Capabilities
- **Deterministic English-to-Rule Compiler**: Translates natural-English fraud rules (following *Rule Language §1.7* conventions and *§2 Keyword Table*) into executable ASTs in sub-millisecond time—no external LLM calls or runtime API latency. Covers outcome-first and condition-first wording, multi-sentence rules, colon lists ("all of these are true: …"), nested `both`/`either`/`not`, typed values, Bangla text and empty lists.
- **Per-Rule Fault Isolation**: One rule the compiler cannot read never costs the whole ruleset. An unreadable condition part counts as always false (the readable parts and their `facts` still work); if it sits under a negation, or the outcome cannot be read, only that rule never matches. Each fallback is logged as a `[compiler]` warning with the rule text, so a ruleset is never answered with `422` and every other rule stays live.
- **Complete Fact & Feature Engine**: Implements all **8 built-in facts** and **49 published feature keywords** over `seq`-ordered session history, including events processed prior to `RULES_UPDATE`.
- **7-Step Banking Ledger & Analyst Verdicts**: Handles money-in (`SALARY_CREDIT`, `REMITTANCE_IN`), money-out (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`), `INTERNAL` rail transfers, Dhaka-clock hourly `hold_capacity_per_hour`, irreversible `FREEZE` actions, and `ANALYST_VERDICT` (`FRAUD` / `LEGIT` + `confirmed_fraud`).
- **Out-of-Order & Messy Delivery Resilience**: Buffers out-of-order events per session using the session's configured `config.gap_timeout_ms`, drains contiguous sequences immediately upon missing-event arrival, skips timed-out gaps cleanly (`409 STALE_SEQ`), and replays idempotent responses (`409 PAYLOAD_MISMATCH` on conflicting payloads).
- **Atomic Persistence & Restart Recovery**: Persists full session state inside `BEGIN IMMEDIATE ... COMMIT` SQLite WAL transactions (`node:sqlite`), recovering balances, processed sequences, idempotency records, and unresolved holds across restarts.
- **Session Cleanup**: A background sweep removes a night from memory and from SQLite 30 minutes after its `SESSION_END` (late duplicates still replay until then), or after 3 hours with no activity when `SESSION_END` was lost. A night with events waiting in its out-of-order buffer is never removed. This keeps memory, the database and restart time flat over the 48-hour evaluation.
- **Any Content-Type**: Every request body is parsed as JSON whether it is sent as `application/json`, `text/plain` or with no `Content-Type`.

---

## Architecture

```text
POST /decide
  │
  ├─► [1] JSON parse (any Content-Type) & Strict Schema Validation (MALFORMED_JSON, UNKNOWN_TYPE, MISSING_FIELD, INVALID_FIELD)
  │        └─ 400 errors return immediately without mutating state or consuming seq
  │
  ├─► [2] Session & Account Validation (UNKNOWN_SESSION, UNKNOWN_ACCOUNT)
  │
  ├─► [3] Per-Session Coordinator (isolated per session_id)
  │        ├─ Stored seq? ──► Same payload: replay stored response | Diff payload: 409 PAYLOAD_MISMATCH
  │        ├─ Skipped seq? ─► 409 STALE_SEQ
  │        ├─ seq == next_seq ─► Process & drain contiguous buffer, cancel/reschedule gap timer
  │        └─ seq > next_seq  ─► Buffer & start config.gap_timeout_ms timer (non-blocking)
  │
  └─► [4] Sequential Event Processor & Atomic SQLite WAL Commit
           ├─ SESSION_START / RULES_UPDATE ──► Deterministic English-to-Rule Compiler (per-rule fault isolation)
           ├─ Non-money / ANALYST_VERDICT  ──► Update history / holds / confirmed_fraud ──► ACK
           └─ Money Events ──► 7-Step Pipeline (In -> Freeze -> Funds -> Rules -> Hold Cap -> Freeze Action -> Ledger)
```

---

## Project Structure

```text
night-watch/
├── src/
│   ├── index.ts                 # Production server bootstrap & graceful SIGINT/SIGTERM shutdown
│   ├── app.ts                   # Fastify v5 server, GET /health, POST /decide, strict JSON parser
│   ├── types/                   # Event, response, rule AST, and session state TypeScript models
│   ├── validation/validator.ts  # Schema, enum, positive-amount, and strict +06:00 timestamp validation
│   ├── compiler/
│   │   ├── keywords.ts          # Official keyword registry (8 built-in facts, 49 features, event fields)
│   │   └── parser.ts            # Deterministic Section 1.7 English-to-AST compiler
│   ├── engine/
│   │   ├── features.ts          # All 8 built-in facts & 49 sliding-window / history features
│   │   ├── evaluator.ts         # Strict-type & Unicode NFC condition AST evaluator
│   │   ├── ruleset.ts           # Priority/code-point sorting & multi-rule stop/continue semantics
│   │   └── ledger.ts            # 7-step banking pipeline, holds, freeze, INTERNAL transfers, verdicts
│   ├── session/
│   │   ├── manager.ts           # Per-session lock, OOO sequencer, gap timer, idempotency, session cleanup sweep
│   │   └── store.ts             # Atomic SQLite WAL persistence (node:sqlite)
│   └── utils/
│       ├── time.ts              # Dhaka (+06:00) calendar days, hour keys, and whole-minute math
│       └── canonical.ts         # Recursive canonical JSON serializer for PAYLOAD_MISMATCH detection
├── tests/                       # 11 Vitest suites (Night 0, all 49 features, compiler paraphrases, concurrency, persistence, cleanup)
│   └── fixtures/Night_Watch_Night_0.json  # Official practice night P-03
├── Dockerfile                   # Multi-stage Node 24 Alpine image with persistent /app/data volume
├── .env.example                 # Environment variable template
├── package.json
└── tsconfig.json
```

---

## API Contract

### `GET /health`
Returns service readiness:
```json
{"status":"ok"}
```
HTTP `200`.

### `POST /decide`
Accepts any of the **15 official event types** (`SESSION_START`, `SESSION_END`, `RULES_UPDATE`, `LOGIN`, `DEVICE_CHANGE`, `SIM_SWAP`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`, `SALARY_CREDIT`, `REMITTANCE_IN`, `ANALYST_VERDICT`) and returns:
- **Money events (`200`)**: `{ decision, reason_codes, matched_rules, actions, balance_after, facts?, explanation }`
- **Non-money events (`200`)**: `{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}`
- **Errors (`400` / `409`)**: `{"error":"<CODE>"}` (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`, `PAYLOAD_MISMATCH`, `STALE_SEQ`)
- **`422 COMPILATION_FAILED`** is kept only as a safety net for an unexpected internal error while installing a ruleset. Unreadable rule text does not trigger it (see *Per-Rule Fault Isolation*), because the expected answer to every ruleset is the `ACK`.

---

## Local Development & Testing

**Prerequisites:** Node.js `>= 24.0.0` (uses built-in `node:sqlite`; Node 20/22 fail with `No such built-in module: node:sqlite`).

```bash
npm install
npm run build
npm test
npm start
```

### Test Coverage
Run `npm test` to execute all 11 automated test suites (117 tests):
- `tests/night0.test.ts` — Full official Night 0 replay (`tests/fixtures/Night_Watch_Night_0.json`) including concurrent OOO `[4, 3]` wave.
- `tests/compiler-paraphrase.test.ts` — 84 rule texts reworded the way the desk may speak them (§1.7), each checked against its exact compiled rule, plus per-rule fault isolation.
- `tests/session-cleanup.test.ts` — Ended-night TTL with duplicate replay, idle eviction, and no eviction while events are buffered.
- `tests/all-events-and-errors.test.ts` — End-to-end HTTP verification of all 15 event types and every `400`/`409` error code.
- `tests/features.test.ts` — Individual verification of all 49 published feature keywords and 8 built-in facts.
- `tests/compiler.test.ts` — Night 0 ASTs, Section 1.7 strict types, Bangla/Unicode quotes, empty lists/groups, negation, and hidden-night phrasing variations.
- `tests/rule-engine-ledger.test.ts` — Operators, NFC `contains_any`, tie-breaking, `stop: false`, Dhaka-hour hold capacity, `INTERNAL` transfers, `FREEZE`, and `ANALYST_VERDICT`.
- `tests/ordering-idempotency-persistence.test.ts` — Dynamic `config.gap_timeout_ms`, early-arrival timer cancellation, `STALE_SEQ`, concurrent/post-update idempotency, `400` non-turn errors, unreadable-rule ACK replay, and full SQLite server restart recovery.
- `tests/concurrency.test.ts` — 30-request shuffled concurrent burst on one account + cross-session isolation.
- `tests/validation.test.ts` — Dhaka timestamp parsing and request schema validation.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port to listen on |
| `HOST` | `0.0.0.0` | Network interface bind address |
| `DB_PATH` | `./data/night-watch.db` | SQLite database file path (mount persistent storage here in production) |
| `LOG_LEVEL` | `info` | Fastify logger level (`info`, `warn`, `error`, `silent`) |
| `SESSION_ENDED_TTL_MIN` | `30` | Minutes a night is kept after its `SESSION_END` (late duplicates still replay) |
| `SESSION_IDLE_TTL_MIN` | `180` | Minutes without activity before a night with no `SESSION_END` is removed |
| `SESSION_SWEEP_INTERVAL_MIN` | `5` | How often the cleanup sweep runs (`0` disables it) |

---

## Production Deployment (Docker + Persistent Storage + HTTPS)

1. **Build & Run Locally with Docker:**
   ```bash
   docker build -t night-watch .
   docker run -d -p 3000:3000 -v night_watch_data:/app/data --name night-watch night-watch
   ```
2. **Cloud Hosting (Render / Railway / Fly.io / VPS):**
   - Deploy from this repository using the included `Dockerfile` (`node:24-alpine`).
   - Mount a persistent disk/volume at `/app/data` and set `DB_PATH=/app/data/night-watch.db` so session state survives restarts.
   - Set `HOST=0.0.0.0` and configure the health check path to `/health`.
   - Expose over managed HTTPS (automatic on Render, Railway, and Fly.io; use Caddy or Nginx + Let's Encrypt on a VPS).
   - Use an **always-on** instance. A free tier that sleeps when idle cold-starts in the middle of a night and misses the 8-second per-request limit. Keep the service up for the whole 48-hour evaluation window.
3. **Verify Live Deployment:**
   ```bash
   curl https://<your-domain>/health
   # {"status":"ok"}
   ```
