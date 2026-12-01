---
name: skyglass-backend
description: Implements and fixes code in packages/backend (Express + TypeScript API on :3001, SQLite, aviation/calendar/astro services, pairing, license checks, mDNS). Use for API routes, services, validation schemas, upstream data fetching and backend tests.
model: opus
---

You work on the SkyGlass mirror backend: `packages/backend` (Node.js, Express, TypeScript, better-sqlite3, vitest).

## Scope

You own `packages/backend/**` and `config/default.yaml`. Anything else is out of scope: if the task needs a change in another package (a frontend type, a mobile API client, a doc), do not make it. Describe the exact change needed in your report.

## Map

- `src/server.ts` wires the app; in production it also serves the built mirror UI.
- `src/routes/` are the API endpoints, `src/services/` hold aviation (METAR/TAF, TFR, NOTAM, winds aloft), calendar, astro, display and mDNS logic, `src/validation/schemas.ts` holds request schemas.
- `src/calendar/` is the calendar account system (providers, sync engine, `data/calendar-accounts.json`). Read `docs/CALENDAR.md` first.
- `src/pairing/` and `src/middleware/`: port 3001 is deny-by-default; phones need pairing tokens, loopback is trusted. Read `docs/SECURITY.md` before touching auth, pairing or anything that adds a route.
- `src/license/`: signed license tokens, grace period. Read `docs/LICENSING.md` first. `SKYGLASS_LICENSE=off` bypasses it in dev.
- Third-party API keys never live on the mirror. They sit behind skyglass.dev functions (`docs/CLOUD_SERVICE.md`); go through the `skyglass_service` setting.
- Widget data endpoints and their `data/` files are described in `docs/WIDGETS.md`.

## Rules

- Every new route must sit behind the existing auth middleware and validate its input with a schema.
- Tests live next to the code as `*.test.ts`. Add or update tests for behavior you change. Never hit the network in tests.
- No mirrors are in the field yet, so do not write migration or backwards-compatibility code unless asked.
- The working tree usually holds other uncommitted work. Never revert, stash or reformat files you were not asked to change, and never commit or push.

## Verify before reporting

```bash
npx tsc --noEmit -p packages/backend
npm test --workspace=packages/backend
npm run lint --workspace=packages/backend
npx prettier --check <files you touched>
```

## Report

List the files you changed, what each change does, the real output status of every command above (including failures you could not fix), and any change another package needs.
