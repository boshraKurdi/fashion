import assert from "node:assert/strict";
import test from "node:test";
import { getClothingSearchTerms, rankSimilarProducts, type ClothingAttributes } from "./product-visual-match.js";

const attributes: ClothingAttributes = {
  category: "shirt",
  gender: "women",
  primary_color: "black",
  secondary_colors: [],
  pattern: "solid",
  style: "casual",
  keywords: ["long sleeve"],
};

test("ranks matching clothing higher and excludes products without matching attributes", () => {
  const ranked = rankSimilarProducts([
    {
      name: "Black Casual Shirt",
      description: "Long sleeve",
      category: { name: "Shirt" },
      brand: null,
      variants: [{ color: { name: "Black" } }],
    },
    {
      name: "Blue Jeans",
      description: null,
      category: { name: "Trousers" },
      brand: null,
      variants: [{ color: { name: "Blue" } }],
    },
  ], attributes);

  assert.equal(ranked.length, 1);
  assert.equal(ranked[0]?.product.name, "Black Casual Shirt");
  assert.ok(ranked[0]!.matchScore >= 10);
});

test("builds unique search terms from the detected attributes", () => {
  assert.deepEqual(getClothingSearchTerms({
    ...attributes,
    keywords: ["black", "long sleeve"],
  }), ["shirt", "women", "black", "solid", "casual", "long sleeve"]);
});
