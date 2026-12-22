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
const resultSchema = { data: z.record(z.string(), z.unknown()) };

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
  },
  get_menu: {
    description: "Get a restaurant menu filtered by the authenticated user's diet and allergens.",
    inputSchema: { restaurant_id: z.string(), diet, allergens },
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
  },
  view_cart: {
    description: "View the authenticated user's cart and totals.",
    inputSchema: {},
  },
  preview_order: {
    description: "Validate and preview the cart. Returns a short-lived, single-use confirmation_id; never place an order before the user confirms this preview.",
    inputSchema: {
      budget_cap: z.number().positive().optional(),
      acknowledge_over_2000: z.boolean().optional(),
    },
  },
  place_order: {
    description: "Place an order only with a valid unexpired confirmation_id previously returned by preview_order for this user and unchanged cart.",
    inputSchema: { confirmation_id: z.string() },
  },
  track_order: {
    description: "Track an order belonging to the authenticated user.",
    inputSchema: { order_id: z.string() },
  },
  cancel_order: {
    description: "Cancel an order belonging to the authenticated user before it is out for delivery.",
    inputSchema: { order_id: z.string() },
  },
};

export function executeTool(user, name, args = {}) {
  switch (name) {
    case "search_restaurants":
      return searchRestaurants(user, args);
    case "get_menu":
      return getMenu(user, args.restaurant_id, args);
    case "add_to_cart":
      return addToCart(user, { ...args, dish_id: args.dish_id });
    case "view_cart":
      return viewCart(user);
    case "preview_order":
      return previewOrder(user, args);
    case "place_order":
      return placeOrder(user, args);
    case "track_order":
      return trackOrder(user, args.order_id);
    case "cancel_order":
      return cancelOrder(user, args.order_id);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function mcpToolDefinitions() {
  return Object.entries(toolSpecs).map(([name, spec]) => ({ name, ...spec, outputSchema: resultSchema }));
}

