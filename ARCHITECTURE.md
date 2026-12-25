# Architecture

## Components and trust boundaries

```text
Browser (Genie)
  ├─ POST /api/chat ── SSE text + tool trace ──> Express agent
  ├─ REST account/cart/order requests ─────────> Express Commerce API
  └─ remote MCP client ── Bearer token ────────> POST /mcp
                                                     │
                           MCP tools / Genie agent ──┤
                                                     v
                                         shared commerce service
                                           ├─ profile policy checks
                                           ├─ catalog JSON (read-only)
                                           └─ PostgreSQL (Neon) or local SQLite state
```

`src/commerce.js` owns authentication, catalogue queries, delivery ETA, profile policy, carts, confirmations, orders, and lifecycle progression. `src/tools.js` defines the common typed MCP tool contract and the dispatcher used by MCP and Genie. `src/mcp.js` creates a stateless Streamable HTTP server per authenticated request. `src/agent.js` provides an OpenAI-compatible tool-calling mode and a local deterministic planner fallback. `src/server.js` hosts REST, SSE, MCP, and the production static client. On Vercel, Vite serves the static frontend and `api/dispatch.js` routes REST/MCP paths through the exported Express app; `vercel.json` includes read-only catalogue files in the function bundle.

## Why confirmation IDs are server-side

`preview_order` generates a cryptographically random opaque ID and persists the owning user, five-minute expiry, cart fingerprint, budget cap, and high-value acknowledgement. `place_order` accepts only that exact unused ID and verifies it again against the current cart and restrictions. The UI and model cannot manufacture or extend a valid confirmation. Cart changes delete outstanding confirmations; a successful place consumes the confirmation.

## Data model

The read-only catalogue is normalized across `restaurants.json` (`R001`–`R120`) and `dishes.json` (`D0001`–`D3000`); each dish references its restaurant ID. Runtime state is stored in normalized SQLite tables in `data/app-state.sqlite`:

| Entity | Key and relationships | Important fields |
|---|---|---|
| User | `users.id` UUID; unique non-empty email | scrypt password hash/salt, profile JSON (city/address, diet, allergens, budget) |
| Session | `sessions.token_digest` → `users.id` | expiry; raw bearer token is not persisted |
| Cart | `carts.user_id` → `users.id` | dish IDs, quantities, cumulative restrictive constraints |
| Confirmation | `confirmations.id` → `users.id` | expiry, cart fingerprint, budget cap, acknowledgement, used time |
| Order | `orders.id` → `users.id` and restaurant ID | item snapshot, total, status, ETA, timestamped status history |

This structure keeps the immutable catalogue separate from user-owned mutable state. A cart is limited to one restaurant; order items are copied at placement so later catalogue edits cannot rewrite order history.

## Decide, clarify, or act

The local planner asks one question for underspecified requests or when it finds no safe candidate. Otherwise it searches with profile/request constraints, filters to open restaurants, selects an eligible dish, adds it, and previews it. It can also rebuild a previous order from the named restaurant, after rechecking current availability, diet, and allergens. It never places an order on the initial request. A later explicit affirmative turn is required. The LLM mode has the same eight tool schemas and is constrained by a system policy, but the commerce dispatcher—not the prompt—is authoritative for every safety and order invariant.

## Data and ETA

`data/restaurants.json`, `data/dishes.json`, and `data/intents.json` are the supplied dataset. Stable IDs are preserved. ETA is the selected dish's prep time plus Haversine distance-based travel at 20 km/h, rounded up to whole minutes. Default delivery coordinates are the center of the profile city; sign-up/profile updates can set a label and coordinates.

Restaurant descriptions are never included in search/menu results sent to the agent. Search results include restaurant identity, city, cuisine, rating, open state, matching dish facts, and ETA only. The order lifecycle simulator advances each 15 seconds and persists status history.

## State and scaling

When `DATABASE_URL` is set, versioned SQL migrations create normalized Postgres tables. The app uses a pooled `pg` connection, Vercel's pool lifecycle helper, a transaction per API/MCP request, and a Postgres advisory lock while reading/modifying/flushing the in-memory state snapshot. This makes the same durable records visible across cold starts and instances and prevents snapshot write races, but serializes requests and rewrites complete user-state tables; replace this snapshot adapter with per-entity SQL operations before scaling throughput. Without `DATABASE_URL`, SQLite remains the local fallback with foreign keys, a unique-email index, WAL, and transactional writes; legacy JSON can be imported into SQLite.

The Vercel deployment serves the frontend and routes API/MCP paths through a Node function. It requires `DATABASE_URL` in Vercel's Production environment to use Neon Postgres; the `/tmp` SQLite fallback is ephemeral and is only suitable for smoke checks. The lifecycle simulator advances order state on requests; a durable background worker would be needed for scheduled transitions independent of traffic.
