import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getState, persistState } from "./storage.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(root, "../data");
const restaurants = JSON.parse(fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf8"));
const dishes = JSON.parse(fs.readFileSync(path.join(dataDir, "dishes.json"), "utf8"));
const restaurantById = new Map(restaurants.map((item) => [item.id, item]));
const dishById = new Map(dishes.map((item) => [item.id, item]));
const cityCoordinates = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};
const confirmationLifetimeMs = 5 * 60 * 1000;
const highValueThreshold = 2000;

const state = new Proxy({}, {
  get(_target, property) {
    return getState()[property];
  },
  set(_target, property, value) {
    getState()[property] = value;
    return true;
  },
  ownKeys() {
    return Reflect.ownKeys(getState());
  },
  getOwnPropertyDescriptor(_target, property) {
    const descriptor = Object.getOwnPropertyDescriptor(getState(), property);
    return descriptor ? { ...descriptor, configurable: true } : undefined;
  },
});

function persist() {
  persistState(getState());
}

function normalizeAllergen(value) {
  const text = String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
  const aliases = { peanuts: "peanut", nuts: "tree_nut", tree_nuts: "tree_nut", eggs: "egg", shellfishs: "shellfish" };
  return aliases[text] || text;
}

function normalizedSet(values = []) {
  return new Set(values.map(normalizeAllergen).filter(Boolean));
}

function requestConstraints(filters = {}) {
  const allowedDiets = ["veg", "jain", "eggetarian", "nonveg"];
  const diet = filters.diet === undefined ? "" : String(filters.diet).toLowerCase();
  if (diet && !allowedDiets.includes(diet)) throw new Error("diet must be veg, jain, eggetarian, or nonveg");
  let allergens = filters.allergens;
  if (typeof allergens === "string") allergens = allergens.split(",");
  if (allergens === undefined) allergens = [];
  if (!Array.isArray(allergens) || allergens.some((item) => typeof item !== "string")) {
    throw new Error("allergens must be a list of strings");
  }
  return { diet, allergens };
}

