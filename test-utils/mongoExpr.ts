// Test helper: evaluates the MongoDB aggregation expressions and update pipelines
// that the vendor stock updates use (lib/services/vendorStock.ts stockGuard /
// stockUpdatePipeline), so in-memory tests apply them the way MongoDB would.
// Only the operators those updates need are supported; anything else throws.

/* eslint-disable @typescript-eslint/no-explicit-any -- generic document values */

const get = (doc: any, path: string) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);

// MongoDB's $round rounds half to even
const roundHalfEven = (value: number, places: number) => {
  const factor = 10 ** places;
  const x = value * factor;
  const r = Math.round(x);
  const diff = Math.abs(x % 1);
  return (Math.abs(diff - 0.5) < 1e-9 && r % 2 !== 0 ? r - 1 : r) / factor;
};

export const evalExpr = (doc: any, expr: any): any => {
  if (typeof expr === "string") {
    if (expr === "$$NOW") return new Date();
    return expr.startsWith("$") ? get(doc, expr.slice(1)) : expr;
  }
  if (expr === null || typeof expr !== "object" || expr instanceof Date) return expr;
  if (Array.isArray(expr)) return expr.map((e) => evalExpr(doc, e));

  const [op] = Object.keys(expr);
  const arg = expr[op];
  const two = () => [evalExpr(doc, arg[0]), evalExpr(doc, arg[1])];
  switch (op) {
    case "$add":
      return arg.reduce((sum: number, e: any) => sum + Number(evalExpr(doc, e) ?? 0), 0);
    case "$subtract": {
      const [a, b] = two();
      return a - b;
    }
    case "$round":
      return roundHalfEven(evalExpr(doc, arg[0]), arg[1] ?? 0);
    case "$gte": { const [a, b] = two(); return a >= b; }
    case "$gt": { const [a, b] = two(); return a > b; }
    case "$lte": { const [a, b] = two(); return a <= b; }
    case "$lt": { const [a, b] = two(); return a < b; }
    case "$eq": { const [a, b] = two(); return a === b; }
    case "$and":
      return arg.every((e: any) => evalExpr(doc, e));
    case "$or":
      return arg.some((e: any) => evalExpr(doc, e));
    case "$ifNull": {
      const v = evalExpr(doc, arg[0]);
      return v === null || v === undefined ? evalExpr(doc, arg[1]) : v;
    }
    case "$switch": {
      for (const branch of arg.branches) if (evalExpr(doc, branch.case)) return evalExpr(doc, branch.then);
      return evalExpr(doc, arg.default);
    }
    default:
      throw new Error(`mongoExpr: unsupported operator ${op}`);
  }
};

/** Applies an update pipeline of $set stages; each stage sees the document as the previous stage left it. */
export const applyPipeline = <T extends Record<string, any>>(doc: T, pipeline: any[]): T => {
  let current: any = { ...doc };
  for (const stage of pipeline) {
    const [op] = Object.keys(stage);
    if (op !== "$set") throw new Error(`mongoExpr: unsupported stage ${op}`);
    const next = { ...current };
    for (const [key, value] of Object.entries(stage.$set)) next[key] = evalExpr(current, value);
    current = next;
  }
  return current;
};
