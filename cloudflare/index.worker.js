// Worker-only entry point.
//
// `index.js` also re-exports ColabRunner, the Durable Object that drives the
// Colab container. Wrangler refuses to deploy a Durable Object class that has
// no migration entry, and the container image cannot be built without Docker,
// so this entry exports only the fetch handler. Use wrangler.toml (with the
// container block restored) once images can be built.
export { default } from "./src/index.js";
