// Bundles the side panel (SDK + ajv + core) into extension/sidepanel.js.
import { build } from "esbuild";
await build({
  entryPoints: ["src/extension/sidepanel.js"],
  outfile: "extension/sidepanel.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  minify: true,
  legalComments: "none",
});
console.log("Built extension/sidepanel.js");
