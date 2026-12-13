// Product text search shared by the vendor's own list (step 9) and the builder
// marketplace (step 16). Every word typed must match one of the fields, so
// "12 mm tmt" finds "TMT Bar 12 mm". Regex per word: works on any MongoDB, and
// the lists it runs on are already narrowed to a few vendors.

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const PRODUCT_SEARCH_FIELDS = ["name", "brand", "grade", "size", "subcategory", "searchTokens"];

export const productSearchFilter = (q: string) => {
  const words = q.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (words.length === 0) return null;
  return {
    $and: words.map((w) => ({
      $or: PRODUCT_SEARCH_FIELDS.map((f) => ({ [f]: { $regex: escapeRegex(w.slice(0, 40)), $options: "i" } })),
    })),
  };
};
