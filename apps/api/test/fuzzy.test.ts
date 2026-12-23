// Fuzzy vector search: spelling variants find the menu word, unrelated words find nothing.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { correctWords, cosine, editDistance, trigramVector, words } from "../src/domain/fuzzy.js";

const DATA_DIR = fileURLToPath(new URL("../../../data/twiggy_genie_v1", import.meta.url));
const dishes = JSON.parse(readFileSync(`${DATA_DIR}/dishes.json`, "utf8")) as { name: string; cuisine?: string; category?: string }[];
const menuText = dishes.map((d) => `${d.name} ${d.cuisine ?? ""} ${d.category ?? ""}`).join(" ").toLowerCase();
const vocab = words(menuText);
const fix = (word: string) => correctWords([word], vocab, menuText).words[0];

describe("fuzzy vector search", () => {
  it("identical words have similarity 1, unrelated words close to 0", () => {
    assert.equal(cosine(trigramVector("dosa"), trigramVector("dosa")), 1);
    assert.ok(cosine(trigramVector("dosa"), trigramVector("noodles")) < 0.1);
  });

  it("matches the spelling variants of the real menu words", () => {
    const cases: [string, string][] = [
      ["biriyani", "biryani"], ["biriani", "biryani"], ["briyani", "biryani"],
      ["panner", "paneer"], ["paner", "paneer"], ["dosai", "dosa"], ["idly", "idli"],
      ["manchuriyan", "manchurian"], ["samber", "sambar"], ["chhole", "chole"],
      ["parantha", "paratha"], ["kichdi", "khichdi"], ["khichadi", "khichdi"],
      ["bhatura", "bhature"], ["tika", "tikka"], ["masaala", "masala"], ["chiken", "chicken"],
      ["muton", "mutton"], ["makhni", "makhani"], ["upama", "upma"], ["chilly", "chilli"],
      ["brownies", "brownie"], ["custurd", "custard"],
    ];
    for (const [typed, menuWord] of cases) assert.equal(fix(typed), menuWord, typed);
  });

  it("leaves dishes that aren't on the menu alone, so they still say not available", () => {
    for (const word of ["pakora", "pakoda", "pizza", "pasta", "burger", "samosa", "momo", "kulfi", "naan", "roti", "lassi", "halwa", "jalebi", "sandwich", "coffee", "soup", "curd", "chai", "manchow", "cold", "khana", "jaldi", "teekha"]) {
      assert.equal(fix(word), word, word);
    }
  });

  it("edit distance counts a swap of two letters as one edit", () => {
    assert.equal(editDistance("briyani", "biryani"), 1);
    assert.equal(editDistance("panner", "paneer"), 1);
    assert.equal(editDistance("soup", "south"), 2);
    assert.equal(editDistance("manchow", "manchurian"), 5);
  });

  it("never rewrites a word that is already on a menu, or a short word", () => {
    assert.equal(fix("noodle"), "noodle"); // part of "noodles": plain matching finds it already
    assert.equal(fix("dal"), "dal");
    assert.equal(fix("veg"), "veg");
    const out = correctWords(["paneer", "biriyani"], vocab, menuText);
    assert.deepEqual(out.words, ["paneer", "biryani"]);
    assert.deepEqual(out.corrections.map((c) => [c.you_typed, c.searched_for]), [["biriyani", "biryani"]]);
  });
});
