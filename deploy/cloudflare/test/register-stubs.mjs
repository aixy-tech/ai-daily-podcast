import { registerHooks } from "node:module";

const stub = new URL("./workers-stub.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
