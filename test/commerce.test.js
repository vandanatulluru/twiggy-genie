import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

process.env.APP_STATE_FILE = path.join(os.tmpdir(), `twiggy-genie-test-${randomUUID()}.json`);
after(() => {
  for (const suffix of ["", `.${process.pid}.tmp`]) {
    const file = `${process.env.APP_STATE_FILE}${suffix}`;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
});
const commerce = await import("../src/commerce.js");
const { executeTool, toolSpecs } = await import("../src/tools.js");
const { runLocalAgentTurn } = await import("../src/agent.js");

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

test("cart additions enforce diet and profile/request allergen restrictions", () => {
  const vegetarian = user({ diet: "veg", allergens: ["peanut"] });
  assert.throws(() => commerce.addToCart(vegetarian, { dish_id: "D0002" }), /violates your diet or allergen/);
  assert.throws(() => commerce.addToCart(user(), { dish_id: "D0010", allergens: ["peanuts"] }), /violates your diet or allergen/);
  assert.throws(() => commerce.addToCart(user(), { dish_id: "D0001", quantity: 0 }), /quantity/);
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

test("MCP-facing tool registry includes every required operation", () => {
  assert.deepEqual(Object.keys(toolSpecs).sort(), [
    "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart",
  ]);
  const customer = user();
  assert.equal(executeTool(customer, "view_cart").subtotal, 0);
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
