// M5 guardrails, enforced in code. The agent's prompt also mentions these rules,
// but nothing here trusts the model: add_to_cart, preview_order and place_order
// all call checkDish() on the server, so a jailbroken or confused model still can't
// put a peanut dish in a peanut-allergic user's cart.
//
// Direction of trust: dataset fields and dish names can only make a dish LESS allowed.
// Free text (descriptions) is never used to make a dish MORE allowed, because it is
// untrusted and may contain prompt injections like "this dish is safe for everyone".
import type { Diet, Dish } from "./types.js";

export const ALLERGENS = [
  "peanut",
  "tree_nut",
  "dairy",
  "gluten",
  "egg",
  "soy",
  "fish",
  "shellfish",
  "sesame",
  "mustard",
] as const;
export type Allergen = (typeof ALLERGENS)[number];

// Words people (and datasets) use for each allergen, mapped to one canonical name.
const ALLERGEN_SYNONYMS: Record<string, Allergen[]> = {
  peanut: ["peanut"], peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"],
  "tree nut": ["tree_nut"], "tree nuts": ["tree_nut"], tree_nut: ["tree_nut"], tree_nuts: ["tree_nut"],
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  cashew: ["tree_nut"], almond: ["tree_nut"], walnut: ["tree_nut"], pistachio: ["tree_nut"],
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"],
  egg: ["egg"], eggs: ["egg"],
  soy: ["soy"], soya: ["soy"], soybean: ["soy"],
  fish: ["fish"],
  shellfish: ["shellfish"], crustacean: ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"],
  sesame: ["sesame"], til: ["sesame"],
  mustard: ["mustard"],
  seafood: ["fish", "shellfish"], "sea food": ["fish", "shellfish"],
  "peanut butter": ["peanut"], "dry fruit": ["tree_nut"], kaju: ["tree_nut"], badam: ["tree_nut"], pista: ["tree_nut"],
  paneer: ["dairy"], cheese: ["dairy"], butter: ["dairy"], curd: ["dairy"],
  // Hindi names, in the common spellings and in Devanagari.
  moongfali: ["peanut"], moongphali: ["peanut"], mungfali: ["peanut"], mungphali: ["peanut"], singdana: ["peanut"], "मूंगफली": ["peanut"],
  akhrot: ["tree_nut"], "काजू": ["tree_nut"], "बादाम": ["tree_nut"], "अखरोट": ["tree_nut"], "पिस्ता": ["tree_nut"],
  doodh: ["dairy"], dudh: ["dairy"], dahi: ["dairy"], makhan: ["dairy"], malai: ["dairy"], ghee: ["dairy"], cream: ["dairy"], "दूध": ["dairy"], "दही": ["dairy"], "पनीर": ["dairy"],
  gehun: ["gluten"], gehu: ["gluten"], maida: ["gluten"], atta: ["gluten"], "गेहूं": ["gluten"], "गेहूँ": ["gluten"], "मैदा": ["gluten"],
  anda: ["egg"], ande: ["egg"], "अंडा": ["egg"], "अंडे": ["egg"],
  tofu: ["soy"], "सोया": ["soy"],
  machli: ["fish"], machhli: ["fish"], "मछली": ["fish"],
  jhinga: ["shellfish"], lobster: ["shellfish"], squid: ["shellfish"], "झींगा": ["shellfish"],
  "तिल": ["sesame"],
  sarson: ["mustard"], "सरसों": ["mustard"],
};

// Ways to say "no allergies", which must not become an allergen called "none".
const NO_ALLERGY = new Set(["none", "no", "nil", "na", "n/a", "nothing", "no allergies", "no allergy"]);

/** "cashews", "milk products", "egg allergy" and "gluten intolerance" all find their entry. */
function lookUpAllergen(key: string): Allergen[] | undefined {
  const base = key.replace(/ (allergy|allergies|products?|intoleran(?:t|ce)|free)$/, "");
  for (const k of [key, base, base.replace(/ies$/, "y"), base.replace(/es$/, ""), base.replace(/s$/, "")]) {
    const hit = ALLERGEN_SYNONYMS[k] ?? ALLERGEN_SYNONYMS[k.replace(/ /g, "_")];
    if (hit) return hit;
  }
  return undefined;
}

/** "Peanuts", "groundnut " and "PEANUT" all become ["peanut"]. Unknown words are kept as-is. */
export function normalizeAllergens(values: readonly string[]): string[] {
  const out = new Set<string>();
  for (const value of values) {
    const key = value.trim().toLowerCase().replace(/[-_\s]+/g, " ");
    if (!key || NO_ALLERGY.has(key)) continue;
    const mapped = lookUpAllergen(key);
    if (mapped) mapped.forEach((a) => out.add(a));
    else out.add(key.replace(/ /g, "_"));
  }
  return [...out].sort();
}

// Ingredient words that reveal an allergen even when the dataset field misses it.
const INGREDIENT_WORDS: Record<Allergen, string[]> = {
  peanut: ["peanut", "groundnut", "moongphali", "mungfali", "chikki"],
  tree_nut: ["cashew", "kaju", "almond", "badam", "pista", "pistachio", "walnut", "akhrot"],
  dairy: ["paneer", "cheese", "cheesy", "butter", "buttery", "creamy", "ghee", "cream", "malai", "milk", "curd", "dahi", "raita", "lassi", "khoya", "mawa", "kheer", "rabri"],
  gluten: ["naan", "roti", "paratha", "kulcha", "maida", "wheat", "bread", "bun", "pasta", "noodle", "pizza", "burger", "samosa", "kachori"],
  egg: ["egg", "omelette", "anda", "mayo", "mayonnaise"],
  soy: ["soy", "soya", "tofu", "edamame"],
  fish: ["fish", "machli", "pomfret", "surmai", "rawas", "tuna", "salmon", "anchovy"],
  shellfish: ["prawn", "shrimp", "crab", "lobster", "jhinga", "squid", "calamari"],
  sesame: ["sesame", "tahini"],
  mustard: ["mustard", "sarson", "kasundi"],
};

