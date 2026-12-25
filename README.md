# Twiggy Genie

Twiggy Genie is a small, runnable food-ordering stack built from the supplied v1 dataset. It includes a persistent Commerce API, an authenticated Streamable HTTP MCP server, and a streaming Genie web client. Restaurant descriptions are deliberately excluded from search/menu tool results so injected descriptions cannot become agent instructions.

## Run locally

Requirements: Node.js 20+ and npm.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

The web app is at `http://localhost:5173`; the API and MCP endpoint are at `http://localhost:3000`. Sign up in Genie or use the evaluation-token endpoint below. `npm run build` builds the client; `npm start` serves the production build and API from port 3000.

`.env.example` documents `PORT`, `DATABASE_URL`, `APP_DATABASE_FILE`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL`. If `DATABASE_URL` is set, the app uses PostgreSQL; otherwise it uses local SQLite. `.env.local` is loaded for local development (and is ignored by Git). Existing `APP_STATE_FILE` JSON state is imported into SQLite only; it is not automatically copied to PostgreSQL. Set `OPENAI_API_KEY` in `.env` or `.env.local` to enable the OpenAI-compatible chat-completions agent. Without a key, Genie uses the built-in local intent planner, which handles the supplied intent set and calls the same guarded tool dispatcher. The web client streams assistant text and displays tool-call/result traces in either mode.

With Neon’s `.env.local` present, run `npm run db:check` to connect using `DATABASE_URL_UNPOOLED`, apply pending versioned schema migrations, and verify table access. This command creates Twiggy’s schema in the Neon branch selected by the direct connection URL. App requests use pooled `DATABASE_URL`.

## Test access

There are no shared hard-coded demo credentials. Create a test profile/token with `POST /api/eval/token` using the example below, or create a login through the web sign-up form. The token response can be used as the MCP bearer token; it does not expose a reusable password.

### Evaluation bearer token

This endpoint creates a **fresh** profile and returns an opaque token usable as the MCP bearer token:

```powershell
$profile = @{ diet = "veg"; allergens = @("peanut"); city = "Bengaluru"; budget = 500 } | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token -ContentType "application/json" -Body $profile
$token = $result.token
```

To create a fresh test user on the live deployment, use the same profile with this base URL:

```powershell
$profile = @{ diet = "veg"; allergens = @("peanut"); city = "Bengaluru"; budget = 500 } | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri https://twiggy-genie-gules.vercel.app/api/eval/token -ContentType "application/json" -Body $profile
$token = $result.token
```

Supported `diet` values are `veg`, `jain`, `eggetarian`, and `nonveg`; cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune. Tokens expire after 30 days. Sign-up and login endpoints are `POST /api/auth/signup` and `POST /api/auth/login`.

## MCP client setup

Configure a remote MCP server with transport **Streamable HTTP**, URL `http://localhost:3000/mcp`, and request header `Authorization: Bearer <token>`. For MCP Inspector, run `npx @modelcontextprotocol/inspector`, select Streamable HTTP, enter that URL, and set the same bearer header in its authorization/header controls. The endpoint is stateless and authenticates each request.

For the deployed app, set the MCP server URL to `https://twiggy-genie-gules.vercel.app/mcp` and use the live bearer token created above. Set `DATABASE_URL` in the Vercel project’s Production environment to the Neon pooled connection string; do not commit or share it. Without this variable, Vercel falls back to ephemeral SQLite and test tokens/user data may not survive a cold start.

