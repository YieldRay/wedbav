import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: ["src/index.ts"],
    outDir: "lib",
    dts: true,
  },
  {
    entry: ["main.ts"],
    outDir: "dist",
    platform: "node",
    format: "esm",
    clean: false,
  },
  {
    entry: ["src/index.ts"],
    outDir: "dist/neon",
    platform: "node",
    target: "node24",
    format: "esm",
    dts: false,
    hash: false,
    fixedExtension: true,
    clean: true,
    deps: {
      alwaysBundle: [/.*/],
      onlyBundle: false,
    },
    alias: {
      "@libsql/client": "@libsql/client/http",
    },
  },
  {
    entry: { wedbav: "netlify.ts" },
    outDir: "dist/netlify/functions",
    platform: "node",
    target: "node24",
    format: "esm",
    dts: false,
    hash: false,
    fixedExtension: true,
    clean: true,
    deps: {
      alwaysBundle: [/.*/],
      onlyBundle: false,
    },
    alias: {
      "@libsql/client": "@libsql/client/http",
    },
  },
]);
