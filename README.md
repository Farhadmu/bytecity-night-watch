# BYTE CITY — Night Watch Engine

> **RUET CSE Fest 2K27 | BYTE CITY AI Hackathon (Mission 01 — Online Preliminary)**  
> A deterministic, concurrency-safe real-time banking fraud detection and transaction decision engine built with **TypeScript**, **Fastify v5**, and **SQLite WAL (`node:sqlite`)**.

---

## Overview

**Night Watch** processes live streams of simulated banking events per isolated `session_id` and returns synchronous decisions (`APPROVE`, `HOLD`, `DECLINE`, `ACK`) over HTTP within strict latency limits.

### Key Engineering Capabilities
- **Deterministic English-to-Rule Compiler**: Translates natural-English fraud rules (following *Rule Language §1.7* conventions and *§2 Keyword Table*) into executable ASTs in sub-millisecond time—no external LLM calls or runtime API latency.
- **Complete Fact & Feature Engine**: Implements all **8 built-in facts** and **49 published feature keywords** over `seq`-ordered session history, including events processed prior to `RULES_UPDATE`.
- **7-Step Banking Ledger & Analyst Verdicts**: Handles money-in (`SALARY_CREDIT`, `REMITTANCE_IN`), money-out (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`), `INTERNAL` rail transfers, Dhaka-clock hourly `hold_capacity_per_hour`, irreversible `FREEZE` actions, and `ANALYST_VERDICT` (`FRAUD` / `LEGIT` + `confirmed_fraud`).
- **Out-of-Order & Messy Delivery Resilience**: Buffers out-of-order events per session using the session's configured `config.gap_timeout_ms`, drains contiguous sequences immediately upon missing-event arrival, skips timed-out gaps cleanly (`409 STALE_SEQ`), and replays idempotent responses (`409 PAYLOAD_MISMATCH` on conflicting payloads).
- **Atomic Persistence & Restart Recovery**: Persists full session state inside `BEGIN IMMEDIATE ... COMMIT` SQLite WAL transactions (`node:sqlite`), recovering balances, processed sequences, idempotency records, and unresolved holds across restarts.

---

## Architecture

```text
POST /decide
  │
  ├─► [1] Strict JSON & Schema Validation (MALFORMED_JSON, UNKNOWN_TYPE, MISSING_FIELD, INVALID_FIELD)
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
           ├─ SESSION_START / RULES_UPDATE ──► Deterministic English-to-Rule Compiler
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
│   │   ├── manager.ts           # Per-session lock, OOO sequencer, gap timer, idempotency coordinator
│   │   └── store.ts             # Atomic SQLite WAL persistence (node:sqlite)
│   └── utils/
│       ├── time.ts              # Dhaka (+06:00) calendar days, hour keys, and whole-minute math
│       └── canonical.ts         # Recursive canonical JSON serializer for PAYLOAD_MISMATCH detection
├── tests/                       # 8 Vitest suites (Night 0, all 49 features, compiler, concurrency, persistence)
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
- **Errors (`400` / `409` / `422`)**: `{"error":"<CODE>"}` (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`, `PAYLOAD_MISMATCH`, `STALE_SEQ`, `COMPILATION_FAILED`)

---

## Local Development & Testing

**Prerequisites:** Node.js `>= 24.0.0` (uses built-in `node:sqlite`).

```bash
npm install
npm run build
npm test
npm start
```

### Test Coverage
Run `npm test` to execute all 8 automated test suites (23 tests):
- `tests/night0.test.ts` — Full official `Night_Watch_Night_0.json` replay including concurrent OOO `[4, 3]` wave.
- `tests/all-events-and-errors.test.ts` — End-to-end HTTP verification of all 15 event types and all 9 error codes.
- `tests/features.test.ts` — Individual verification of all 49 published feature keywords and 8 built-in facts.
- `tests/compiler.test.ts` — Night 0 ASTs, Section 1.7 strict types, Bangla/Unicode quotes, empty lists/groups, negation, and hidden-night phrasing variations.
- `tests/rule-engine-ledger.test.ts` — Operators, NFC `contains_any`, tie-breaking, `stop: false`, Dhaka-hour hold capacity, `INTERNAL` transfers, `FREEZE`, and `ANALYST_VERDICT`.
- `tests/ordering-idempotency-persistence.test.ts` — Dynamic `config.gap_timeout_ms`, early-arrival timer cancellation, `STALE_SEQ`, concurrent/post-update idempotency, `400` vs `422`, and full SQLite server restart recovery.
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
3. **Verify Live Deployment:**
   ```bash
   curl https://<your-domain>/health
   # {"status":"ok"}
   ```
