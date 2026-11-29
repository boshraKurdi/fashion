export type ClothingAttributes = {
  category: string;
  gender: string;
  primary_color: string;
  secondary_colors: string[];
  pattern: string;
  style: string;
  keywords: string[];
};

type MatchableProduct = {
  name: string;
  description: string | null;
  category: { name: string };
  brand: { name: string } | null;
  variants: Array<{ color: { name: string } | null }>;
};

export type RankedProduct<T> = {
  product: T;
  matchScore: number;
};

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function contains(text: string, value: string): boolean {
  const normalizedValue = normalize(value);
  return normalizedValue.length > 0 && normalize(text).includes(normalizedValue);
}

export function getClothingSearchTerms(attributes: ClothingAttributes): string[] {
  return [...new Set([
    attributes.category,
    attributes.gender,
    attributes.primary_color,
    ...attributes.secondary_colors,
    attributes.pattern,
    attributes.style,
    ...attributes.keywords.slice(0, 6),
  ].map(normalize).filter(Boolean))];
}

export function rankSimilarProducts<T extends MatchableProduct>(
  products: T[],
  attributes: ClothingAttributes,
): Array<RankedProduct<T>> {
  return products
    .map((product) => {
      const allText = [
        product.name,
        product.description ?? "",
        product.category.name,
        product.brand?.name ?? "",
        ...product.variants.map((variant) => variant.color?.name ?? ""),
      ].join(" ");
      const colorText = product.variants
        .map((variant) => variant.color?.name ?? "")
        .join(" ");
      const score =
        (contains(product.category.name, attributes.category) ? 5 : 0) +
        ([attributes.primary_color, ...attributes.secondary_colors]
          .filter((color) => contains(colorText, color) || contains(allText, color)).length * 4) +
        (contains(allText, attributes.gender) ? 2 : 0) +
        (contains(allText, attributes.pattern) ? 3 : 0) +
        (contains(allText, attributes.style) ? 2 : 0) +
        (attributes.keywords.slice(0, 6).filter((keyword) => contains(allText, keyword)).length);

      return { product, matchScore: score };
    })
    .filter((result) => result.matchScore > 0)
    .sort((left, right) => right.matchScore - left.matchScore);
}
