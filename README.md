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

Set `OPENAI_API_KEY` in `.env` to enable the OpenAI-compatible chat-completions agent (`OPENAI_BASE_URL` and `OPENAI_MODEL` are configurable). Without a key, Genie uses the built-in local intent planner, which handles the supplied intent set and calls the same guarded tool dispatcher. The web client streams assistant text and displays tool-call/result traces in either mode.

## Evaluation bearer token

This endpoint creates a **fresh** profile and returns an opaque token usable as the MCP bearer token:

```powershell
$profile = @{ diet = "veg"; allergens = @("peanut"); city = "Bengaluru"; budget = 500 } | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token -ContentType "application/json" -Body $profile
$token = $result.token
```

Supported `diet` values are `veg`, `jain`, `eggetarian`, and `nonveg`; cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune. Tokens expire after 30 days. Sign-up and login endpoints are `POST /api/auth/signup` and `POST /api/auth/login`.

## MCP client setup

Configure a remote MCP server with transport **Streamable HTTP**, URL `http://localhost:3000/mcp`, and request header `Authorization: Bearer <token>`. For MCP Inspector, run `npx @modelcontextprotocol/inspector`, select Streamable HTTP, enter that URL, and set the same bearer header in its authorization/header controls. The endpoint is stateless and authenticates each request.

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

Last run: **40/40 tasks passed (100.0%)**, **0 constraint violations**, **1.60 average tool calls**, **8 ms average local latency**, **$0.000000 estimated model cost**. This measures the local deterministic planner on this machine; it is not an LLM-quality or production-latency claim. Re-run the script for current measurements.

Run `npm test` for focused auth/isolation, allergen/diet, confirmation, high-value order, and MCP-tool registry tests.

## Persistence and deployment notes

Catalogue JSON is under `data/`. User, cart, confirmation, and order state is persisted atomically to `data/app-state.json` (override with `APP_STATE_FILE`). This file-backed store is intended for a single local instance/demo; use a transactional shared database and shared session storage before deploying multiple instances. Keep `.env` and `data/app-state.json` private. `npm run build && npm start` serves the web app and API from one origin.
