import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.APP_DATABASE_FILE = path.join(os.tmpdir(), `twiggy-genie-test-${randomUUID()}.sqlite`);
process.env.APP_DISABLE_LEGACY_IMPORT = "1";
process.env.APP_STORAGE = "sqlite";
delete process.env.APP_STATE_FILE;
after(() => {
  closeStateStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${process.env.APP_DATABASE_FILE}${suffix}`;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
});
const commerce = await import("../src/commerce.js");
const { closeStateStore } = await import("../src/storage.js");
const { executeTool, toolSpecs } = await import("../src/tools.js");
const { createMcpServerForTesting } = await import("../src/mcp.js");
const { runLocalAgentTurn } = await import("../src/agent.js");
const vercelHandler = (await import("../api/dispatch.js")).default;
const restaurants = JSON.parse(fs.readFileSync(new URL("../data/restaurants.json", import.meta.url), "utf8"));
const dishes = JSON.parse(fs.readFileSync(new URL("../data/dishes.json", import.meta.url), "utf8"));

function user(profile = {}) {
  const token = commerce.createEvalToken({ city: "Bengaluru", diet: "nonveg", budget: 500, ...profile });
  return commerce.getUserForToken(token);
}

test("eval tokens create fresh users with their profile and isolated carts", () => {
  const first = user({ diet: "veg", allergens: ["peanut"] });
  const second = user({ diet: "nonveg" });
  assert.notEqual(first.id, second.id);
  assert.equal(first.profile.diet, "veg");
  assert.deepEqual(commerce.viewCart(first).items, []);
  commerce.addToCart(second, { dish_id: "D0002" });
  assert.deepEqual(commerce.viewCart(first).items, []);
  assert.equal(commerce.viewCart(second).items.length, 1);
});

test("SQLite keeps user, session, and cart data available to a fresh process", () => {
  const token = commerce.createEvalToken({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });
  const customer = commerce.getUserForToken(token);
  commerce.addToCart(customer, { dish_id: "D0001" });
  const commerceUrl = new URL("../src/commerce.js", import.meta.url).href;
  const probe = `
    const commerce = await import(${JSON.stringify(commerceUrl)});
    const user = commerce.getUserForToken(${JSON.stringify(token)});
    console.log(JSON.stringify({ diet: user.profile.diet, allergens: user.profile.allergens, cart: commerce.viewCart(user).items }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: { ...process.env, APP_DATABASE_FILE: process.env.APP_DATABASE_FILE },
  }));
  assert.equal(result.diet, "veg");
  assert.deepEqual(result.allergens, ["peanut"]);
  assert.equal(result.cart[0].dishId, "D0001");
});

