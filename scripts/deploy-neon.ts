import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const env = parseEnv(readFileSync(".env", "utf8"));
const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);

const result = spawnSync(
  "neon",
  ["functions", "deploy", "wedbav", "--src", "dist/neon", "--no-bundle", ...envArgs],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
