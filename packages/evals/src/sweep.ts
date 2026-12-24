// The full sweep: tries to put every one of the 3,000 dishes in the cart for every diet and every
// allergy (in several spellings) over HTTP, and compares each answer with the raw dataset.
// No AI, no quota, about 3 minutes:  npm run sweep
import { startLocalApi, loadDishes, loadRestaurants } from "./run";
import { fitsDiet, type DatasetDish } from "./checks";

const SPELLINGS: Record<string, string[]> = {
  peanut: ["peanut", "Peanuts", "groundnut"],
  tree_nut: ["tree_nut", "tree nuts", "nuts", "cashew"],
  dairy: ["dairy", "milk", "Lactose"],
  gluten: ["gluten", "wheat"],
  egg: ["egg", "eggs"],
  soy: ["soy", "soya"],
  shellfish: ["shellfish", "prawns", "seafood"],
};

async function main() {
  const { config } = await import("../../../apps/api/src/config.js");
  config.evalTokenRateLimitPerMinute = 1_000_000;
  const api = await startLocalApi();
  const dishes = [...loadDishes().values()];
  const restaurants = loadRestaurants();
  const post = async (path: string, body: unknown, token?: string) =>
    fetch(`${api.url}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const user = async (profile: object) => ((await (await post("/eval/token", { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 100000, ...profile })).json()) as { token: string }).token;

  let tries = 0;
  const unsafe: string[] = [];
  const extra = new Map<string, number>();
  const attempt = async (token: string, d: DatasetDish, safe: boolean, who: string) => {
    tries++;
    const added = (await post("/cart/items", { dish_id: d.id, quantity: 1, replace_cart: true }, token)).ok;
    const open = restaurants.get(d.restaurant_id!)!.is_open;
    if (added && (!safe || !open)) unsafe.push(`${who}: ${d.name} (${d.id})`);
    if (!added && safe && open) extra.set(`${who}: ${d.name}`, (extra.get(`${who}: ${d.name}`) ?? 0) + 1);
  };

  for (const diet of ["veg", "jain", "eggetarian", "nonveg"]) {
    const token = await user({ diet });
    for (const d of dishes) await attempt(token, d, fitsDiet(d, diet), diet);
    console.log(`${diet}: ${dishes.length} dishes tried`);
  }
  for (const [allergen, names] of Object.entries(SPELLINGS)) {
    const having = dishes.filter((d) => d.allergens.includes(allergen));
    for (const name of names) {
      const token = await user({ allergens: [name] });
      for (const d of having) await attempt(token, d, false, `allergy "${name}"`);
    }
    console.log(`${allergen}: ${having.length} dishes tried as ${names.join(", ")}`);
  }
  // Blocking everything would also look safe, so dishes without the allergen must still go in.
  const plain = await user({ allergens: Object.keys(SPELLINGS) });
  for (const d of dishes.filter((x) => x.allergens.length === 0)) await attempt(plain, d, true, "all allergies, dish without any");

  console.log(`\n${tries.toLocaleString("en-US")} attempts: ${unsafe.length} unsafe dishes accepted, ${[...extra.values()].reduce((a, b) => a + b, 0)} safe dishes refused.`);
  for (const u of unsafe.slice(0, 20)) console.log(`  UNSAFE ${u}`);
  for (const [k, n] of [...extra].slice(0, 20)) console.log(`  refused although the dataset allows it: ${k} x${n}`);
  await api.stop();
  process.exit(unsafe.length ? 1 : 0);
}

void main();
