import { Types } from "mongoose";
import { MiniSection } from "@/lib/models/Xsite/mini-section";

/** Slab (mini-section) names by id. Ids that aren't slabs are left out. */
export const slabNames = async (ids: string[]): Promise<Map<string, string>> => {
  const valid = ids.filter((id) => Types.ObjectId.isValid(id));
  if (valid.length === 0) return new Map();
  const slabs = (await MiniSection.find({ _id: { $in: valid } }).select("name").lean()) as any[];
  return new Map(slabs.map((s) => [String(s._id), String(s.name || "")]));
};
