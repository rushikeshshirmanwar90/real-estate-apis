import mongoose, { type Model, type Schema } from "mongoose";

/**
 * Compiles a model, or reuses the one already compiled under this name.
 *
 * Next.js in dev mode re-runs a model file after it changes, but mongoose keeps
 * the model compiled first. A field added since then (say VendorLink.status) is
 * then unknown to the running server, and mongoose silently drops it from every
 * write until the server restarts. So a cached model is only reused when it has
 * every path of the current schema; otherwise it is replaced.
 */
export function freshModel<T>(name: string, schema: Schema<T>): Model<T> {
  const cached = mongoose.models[name] as Model<T> | undefined;
  if (cached) {
    const stale = Object.keys(schema.paths).some((path) => !cached.schema.path(path));
    if (!stale) return cached;
    mongoose.deleteModel(name);
  }
  return mongoose.model<T>(name, schema);
}
