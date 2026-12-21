export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];

export type FoodType = "veg" | "egg" | "nonveg";

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

export interface User {
  id: string;
  email: string;
  name: string;
  address: string;
  city: string;
  lat: number | null;
  lng: number | null;
  diet: Diet;
  allergens: string[];
  budget: number;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  area: string;
  cuisines: string[];
  lat: number | null;
  lng: number | null;
  rating: number | null;
  pure_veg: boolean;
  opens_at: string | null;
  closes_at: string | null;
  is_open: boolean;
  description: string;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  description: string;
  cuisine: string;
  category: string;
  food_type: FoodType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number | null;
  is_available: boolean;
}

/** Errors the API and MCP tools return with a stable code the agent can act on. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
