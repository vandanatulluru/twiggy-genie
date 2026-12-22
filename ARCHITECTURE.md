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
                                           └─ persistent user state
```

`src/commerce.js` owns authentication, catalogue queries, delivery ETA, profile policy, carts, confirmations, orders, and lifecycle progression. `src/tools.js` defines the common typed MCP tool contract and the dispatcher used by MCP and Genie. `src/mcp.js` creates a stateless Streamable HTTP server per authenticated request. `src/agent.js` provides an OpenAI-compatible tool-calling mode and a local deterministic planner fallback. `src/server.js` hosts REST, SSE, MCP, and the production static client.

## Why confirmation IDs are server-side

`preview_order` generates a cryptographically random opaque ID and persists the owning user, five-minute expiry, cart fingerprint, budget cap, and high-value acknowledgement. `place_order` accepts only that exact unused ID and verifies it again against the current cart and restrictions. The UI and model cannot manufacture or extend a valid confirmation. Cart changes delete outstanding confirmations; a successful place consumes the confirmation.

## Decide, clarify, or act

The local planner asks one question for underspecified requests or when it finds no safe candidate. Otherwise it searches with profile/request constraints, filters to open restaurants, selects an eligible dish, adds it, and previews it. It never places an order on the initial request. A later explicit affirmative turn is required. The LLM mode has the same eight tool schemas and is constrained by a system policy, but the commerce dispatcher—not the prompt—is authoritative for every safety and order invariant.

## Data and ETA

`data/restaurants.json`, `data/dishes.json`, and `data/intents.json` are the supplied dataset. Stable IDs are preserved. ETA is the selected dish's prep time plus Haversine distance-based travel at 20 km/h, rounded up to whole minutes. Default delivery coordinates are the center of the profile city; sign-up/profile updates can set a label and coordinates.

Restaurant descriptions are never included in search/menu results sent to the agent. Search results include restaurant identity, city, cuisine, rating, open state, matching dish facts, and ETA only. The order lifecycle simulator advances each 15 seconds and persists status history.

## State and scaling

The demo uses a JSON state file, synchronous atomic replacement, and one Node process. It is intentionally simple to run without a database service. It is not safe for concurrent multi-process writes; a deployed multi-instance service should replace this adapter with transactions/unique constraints in PostgreSQL or another shared database and a durable order worker.
