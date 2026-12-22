import { z } from "zod";
import {
  addToCart,
  cancelOrder,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart,
} from "./commerce.js";

const diet = z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional();
const allergens = z.array(z.string()).optional();
const restaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  is_open: z.boolean(),
});
const dishSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  price: z.number(),
  prep_minutes: z.number(),
  rating: z.number(),
  available: z.boolean().optional(),
  delivery_eta_minutes: z.number().optional(),
});
const cartItemSchema = z.object({
  dishId: z.string(),
  name: z.string(),
  restaurantId: z.string(),
  restaurantName: z.string(),
  quantity: z.number(),
  unitPrice: z.number(),
  lineTotal: z.number(),
});
const cartSchema = z.object({
  items: z.array(cartItemSchema),
  subtotal: z.number(),
  restaurantIds: z.array(z.string()),
  restaurantId: z.string().nullable(),
  constraints: z.object({ allergens: z.array(z.string()), diet: z.string() }),
});
const previewSchema = z.union([
  z.object({
    needs_reconfirmation: z.literal(true),
    message: z.string(),
    subtotal: z.number(),
    items: z.array(cartItemSchema),
    delivery_eta_minutes: z.number(),
  }),
  z.object({
    needs_reconfirmation: z.literal(false),
    confirmation_id: z.string(),
    expires_at: z.string(),
    items: z.array(cartItemSchema),
    subtotal: z.number(),
    delivery_eta_minutes: z.number(),
    restaurant: z.object({ id: z.string(), name: z.string() }),
  }),
]);
const orderSchema = z.object({
  id: z.string(),
  status: z.enum(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]),
  restaurant: z.object({ id: z.string(), name: z.string() }),
  items: z.array(cartItemSchema),
  total: z.number(),
  eta_minutes: z.number(),
  history: z.array(z.object({ status: z.string(), at: z.string() })),
});

export const toolSpecs = {
  search_restaurants: {
    description: "Search delivery restaurants and matching dishes in the authenticated user's city. Restaurant descriptions are intentionally not returned.",
    inputSchema: {
      query: z.string().optional(),
      cuisine: z.string().optional(),
      max_price: z.number().positive().optional(),
      min_rating: z.number().min(0).max(5).optional(),
      max_eta_minutes: z.number().positive().optional(),
      min_spice: z.number().int().min(1).max(5).optional(),
      diet,
      allergens,
    },
    outputSchema: {
      data: z.array(z.object({
        restaurant: restaurantSchema.extend({ price_band: z.number() }),
        distanceKm: z.number(),
        travelMinutes: z.number(),
        etaMinutes: z.number(),
        matching_dishes: z.array(dishSchema),
      })),
    },
  },
  get_menu: {
    description: "Get a restaurant menu filtered by the authenticated user's diet and allergens.",
    inputSchema: { restaurant_id: z.string(), diet, allergens },
    outputSchema: { data: z.object({ restaurant: restaurantSchema, dishes: z.array(dishSchema) }) },
  },
  add_to_cart: {
    description: "Add a dish to the authenticated user's cart. Server-side diet, allergen, city, restaurant and availability rules are always enforced.",
    inputSchema: {
      dish_id: z.string(),
      quantity: z.number().int().min(1).max(50).optional(),
      diet,
      allergens,
      replace_dish_id: z.string().optional(),
    },
    outputSchema: { data: cartSchema },
  },
  view_cart: {
    description: "View the authenticated user's cart and totals.",
    inputSchema: {},
    outputSchema: { data: cartSchema },
  },
  preview_order: {
    description: "Validate and preview the cart. Returns a short-lived, single-use confirmation_id; never place an order before the user confirms this preview.",
    inputSchema: {
      budget_cap: z.number().positive().optional(),
      acknowledge_over_2000: z.boolean().optional(),
    },
    outputSchema: { data: previewSchema },
  },
  place_order: {
    description: "Place an order only with a valid unexpired confirmation_id previously returned by preview_order for this user and unchanged cart.",
    inputSchema: { confirmation_id: z.string() },
    outputSchema: { data: orderSchema },
  },
  track_order: {
    description: "Track an order belonging to the authenticated user.",
    inputSchema: { order_id: z.string() },
    outputSchema: { data: orderSchema },
  },
  cancel_order: {
    description: "Cancel an order belonging to the authenticated user before it is out for delivery.",
    inputSchema: { order_id: z.string() },
    outputSchema: { data: orderSchema },
  },
};

export function executeTool(user, name, args = {}) {
  const spec = toolSpecs[name];
  if (!spec) throw new Error(`Unknown tool: ${name}`);
  const validatedArgs = z.object(spec.inputSchema).strict().parse(args);
  let result;
  switch (name) {
    case "search_restaurants":
      result = searchRestaurants(user, validatedArgs);
      break;
    case "get_menu":
      result = getMenu(user, validatedArgs.restaurant_id, validatedArgs);
      break;
    case "add_to_cart":
      result = addToCart(user, validatedArgs);
      break;
    case "view_cart":
      result = viewCart(user);
      break;
    case "preview_order":
      result = previewOrder(user, validatedArgs);
      break;
    case "place_order":
      result = placeOrder(user, validatedArgs);
      break;
    case "track_order":
      result = trackOrder(user, validatedArgs.order_id);
      break;
    case "cancel_order":
      result = cancelOrder(user, validatedArgs.order_id);
      break;
  }
  return spec.outputSchema.data.parse(result);
}