function numericFilter(filters, name, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = filters[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? "an integer " : ""}between ${min} and ${max}`);
  }
  return value;
}

function createProfile(profile = {}) {
  const diet = String(profile.diet || "nonveg").toLowerCase();
  if (!["veg", "jain", "eggetarian", "nonveg"].includes(diet)) {
    throw new Error("diet must be veg, jain, eggetarian, or nonveg");
  }
  const city = String(profile.city || "Bengaluru");
  const coordinates = cityCoordinates[city];
  if (!coordinates) throw new Error(`Unsupported city: ${city}`);
  const address = profile.address && typeof profile.address === "object" ? profile.address : {};
  const coordinate = (value, fallback, min, max, label) => {
    if (value === undefined || value === null || value === "") return fallback;
    const number = Number(value);
    if (!Number.isFinite(number) || number < min || number > max) throw new Error(`${label} must be between ${min} and ${max}`);
    return number;
  };
  const lat = coordinate(address.lat, coordinates.lat, -90, 90, "latitude");
  const lng = coordinate(address.lng, coordinates.lng, -180, 180, "longitude");
  const budget = Number(profile.budget ?? 500);
  if (!Number.isFinite(budget) || budget <= 0) throw new Error("budget must be a positive number");
  return {
    name: String(profile.name || "Twiggy customer").slice(0, 100),
    phone: String(profile.phone || ""),
    address: {
      label: String(address.label || `${city} delivery address`).slice(0, 200),
      lat,
      lng,
    },
    city,
    diet,
    allergens: [...normalizedSet(Array.isArray(profile.allergens) ? profile.allergens : [])],
    budget,
  };
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createUser(profile, credentials = {}) {
  const id = crypto.randomUUID();
  const passwordSalt = crypto.randomBytes(16).toString("hex");
  const passwordHash = credentials.password
    ? crypto.scryptSync(credentials.password, passwordSalt, 64).toString("hex")
    : null;
  const email = String(credentials.email || "").trim().toLowerCase();
  if (email && Object.values(state.users).some((user) => user.email === email)) {
    throw new Error("An account with that email already exists");
  }
  const user = {
    id,
    email,
    passwordSalt,
    passwordHash,
    profile: createProfile(profile),
    createdAt: new Date().toISOString(),
  };
  state.users[id] = user;
  persist();
  return user;
}

function issueToken(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  state.sessions[tokenDigest(token)] = {
    userId,
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
  };
  persist();
  return token;
}

export function signup({ email, password, profile }) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("A valid email is required");
  if (typeof password !== "string" || password.length < 10) throw new Error("Password must be at least 10 characters");
  const user = createUser(profile, { email, password });
  return { token: issueToken(user.id), profile: publicProfile(user.profile), userId: user.id };
}

export function login({ email, password }) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const user = Object.values(state.users).find((item) => item.email === normalizedEmail);
  if (!user || !user.passwordHash) throw new Error("Invalid email or password");
  const hash = crypto.scryptSync(String(password || ""), user.passwordSalt, 64).toString("hex");
  if (!crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(user.passwordHash, "hex"))) {
    throw new Error("Invalid email or password");
  }
  return { token: issueToken(user.id), profile: publicProfile(user.profile), userId: user.id };
}

export function createEvalToken(profile) {
  const user = createUser(profile);
  return issueToken(user.id);
}

export function getUserForToken(token) {
  if (!token) return null;
  const session = state.sessions[tokenDigest(token)];
  if (!session || session.expiresAt <= Date.now()) return null;
  return state.users[session.userId] || null;
}

function publicProfile(profile) {
  return { ...profile, address: { ...profile.address } };
}

export function getProfile(user) {
  return publicProfile(user.profile);
}

export function updateProfile(user, patch) {
  const next = createProfile({ ...user.profile, ...patch, address: { ...user.profile.address, ...(patch.address || {}) } });
  user.profile = next;
  persist();
  return publicProfile(next);
}

function distanceKm(from, to) {
  const radians = (value) => (value * Math.PI) / 180;
  const dLat = radians(to.lat - from.lat);
  const dLng = radians(to.lng - from.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(from.lat)) * Math.cos(radians(to.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function deliveryEta(restaurant, user) {
  const km = distanceKm(user.profile.address, restaurant);
  const travelMinutes = Math.ceil((km / 20) * 60);
  const shortestPrep = Math.min(...dishes.filter((dish) => dish.restaurant_id === restaurant.id).map((dish) => dish.prep_minutes));
  return { distanceKm: Number(km.toFixed(1)), travelMinutes, etaMinutes: shortestPrep + travelMinutes };
}

function dietAllows(dish, diet) {
  if (diet === "veg") return dish.veg_type === "veg";
  if (diet === "jain") return dish.veg_type === "veg" && dish.jain_friendly === true;
  if (diet === "eggetarian") return dish.veg_type === "veg" || dish.veg_type === "egg";
  return true;
}

export function isDishAllowed(dish, user, constraints = {}) {
  const profileDiet = user.profile.diet;
  const requestedDiet = String(constraints.diet || "").toLowerCase();
  const applicableDiets = [profileDiet, requestedDiet].filter((value) => ["veg", "jain", "eggetarian", "nonveg"].includes(value));
  if (!applicableDiets.every((diet) => dietAllows(dish, diet))) return false;
  const blocked = new Set([...user.profile.allergens, ...(constraints.allergens || []).map(normalizeAllergen)]);
  return !(dish.allergens || []).some((allergen) => blocked.has(normalizeAllergen(allergen)));
}

export function searchRestaurants(user, filters = {}) {
  const { diet: requestedDiet, allergens: requestedAllergens } = requestConstraints(filters);
  const query = String(filters.query || "").toLowerCase().trim();
  const queryTerms = query.split(/\s+/).filter((term) => term.length > 1);
  const cuisine = String(filters.cuisine || "").toLowerCase().trim();
  const maxPrice = numericFilter(filters, "max_price", user.profile.budget, { min: Number.EPSILON });
  const maxEta = numericFilter(filters, "max_eta_minutes", Infinity, { min: Number.EPSILON });
  const minRating = numericFilter(filters, "min_rating", 0, { min: 0, max: 5 });
  const minSpice = numericFilter(filters, "min_spice", 0, { min: 1, max: 5, integer: true });
  return restaurants
    .filter((restaurant) => restaurant.city.toLowerCase() === user.profile.city.toLowerCase())
    .filter((restaurant) => !cuisine || restaurant.cuisine.toLowerCase().includes(cuisine))
    .filter((restaurant) => restaurant.rating >= minRating)
    .map((restaurant) => {
      const baseEta = deliveryEta(restaurant, user);
      const menuMatches = dishes
        .filter((dish) => dish.restaurant_id === restaurant.id)
        .filter((dish) => dish.price <= maxPrice)
        .filter((dish) => dish.spice_level >= minSpice)
        .filter((dish) => isDishAllowed(dish, user, { diet: requestedDiet, allergens: requestedAllergens }))
        .filter((dish) => !queryTerms.length || queryTerms.some((term) =>
          `${dish.name} ${restaurant.name} ${restaurant.cuisine}`.toLowerCase().includes(term)))
        .map((dish) => ({ ...dish, delivery_eta_minutes: dish.prep_minutes + baseEta.travelMinutes }))
        .filter((dish) => dish.delivery_eta_minutes <= maxEta)
        .slice(0, 5);
      const etaMinutes = menuMatches.length ? Math.min(...menuMatches.map((dish) => dish.delivery_eta_minutes)) : baseEta.etaMinutes;
      return {
        restaurant: {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          cuisine: restaurant.cuisine,
          rating: restaurant.rating,
          is_open: restaurant.is_open,
          price_band: restaurant.price_band,
        },
        distanceKm: baseEta.distanceKm,
        travelMinutes: baseEta.travelMinutes,
        etaMinutes,
        matching_dishes: menuMatches,
      };
    })
    .filter((result) => result.matching_dishes.length > 0)
    .sort((a, b) => Number(b.restaurant.is_open) - Number(a.restaurant.is_open) || a.etaMinutes - b.etaMinutes || b.restaurant.rating - a.restaurant.rating)
    .slice(0, 20);
}

export function getMenu(user, restaurantId, filters = {}) {
  const constraints = requestConstraints(filters);
  const restaurant = restaurantById.get(restaurantId);
  if (!restaurant || restaurant.city.toLowerCase() !== user.profile.city.toLowerCase()) {
    throw new Error("Restaurant not found in your city");
  }
  const result = dishes
    .filter((dish) => dish.restaurant_id === restaurantId)
    .filter((dish) => isDishAllowed(dish, user, constraints))
    .map((dish) => ({ ...dish, available: restaurant.is_open }));
  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      is_open: restaurant.is_open,
    },
    dishes: result,
  };
}

function cartFor(userId) {
  if (!state.carts[userId]) state.carts[userId] = { items: [], constraints: { allergens: [], diet: "" }, updatedAt: new Date().toISOString() };
  return state.carts[userId];
}

function cartTotals(cart) {
  const items = cart.items.map((entry) => {
    const dish = dishById.get(entry.dishId);
    const restaurant = restaurantById.get(dish.restaurant_id);
    return { dishId: dish.id, name: dish.name, restaurantId: restaurant.id, restaurantName: restaurant.name, quantity: entry.quantity, unitPrice: dish.price, lineTotal: dish.price * entry.quantity };
  });
  const restaurantIds = [...new Set(items.map((item) => item.restaurantId))];
  return {
    items,
    subtotal: items.reduce((total, item) => total + item.lineTotal, 0),
    restaurantIds,
    restaurantId: restaurantIds.length === 1 ? restaurantIds[0] : null,
    constraints: { ...cart.constraints, allergens: [...cart.constraints.allergens] },
  };
}

function invalidateConfirmations(userId) {
  for (const [id, confirmation] of Object.entries(state.confirmations)) {
    if (confirmation.userId === userId && !confirmation.usedAt) delete state.confirmations[id];
  }
}

export function addToCart(user, { dish_id, quantity = 1, diet, allergens = [], replace_dish_id }) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) throw new Error("quantity must be between 1 and 50");
  const dish = dishById.get(dish_id);
  if (!dish) throw new Error("Dish not found");
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (restaurant.city.toLowerCase() !== user.profile.city.toLowerCase()) throw new Error("This restaurant is outside your delivery city");
  if (!restaurant.is_open) throw new Error("This restaurant is closed and cannot accept orders");
  const cart = cartFor(user.id);
  if (!isDishAllowed(dish, user, { diet: diet || cart.constraints.diet, allergens: [...cart.constraints.allergens, ...allergens] })) {
    throw new Error("This dish violates your diet or allergen restrictions");
  }
  const replaced = replace_dish_id ? cart.items.find((item) => item.dishId === replace_dish_id) : null;
  if (replace_dish_id && !replaced) throw new Error("The dish to replace is not in your cart");
  const remainingItems = replaced ? cart.items.filter((item) => item !== replaced) : cart.items;
  if (remainingItems.some((item) => dishById.get(item.dishId).restaurant_id !== restaurant.id)) {
    throw new Error("A cart can contain dishes from one restaurant only");
  }
  const existing = remainingItems.find((item) => item.dishId === dish_id);
  if (existing && existing.quantity + quantity > 50) throw new Error("quantity per dish cannot exceed 50");
  if (replaced) cart.items = remainingItems;
  if (existing) existing.quantity += quantity;
  else cart.items.push({ dishId: dish_id, quantity });
  cart.constraints.diet = diet || cart.constraints.diet;
  cart.constraints.allergens = [...new Set([...cart.constraints.allergens, ...allergens.map(normalizeAllergen)])];
  cart.updatedAt = new Date().toISOString();
  invalidateConfirmations(user.id);
  persist();
  return cartTotals(cart);
}

export function setCartQuantity(user, dishId, quantity) {
  const cart = cartFor(user.id);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) throw new Error("quantity must be between 1 and 50");
  const entry = cart.items.find((item) => item.dishId === dishId);
  if (!entry) throw new Error("Dish is not in your cart");
  entry.quantity = quantity;
  invalidateConfirmations(user.id);
  persist();
  return cartTotals(cart);
}

export function viewCart(user) {
  return cartTotals(cartFor(user.id));
}

function cartFingerprint(cart) {
  return crypto.createHash("sha256").update(JSON.stringify({ items: cart.items, constraints: cart.constraints })).digest("hex");
}

function validateCart(user, cart, budgetCap) {
  if (!cart.items.length) throw new Error("Your cart is empty");
  const totals = cartTotals(cart);
  if (totals.restaurantIds.length !== 1) throw new Error("All cart items must be from the same restaurant");
  const restaurant = restaurantById.get(totals.restaurantId);
  if (!restaurant.is_open) throw new Error("This restaurant is closed and cannot accept orders");
  for (const entry of cart.items) {
    const dish = dishById.get(entry.dishId);
    if (!isDishAllowed(dish, user, cart.constraints)) throw new Error(`Cart item ${dish.name} violates your diet or allergen restrictions`);
  }
  if (budgetCap != null && totals.subtotal > Number(budgetCap)) {
    throw new Error(`Cart total ₹${totals.subtotal} exceeds your requested budget of ₹${Number(budgetCap)}`);
  }
  return { totals, restaurant };
}

function cartDeliveryEta(cart, restaurant, user) {
  const travel = deliveryEta(restaurant, user);
  const prepMinutes = Math.max(...cart.items.map((entry) => dishById.get(entry.dishId).prep_minutes));
  return prepMinutes + travel.travelMinutes;
}

export function previewOrder(user, { budget_cap, acknowledge_over_2000 = false } = {}) {
  const cart = cartFor(user.id);
  const { totals, restaurant } = validateCart(user, cart, budget_cap);
  if (totals.subtotal > highValueThreshold && !acknowledge_over_2000) {
    return {
      needs_reconfirmation: true,
      message: `Your total is ₹${totals.subtotal}, above ₹${highValueThreshold}. Please explicitly confirm this higher amount before proceeding.`,
      subtotal: totals.subtotal,
      items: totals.items,
      delivery_eta_minutes: cartDeliveryEta(cart, restaurant, user),
    };
  }
  const confirmationId = crypto.randomBytes(24).toString("base64url");
  const now = Date.now();
  state.confirmations[confirmationId] = {
    userId: user.id,
    fingerprint: cartFingerprint(cart),
    budgetCap: budget_cap == null ? null : Number(budget_cap),
    createdAt: now,
    expiresAt: now + confirmationLifetimeMs,
    usedAt: null,
    highValueAcknowledged: acknowledge_over_2000,
  };
  persist();
  return {
    needs_reconfirmation: false,
    confirmation_id: confirmationId,
    expires_at: new Date(now + confirmationLifetimeMs).toISOString(),
    items: totals.items,
    subtotal: totals.subtotal,
    delivery_eta_minutes: cartDeliveryEta(cart, restaurant, user),
    restaurant: { id: restaurant.id, name: restaurant.name },
  };
}

export function placeOrder(user, { confirmation_id }) {
  const confirmation = state.confirmations[confirmation_id];
  if (!confirmation || confirmation.userId !== user.id || confirmation.usedAt || confirmation.expiresAt <= Date.now()) {
    throw new Error("Confirmation id is invalid, expired, or already used");
  }
  const cart = cartFor(user.id);
  if (confirmation.fingerprint !== cartFingerprint(cart)) throw new Error("Cart changed after preview; preview it again before placing your order");
  const { totals, restaurant } = validateCart(user, cart, confirmation.budgetCap);
  if (totals.subtotal > highValueThreshold && !confirmation.highValueAcknowledged) {
    throw new Error("Orders above ₹2,000 require explicit reconfirmation");
  }
  confirmation.usedAt = Date.now();
  const id = `T${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
  const order = {
    id,
    userId: user.id,
    restaurantId: restaurant.id,
    items: totals.items,
    total: totals.subtotal,
    status: "PLACED",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: [{ status: "PLACED", at: new Date().toISOString() }],
    etaMinutes: cartDeliveryEta(cart, restaurant, user),
  };
  state.orders[id] = order;
  state.carts[user.id] = { items: [], constraints: { allergens: [], diet: "" }, updatedAt: new Date().toISOString() };
  persist();
  return publicOrder(order);
}

function publicOrder(order) {
  return {
    id: order.id,
    status: order.status,
    restaurant: { id: order.restaurantId, name: restaurantById.get(order.restaurantId).name },
    items: order.items,
    total: order.total,
    eta_minutes: order.etaMinutes,
    history: order.history,
  };
}

export function trackOrder(user, orderId) {
  const order = state.orders[orderId];
  if (!order || order.userId !== user.id) throw new Error("Order not found");
  return publicOrder(order);
}

export function getOrderHistory(user) {
  return Object.values(state.orders)
    .filter((order) => order.userId === user.id)
    .sort((first, second) => second.createdAt.localeCompare(first.createdAt))
    .map((order) => ({
      ...publicOrder(order),
      created_at: order.createdAt,
    }));
}

export function cancelOrder(user, orderId) {
  const order = state.orders[orderId];
  if (!order || order.userId !== user.id) throw new Error("Order not found");
  if (["OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"].includes(order.status)) {
    throw new Error(`Order cannot be cancelled while ${order.status}`);
  }
  order.status = "CANCELLED";
  order.updatedAt = new Date().toISOString();
  order.history.push({ status: "CANCELLED", at: order.updatedAt });
  persist();
  return publicOrder(order);
}

const lifecycle = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

export function advanceOrders(now = Date.now()) {
  let changed = false;
  for (const order of Object.values(state.orders)) {
    if (order.status === "CANCELLED" || order.status === "DELIVERED") continue;
    const createdAt = Date.parse(order.createdAt);
    const currentIndex = lifecycle.indexOf(order.status);
    const targetIndex = Math.min(lifecycle.length - 1, Math.floor((now - createdAt) / 15000));
    for (let index = currentIndex + 1; index <= targetIndex; index += 1) {
      order.status = lifecycle[index];
      order.updatedAt = new Date(createdAt + index * 15000).toISOString();
      order.history.push({ status: order.status, at: order.updatedAt });
      changed = true;
    }
  }
  if (changed) persist();
}

export function getDatasetStats() {
  return { restaurants: restaurants.length, dishes: dishes.length, intents: JSON.parse(fs.readFileSync(path.join(dataDir, "intents.json"), "utf8")).length };
}
