import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

mkdirSync("dist/netlify/public", { recursive: true });
const env = parseEnv(readFileSync(".env", "utf8"));
const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);

const result = spawnSync(
  "netlify",
  [
    "deploy",
    "--prod",
    "--no-build",
    "--dir",
    "dist/netlify/public",
    "--functions",
    "dist/netlify/functions",
    ...envArgs,
  ],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