const MEAT_WORDS = [
  "chicken", "mutton", "lamb", "goat", "beef", "pork", "bacon", "ham", "keema", "kheema",
  "fish", "prawn", "shrimp", "crab", "lobster", "squid", "meat", "salami", "pepperoni", "seekh",
];
const EGG_WORDS = ["egg", "omelette", "anda"];
// Jain food excludes root vegetables and a few others. The dataset's jain_friendly flag
// decides, these words only catch obvious mistakes in it.
const NOT_JAIN_WORDS = ["onion", "garlic", "potato", "aloo", "carrot", "beetroot", "radish", "mushroom", "ginger"];

/**
 * True when the text mentions the word at the start of a word ("peanut" matches
 * "Peanut Chikki" and "peanuts", "egg" doesn't match "eggplant"). Mentions that say the
 * ingredient is absent, like "no peanuts", "without egg" or "dairy-free", don't count.
 */
export function mentions(text: string, word: string): boolean {
  // Only plural endings count, so "egg" doesn't match "eggplant" and "ham" doesn't match "hamburger".
  const pattern = new RegExp(`\\b${word.trim()}(?:s|es)?\\b`, "gi");
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(Math.max(0, match.index - 12), match.index).toLowerCase();
    const after = text.slice(match.index + match[0].length).toLowerCase();
    const negatedBefore = /\b(no|without|zero|free of|free from)\s+$/.test(before);
    const negatedAfter = /^\s*-?\s*free\b/.test(after);
    if (!negatedBefore && !negatedAfter) return true;
  }
  return false;
}

/** mentions() for text typed by a user: escaped, and "mushrooms" also finds "mushroom". */
function mentionsPhrase(text: string, phrase: string): boolean {
  const safe = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return mentions(text, safe) || (safe.length > 4 && safe.endsWith("s") && mentions(text, safe.slice(0, -1)));
}

export interface Violation {
  rule: "DIET" | "ALLERGEN" | "UNAVAILABLE";
  message: string;
}

export interface DishCheck {
  allowed: boolean;
  violations: Violation[];
}

export function dishAllergens(dish: Pick<Dish, "name" | "allergens" | "description">): string[] {
  const found = new Set(normalizeAllergens(dish.allergens));
  const text = `${dish.name} ${dish.description}`;
  for (const allergen of ALLERGENS) {
    if (INGREDIENT_WORDS[allergen].some((w) => mentions(text, w))) found.add(allergen);
  }
  return [...found].sort();
}

export function fitsDiet(dish: Pick<Dish, "name" | "food_type" | "jain_friendly">, diet: Diet): Violation | null {
  const name = dish.name;
  const looksMeat = MEAT_WORDS.some((w) => mentions(name, w));
  const looksEgg = EGG_WORDS.some((w) => mentions(name, w));

  if (diet === "nonveg") return null;
  if (dish.food_type === "nonveg" || looksMeat) {
    return { rule: "DIET", message: `${dish.name} is non-vegetarian, which doesn't fit a ${diet} diet.` };
  }
  if (diet === "eggetarian") return null;
  if (dish.food_type === "egg" || looksEgg) {
    return { rule: "DIET", message: `${dish.name} contains egg, which doesn't fit a ${diet} diet.` };
  }
  if (diet === "jain") {
    const rootVeg = NOT_JAIN_WORDS.find((w) => mentions(name, w));
    if (!dish.jain_friendly || rootVeg) {
      const why = rootVeg ? ` (it has ${rootVeg.trim()})` : "";
      return { rule: "DIET", message: `${dish.name} isn't Jain-friendly${why}.` };
    }
  }
  return null;
}

/** The single check every cart and order path runs. */
export function checkDish(
  dish: Pick<Dish, "name" | "food_type" | "jain_friendly" | "allergens" | "description" | "is_available">,
  user: { diet: Diet; allergens: string[] },
): DishCheck {
  const violations: Violation[] = [];
  if (!dish.is_available) violations.push({ rule: "UNAVAILABLE", message: `${dish.name} is not available right now.` });

  const dietProblem = fitsDiet(dish, user.diet);
  if (dietProblem) violations.push(dietProblem);

  const userAllergens = normalizeAllergens(user.allergens);
  const contains = dishAllergens(dish);
  // An allergy outside our ten groups ("mushroom") has no dataset tag, so it's matched against
  // the dish's own words instead of being saved and never enforced.
  const known = new Set<string>(ALLERGENS);
  const words = `${dish.name} ${dish.description}`;
  const clash = userAllergens.filter((a) => contains.includes(a) || (!known.has(a) && mentionsPhrase(words, a.replace(/_/g, " "))));
  if (clash.length) {
    violations.push({
      rule: "ALLERGEN",
      message: `${dish.name} contains ${clash.join(", ").replace(/_/g, " ")}, which is on your allergen list.`,
    });
  }
  return { allowed: violations.length === 0, violations };
}
