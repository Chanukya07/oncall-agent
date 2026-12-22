# On-Call Agent

Live: https://oncall-agent-tawny.vercel.app

AI agents that take the page when a live app throws an error. They reproduce the crash in a sandbox, find the root cause, write the smallest fix, and prove it works before anyone is told it's fixed.

## How it works

```
Error in production
  → Incident commander   reads the error, triages severity, picks suspect files
  → Repro agent          replays the failing request in a Vercel Sandbox (network locked)
  → Investigators        one subagent per suspect file, in parallel, each decides if the root cause is there
  → Fixer                writes a search/replace patch for the best finding
  → Verifier             replays the request on the patched code and reruns the existing tests
  → Postmortem           root cause, diff, verification, prevention, timeline
```

A fix only counts when the verifier sees the failing request stop crashing and no test that passed before now fails. If a patch is rejected, the fixer gets the verifier's output and one more try. If the crash can't be reproduced, the agent stops and escalates instead of guessing.

## The live demo store

The site runs a small store with two real bugs:

- **Saved cart with a discontinued product:** `TypeError: Cannot read properties of undefined (reading 'name')` in `src/cart.js`. The crash is in the cart; the cause is a product that was taken off the catalog.
- **Boston ZIP code:** `RangeError: Invalid time value` thrown by `toISOString` in `src/delivery.js`. The crash is in the date; the cause is a missing shipping region for ZIP codes starting with 0.

Place an order on the page and the store fails for real (HTTP 500). Then page the agent and watch it work, or replay a saved run.

You can also point it at your own public JavaScript or TypeScript repo with a pasted stack trace. The repro agent then writes its own script to trigger the error first.

## Stack

- Next.js 16 (App Router), streaming NDJSON events to the page
- Vercel Sandbox: one Firecracker microVM per incident, outbound network blocked after setup
- Free models through OpenRouter, with a strict request budget (about 4 model calls per demo incident)

## Run it

```bash
npm install
npm test        # full pipeline on both demo incidents with a scripted model, no API calls
npm run dev
```

Environment variables for live runs:

| Name | What it does |
| --- | --- |
| `OPENROUTER_API_KEY` | Model key (free models only) |
| `INVITE_TOKENS` | Comma-separated tokens. Live runs open from a share link `/?invite=TOKEN`; anyone without one can still break the store and watch replays |
| `CHECK_CODE` | Guards the `GET /api/incident?check=` key self-check |

Sandboxes authenticate with the project's Vercel OIDC token when deployed.
