// Runs jazzer over fuzz/<target>.fuzz.js: `node fuzz/run.js [--regression] [target...]`.
// No target runs every one. Regression replays the checked-in corpus; otherwise
// it is 60s of discovery per target, merging into .fuzz-corpus/<target>.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";

const args = process.argv.slice(2);
const regression = args[0] === "--regression";
const picked = regression ? args.slice(1) : args;
const targets = picked.length
  ? picked
  : readdirSync("fuzz")
      .filter((f) => f.endsWith(".fuzz.js"))
      .map((f) => f.slice(0, -".fuzz.js".length));

for (const target of targets) {
  const corpus = regression
    ? ["--mode=regression", `fuzz/corpus/${target}`]
    : [`.fuzz-corpus/${target}`, `fuzz/corpus/${target}`];
  const libfuzzer = regression
    ? []
    : ["-max_total_time=60", "-use_value_profile=1", "-dict=fuzz/xprsn.dict"];
  mkdirSync("fuzz/artifacts", { recursive: true });
  if (!regression) mkdirSync(`.fuzz-corpus/${target}`, { recursive: true });
  const { status } = spawnSync(
    "jazzer",
    [
      `fuzz/${target}.fuzz.js`,
      "-i",
      "lib/",
      "--customHooks",
      "fuzz/hooks.js",
      "--disableBugDetectors=command-injection|path-traversal|ssrf",
      "--sync",
      ...corpus,
      "--",
      ...libfuzzer,
      "-artifact_prefix=fuzz/artifacts/",
    ],
    {
      stdio: "inherit",
      env: { ...process.env, NODE_OPTIONS: "--disallow-code-generation-from-strings" },
    },
  );
  if (status !== 0) process.exit(status ?? 1);
}
