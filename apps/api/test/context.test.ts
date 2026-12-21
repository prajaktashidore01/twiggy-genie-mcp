// Meal time and weather for suggestions (bonus). Weather uses a fake Open-Meteo.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { clearWeatherCache, currentWeather, mealTime } from "../src/services/context.js";

const at = (istHour: number, minute = 0) => new Date(Date.UTC(2026, 11, 22, istHour, minute) - 330 * 60_000);

describe("meal time (IST)", () => {
  it("maps the hour in India to a meal", () => {
    assert.equal(mealTime(at(8)).meal_time, "breakfast");
    assert.equal(mealTime(at(13)).meal_time, "lunch");
    assert.equal(mealTime(at(17, 30)).meal_time, "evening snacks");
    assert.equal(mealTime(at(21)).meal_time, "dinner");
    assert.equal(mealTime(at(1)).meal_time, "late night");
    assert.equal(mealTime(at(21, 5)).local_time, "21:05");
  });
});

describe("weather", () => {
  const fake = (current: Record<string, number> | null, ok = true) => {
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return { ok, json: async () => (current ? { current } : {}) };
    };
    return { fetcher, calls: () => calls };
  };

  it("reads rain and temperature, and caches for 30 minutes", async () => {
    clearWeatherCache();
    const f = fake({ temperature_2m: 23.4, weather_code: 63, precipitation: 2 });
    const w = await currentWeather(12.97, 77.59, f.fetcher, 1_000);
    assert.deepEqual(w, { temperature_c: 23, condition: "rain", is_raining: true, is_hot: false, is_cold: false });
    await currentWeather(12.97, 77.59, f.fetcher, 1_000 + 10 * 60_000);
    assert.equal(f.calls(), 1, "cached");
    await currentWeather(12.97, 77.59, f.fetcher, 1_000 + 31 * 60_000);
    assert.equal(f.calls(), 2, "refreshed after 30 minutes");
  });

  it("flags heat", async () => {
    clearWeatherCache();
    const w = await currentWeather(19.07, 72.87, fake({ temperature_2m: 36, weather_code: 0 }).fetcher);
    assert.equal(w?.is_hot, true);
    assert.equal(w?.condition, "clear");
  });

  it("returns null when the service fails, so Genie just doesn't mention weather", async () => {
    clearWeatherCache();
    assert.equal(await currentWeather(1, 1, fake(null, false).fetcher), null);
    clearWeatherCache();
    assert.equal(await currentWeather(1, 2, async () => Promise.reject(new Error("timeout"))), null);
  });
});