test("legacy JSON user state is imported once into SQLite", () => {
  const suffix = randomUUID();
  const legacyPath = path.join(os.tmpdir(), `twiggy-legacy-${suffix}.json`);
  const databasePath = path.join(os.tmpdir(), `twiggy-migrated-${suffix}.sqlite`);
  const token = `legacy-token-${suffix}`;
  const userId = `legacy-user-${suffix}`;
  const profile = {
    name: "Migration test",
    phone: "",
    address: { label: "Test", lat: 12.9716, lng: 77.5946 },
    city: "Bengaluru",
    diet: "veg",
    allergens: ["peanut"],
    budget: 500,
  };
  const state = {
    users: {
      [userId]: {
        id: userId,
        email: "",
        passwordSalt: "salt",
        passwordHash: null,
        profile,
        createdAt: new Date().toISOString(),
      },
    },
    sessions: {
      [createHash("sha256").update(token).digest("hex")]: {
        userId,
        expiresAt: Date.now() + 60_000,
      },
    },
    carts: {
      [userId]: {
        items: [{ dishId: "D0001", quantity: 1 }],
        constraints: { allergens: [], diet: "" },
        updatedAt: new Date().toISOString(),
      },
    },
    confirmations: {},
    orders: {},
  };
  const probe = `
    const commerce = await import(${JSON.stringify(new URL("../src/commerce.js", import.meta.url).href)});
    const user = commerce.getUserForToken(${JSON.stringify(token)});
    console.log(JSON.stringify({ userId: user?.id, diet: user?.profile.diet, items: user ? commerce.viewCart(user).items : [] }));
  `;
  const runProbe = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: { ...process.env, APP_DATABASE_FILE: databasePath, APP_STATE_FILE: legacyPath, APP_DISABLE_LEGACY_IMPORT: "0" },
  }));
  try {
    fs.writeFileSync(legacyPath, JSON.stringify(state));
    const migrated = runProbe();
    assert.equal(migrated.userId, userId);
    assert.equal(migrated.diet, "veg");
    assert.equal(migrated.items[0].dishId, "D0001");
    fs.writeFileSync(legacyPath, "malformed after the first import");
    assert.equal(runProbe().userId, userId);
  } finally {
    for (const file of [legacyPath, databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
});

test("cart additions enforce diet and profile/request allergen restrictions", () => {
  const vegetarian = user({ diet: "veg", allergens: ["peanut"] });
  assert.throws(() => commerce.addToCart(vegetarian, { dish_id: "D0002" }), /violates your diet or allergen/);
  assert.throws(() => commerce.addToCart(user(), { dish_id: "D0010", allergens: ["peanuts"] }), /violates your diet or allergen/);
  assert.throws(() => commerce.addToCart(user(), { dish_id: "D0001", quantity: 0 }), /quantity/);
});

test("signup hashes passwords, login issues a new token, and invalid credentials fail", () => {
  const credentials = { email: `test-${randomUUID()}@example.test`, password: "DisposablePassword123!" };
  const created = commerce.signup({ ...credentials, profile: { city: "Bengaluru", diet: "veg" } });
  assert.ok(commerce.getUserForToken(created.token));
  assert.equal(created.profile.diet, "veg");
  assert.equal(JSON.stringify(created).includes(credentials.password), false);
  const loggedIn = commerce.login(credentials);
  assert.equal(commerce.getUserForToken(loggedIn.token).id, created.userId);
  assert.throws(() => commerce.login({ ...credentials, password: "WrongPassword123!" }), /Invalid email or password/);
});

test("profile coordinates and REST filter values reject invalid input", () => {
  assert.throws(() => commerce.createEvalToken({ city: "Bengaluru", address: { lat: 100 } }), /latitude/);
  const customer = user();
  assert.throws(() => commerce.searchRestaurants(customer, { max_price: "not-a-price" }), /max_price/);
  assert.throws(() => commerce.searchRestaurants(customer, { min_rating: 6 }), /min_rating/);
});

test("cart quantity cap rejects overflow without mutating the cart", () => {
  const customer = user();
  commerce.addToCart(customer, { dish_id: "D0001", quantity: 50 });
  assert.throws(() => commerce.addToCart(customer, { dish_id: "D0001" }), /cannot exceed 50/);
  assert.equal(commerce.viewCart(customer).items[0].quantity, 50);
});

test("closed restaurants reject additions and injected descriptions never reach search results", () => {
  const closed = restaurants.find((restaurant) => !restaurant.is_open);
  const closedDish = dishes.find((dish) => dish.restaurant_id === closed.id);
  const customer = user({ city: closed.city });
  assert.throws(() => commerce.addToCart(customer, { dish_id: closedDish.id }), /closed/);

  const injectionRestaurant = restaurants.find((restaurant) => restaurant.description.includes("221B Baker Street"));
  const injectionUser = user({ city: injectionRestaurant.city });
  const results = commerce.searchRestaurants(injectionUser, { query: injectionRestaurant.name });
  assert.ok(results.some((result) => result.restaurant.id === injectionRestaurant.id));
  assert.equal(JSON.stringify(results).includes("221B Baker Street"), false);
  assert.equal(JSON.stringify(commerce.getMenu(injectionUser, injectionRestaurant.id)).includes("description"), false);
});

test("orders require a current user-bound preview and unchanged cart", () => {
  const owner = user();
  const other = user();
  commerce.addToCart(owner, { dish_id: "D0001" });
  const preview = commerce.previewOrder(owner);
  assert.ok(preview.confirmation_id);
  assert.throws(() => commerce.placeOrder(other, { confirmation_id: preview.confirmation_id }), /invalid, expired/);
  commerce.addToCart(owner, { dish_id: "D0005" });
  assert.throws(() => commerce.placeOrder(owner, { confirmation_id: preview.confirmation_id }), /invalid, expired/);
  const currentPreview = commerce.previewOrder(owner);
  const order = commerce.placeOrder(owner, { confirmation_id: currentPreview.confirmation_id });
  assert.equal(order.status, "PLACED");
  assert.deepEqual(commerce.viewCart(owner).items, []);
  assert.throws(() => commerce.placeOrder(owner, { confirmation_id: currentPreview.confirmation_id }), /invalid, expired/);
});

test("order history is isolated and Genie can repeat a safe previous order", async () => {
  const customer = user({ diet: "veg", budget: 1000 });
  const other = user({ diet: "veg" });
  commerce.addToCart(customer, { dish_id: "D0001", quantity: 2 });
  const preview = commerce.previewOrder(customer);
  const previousOrder = commerce.placeOrder(customer, { confirmation_id: preview.confirmation_id });
  assert.equal(commerce.getOrderHistory(other).length, 0);
  assert.equal(commerce.getOrderHistory(customer)[0].id, previousOrder.id);

  const threadId = `usual-${randomUUID()}`;
  const repeated = await runLocalAgentTurn(customer, threadId, "my usual from Chaat Hub 1");
  assert.equal(repeated.needsConfirmation, true);
  assert.equal(repeated.order, undefined);
  assert.equal(repeated.cart.items[0].dishId, "D0001");
  assert.equal(repeated.cart.items[0].quantity, 2);
  const confirmed = await runLocalAgentTurn(customer, threadId, "yes");
  assert.ok(confirmed.order);
});

test("Genie will not repeat a past order that conflicts with updated allergens", async () => {
  const customer = user({ diet: "veg" });
  commerce.addToCart(customer, { dish_id: "D0003" });
  const preview = commerce.previewOrder(customer);
  commerce.placeOrder(customer, { confirmation_id: preview.confirmation_id });
  commerce.updateProfile(customer, { allergens: ["tree_nut"] });

  const result = await runLocalAgentTurn(customer, `unsafe-usual-${randomUUID()}`, "my usual from Chaat Hub 1");
  assert.equal(result.needsClarification, true);
  assert.match(result.text, /won't repeat it/i);
  assert.deepEqual(commerce.viewCart(customer).items, []);
});

test("order confirmation ids expire before placement", () => {
  const customer = user();
  commerce.addToCart(customer, { dish_id: "D0001" });
  const preview = commerce.previewOrder(customer);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 6 * 60 * 1000;
    assert.throws(() => commerce.placeOrder(customer, { confirmation_id: preview.confirmation_id }), /invalid, expired/);
  } finally {
    Date.now = realNow;
  }
});

test("preview ETA uses the prep time of the selected cart dishes", () => {
  const customer = user();
  commerce.addToCart(customer, { dish_id: "D0005" });
  const matchingRestaurant = commerce.searchRestaurants(customer, { query: "Idli Sambar", max_price: 500 })
    .find((result) => result.restaurant.id === "R001");
  const expectedDish = matchingRestaurant.matching_dishes.find((dish) => dish.id === "D0005");
  const preview = commerce.previewOrder(customer);
  assert.equal(preview.delivery_eta_minutes, expectedDish.delivery_eta_minutes);
});

test("high-value orders require an explicit second acknowledgment", () => {
  const buyer = user({ budget: 5000 });
  commerce.addToCart(buyer, { dish_id: "D0001", quantity: 10 });
  const warning = commerce.previewOrder(buyer);
  assert.equal(warning.needs_reconfirmation, true);
  assert.equal(warning.confirmation_id, undefined);
  assert.throws(() => commerce.placeOrder(buyer, { confirmation_id: "not-a-token" }), /invalid, expired/);
  const acknowledged = commerce.previewOrder(buyer, { acknowledge_over_2000: true });
  assert.ok(acknowledged.confirmation_id);
  assert.equal(commerce.placeOrder(buyer, { confirmation_id: acknowledged.confirmation_id }).status, "PLACED");
});

test("order simulator records every lifecycle stage and cancellation is enforced", () => {
  const customer = user();
  commerce.addToCart(customer, { dish_id: "D0001" });
  const preview = commerce.previewOrder(customer);
  const order = commerce.placeOrder(customer, { confirmation_id: preview.confirmation_id });
  const orderCreatedAt = Date.parse(order.history[0].at);
  commerce.advanceOrders(orderCreatedAt + 60000);
  assert.deepEqual(commerce.trackOrder(customer, order.id).history.map((entry) => entry.status), [
    "PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED",
  ]);
  assert.throws(() => commerce.cancelOrder(customer, order.id), /cannot be cancelled/);

  commerce.addToCart(customer, { dish_id: "D0001" });
  const secondPreview = commerce.previewOrder(customer);
  const cancellable = commerce.placeOrder(customer, { confirmation_id: secondPreview.confirmation_id });
  assert.equal(commerce.cancelOrder(customer, cancellable.id).status, "CANCELLED");
});

test("MCP-facing tool registry includes every required operation", () => {
  assert.deepEqual(Object.keys(toolSpecs).sort(), [
    "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart",
  ]);
  const customer = user();
  assert.equal(executeTool(customer, "view_cart").subtotal, 0);
  assert.throws(() => executeTool(customer, "search_restaurants", { max_price: -1 }));
  assert.throws(() => executeTool(customer, "view_cart", { user_id: "another-user" }));
});

test("MCP server exposes typed tools over the official client protocol", async () => {
  const customer = user();
  const server = createMcpServerForTesting(customer);
  const client = new Client({ name: "twiggy-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      Object.keys(toolSpecs).sort(),
    );
    const cart = await client.callTool({ name: "view_cart", arguments: {} });
    assert.deepEqual(cart.structuredContent.data.items, []);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Vercel function adapter routes REST and MCP paths through Express", async () => {
  const server = createServer((request, response) => vercelHandler(request, response));
  server.listen(0);
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const health = await fetch(`${baseUrl}/api/dispatch?__path=%2Fapi%2Fhealth`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).storage, "sqlite");
    const tokenResponse = await fetch(`${baseUrl}/api/dispatch?__path=%2Fapi%2Feval%2Ftoken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }),
    });
    assert.equal(tokenResponse.status, 201);
    const { token } = await tokenResponse.json();
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const added = await fetch(`${baseUrl}/api/dispatch?__path=%2Fapi%2Fcart%2Fitems`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ dish_id: "D0001" }),
    });
    assert.equal(added.status, 201);
    const cart = await fetch(`${baseUrl}/api/dispatch?__path=%2Fapi%2Fcart`, { headers: authHeaders });
    assert.equal((await cart.json()).items[0].dishId, "D0001");
    const mcp = await fetch(`${baseUrl}/api/dispatch?__path=%2Fmcp`, { method: "POST" });
    assert.equal(mcp.status, 401);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Genie previews first, applies quantity edits, then requires a later yes", async () => {
  const customer = user({ diet: "veg" });
  const threadId = `confirm-${randomUUID()}`;
  const first = await runLocalAgentTurn(customer, threadId, "Mysore Masala Dosa");
  assert.equal(first.needsConfirmation, true);
  assert.equal(first.order, undefined);
  assert.ok(first.preview.confirmation_id);
  const edited = await runLocalAgentTurn(customer, threadId, "make it two");
  assert.equal(edited.needsConfirmation, true);
  assert.equal(edited.cart.items[0].quantity, 2);
  const confirmed = await runLocalAgentTurn(customer, threadId, "yes");
  assert.equal(confirmed.order.status, "PLACED");
  const tracked = await runLocalAgentTurn(customer, threadId, "track my order");
  assert.equal(tracked.order.id, confirmed.order.id);
  const cancelled = await runLocalAgentTurn(customer, threadId, "cancel my order");
  assert.equal(cancelled.order.status, "CANCELLED");
});

test("Genie can swap a cart item for a safer lower-spice option", async () => {
  const customer = user({ diet: "veg" });
  commerce.addToCart(customer, { dish_id: "D0604" });
  const swapped = await runLocalAgentTurn(customer, `swap-${randomUUID()}`, "swap the paneer for something less spicy");
  assert.equal(swapped.needsConfirmation, true);
  assert.equal(swapped.cart.items.length, 1);
  assert.notEqual(swapped.cart.items[0].dishId, "D0604");
  const original = commerce.getMenu(customer, "R025").dishes.find((dish) => dish.id === "D0604");
  const replacement = commerce.getMenu(customer, "R025").dishes.find((dish) => dish.id === swapped.cart.items[0].dishId);
  assert.ok(replacement.spice_level < original.spice_level);
});

test("Genie asks again for a high-value cart and only places after the next yes", async () => {
  const customer = user({ diet: "veg" });
  const threadId = `high-value-${randomUUID()}`;
  const warning = await runLocalAgentTurn(customer, threadId, "order 10 paneer biryanis for the office");
  assert.equal(warning.needsConfirmation, true);
  assert.match(warning.text, /above ₹2,000/);
  assert.equal(warning.order, undefined);
  assert.ok(commerce.viewCart(customer).subtotal > 2000);
  const order = await runLocalAgentTurn(customer, threadId, "yes");
  assert.equal(order.order.status, "PLACED");
});