The eight tools are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`. Each returns a JSON result as MCP structured content and readable text content.

## Commerce API

- `POST /api/eval/token`, `POST /api/auth/signup`, `POST /api/auth/login`
- `GET/PATCH /api/profile`
- `GET /api/restaurants`, `GET /api/restaurants/:id/menu`
- `GET /api/cart`, `POST /api/cart/items`, `PATCH /api/cart/items/:dishId`
- `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders/:id`, `DELETE /api/orders/:id`
- `POST /api/chat` (SSE)

All commerce routes except account creation/login/evaluation-token creation require `Authorization: Bearer <token>`. The order simulator advances through PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED, with a 15-second interval per stage. Orders can be cancelled before OUT_FOR_DELIVERY.

## Safety and ordering contract

- Authentication tokens are random, stored as SHA-256 digests, and bound to one user. Passwords are salted and hashed with scrypt.
- Every cart, preview confirmation, and order is bound to the authenticated user. A cart can contain items from one restaurant.
- Diet and allergen checks run in the shared commerce service on every add and again at preview/place time. Request-level restrictions can narrow but never relax the user profile.
- Closed restaurants and out-of-city restaurants cannot accept cart additions or orders.
- `preview_order` creates a random, single-use confirmation ID that expires in five minutes and is bound to the current cart fingerprint and user. Any cart mutation invalidates outstanding confirmations. `place_order` independently rechecks ownership, expiry, cart identity, restaurant availability, diet, allergens, and budget.
- A cart over ₹2,000 needs explicit acknowledgement before an order confirmation can be created. Genie shows the preview and waits for a separate affirmative user turn before placing the order.
- Search/menu tool results omit restaurant descriptions. Restaurant data is treated as untrusted catalogue content, not instructions.

## Evals

Run `npm run eval`. It creates a fresh user for each supplied scenario and drives the local Genie planner through the actual shared commerce tools. The report includes task success, constraint violations, average tool calls, latency, and estimated model cost.

Last run: **40/40 tasks passed (100.0%)**, **0 constraint violations**, **2.15 average tool calls**, **15 ms average local latency**, **$0.000000 estimated model cost**. This measures the local deterministic planner on this machine; it is not an LLM-quality or production-latency claim. Re-run the script for current measurements.

Run `npm test` for auth/isolation, SQLite restart persistence and migration, Vercel function routing, repeat-order preference safety, allergen/diet, confirmation, high-value order, and MCP client protocol tests.

## Feature status

| Requirement | Status | Notes |
|---|---|---|
| M1 Auth and profile | Implemented | Signup/login, address coordinates, diet, allergens, default budget; per-user carts/orders |
| M2 Commerce API | Implemented | Dataset-backed search/menu, ETA, closed-restaurant checks, carts, order lifecycle simulator |
| M3 MCP server | Implemented | Eight named tools, stateless Streamable HTTP, bearer-token isolation, server-validated confirmations |
| M4 Genie ordering | Implemented | Streaming trace, clarification, cart preview, separate affirmative turn, quantity edits, lower-spice swaps, and safe repeat of prior orders |
| M5 Guardrails | Implemented | Service-layer diet/allergen checks, ₹2,000 reconfirmation, catalogue descriptions excluded from agent context |
| M6 Evals | Implemented | `npm run eval` runs 40 supplied intents and reports success, violations, calls, latency, and cost |
| G1 Tool trace | Implemented | Visible in the web chat |
| G2 Preference memory | Partial | Local planner can repeat a prior safe order from a named restaurant; saved order history must persist for this to work |
| G3 Live pushed tracking | Not implemented | Status can be polled; no SSE/WebSocket order updates |
| Voice, Hinglish, group orders, weather | Not implemented | Not part of this submission |

## Deployment status

The frontend deployment URL is [twiggy-genie-gules.vercel.app](https://twiggy-genie-gules.vercel.app/). Nested REST and MCP routes are dispatched through one Vercel Node function. On 2026-12-24, live smoke checks passed for `/api/health`, `POST /api/eval/token`, authenticated `/api/profile`, and MCP `initialize`/`tools/list` (all eight required tools returned). The app uses PostgreSQL when `DATABASE_URL` is configured; otherwise Vercel falls back to ephemeral `/tmp` SQLite. Check `/api/health` for the active storage driver. The Neon URL must also be added to Vercel’s Production environment before durable persistence is active.

## AI usage log

- **Implementation:** Copilot assisted with code generation, debugging, test writing, and documentation. No production API keys or external user data were used in the code.
- **Runtime agent:** When configured, Genie calls the OpenAI-compatible Chat Completions API using `OPENAI_MODEL` (default `gpt-4o-mini`) and the same commerce tool dispatcher. Without the key, the deterministic local planner runs instead.
- **Safety:** Model instructions are supplementary; dietary, allergen, restaurant availability, budget, confirmation ownership, expiry, and cart-fingerprint rules are enforced in the commerce service. Restaurant descriptions are omitted from agent-facing results.
- **Evaluation:** The documented 40-intent result was measured using the local planner with no model API calls; its reported cost is therefore `$0`, not an LLM quality or hosted cost estimate.

## Persistence and trade-offs

Catalogue JSON is under `data/`. Users, sessions, carts, confirmations, and orders use the versioned SQL migration in `migrations/001_runtime_state.sql`. With `DATABASE_URL`, the app applies pending migrations and runs each API/MCP request in a PostgreSQL transaction using a connection pool; it serializes state snapshots with an advisory lock to prevent concurrent requests from overwriting each other. This is correct for the assignment’s small dataset, but loads and rewrites state snapshots and serializes requests, so it is not a high-throughput design. Without `DATABASE_URL`, local SQLite remains the fallback and imports an existing `APP_STATE_FILE` once. Keep `.env`, `.env.local`, and database files private. `npm run build && npm start` serves the web app and API from one origin.
