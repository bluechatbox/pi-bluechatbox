// Lets plain Node run the plugin's TypeScript the way Pi's loader does: "./client" resolves to "./client.ts".
// Used by the offline tests only: node --experimental-transform-types --import ./test/ts-resolve.mjs test/e2e-sim.mjs
import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if ((spec.startsWith("./") || spec.startsWith("../")) && !/\\.[cm]?[jt]s$/.test(spec)) {
      try { return await next(spec + ".ts", ctx); } catch {}
    }
    return next(spec, ctx);
  }`), import.meta.url);
