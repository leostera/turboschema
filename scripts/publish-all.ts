#!/usr/bin/env bun
/**
 * Builds all workspace packages with `tsc -b` and publishes every @turboschema/*
 * package plus the umbrella `turboschema` package in topological order via
 * `bun publish --access public` (which rewrites `workspace:*` automatically).
 *
 * Usage:
 *   bun run publish:all --dry-run
 *   bun run publish:all
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const dryRun = process.argv.includes("--dry-run");
const extraArgs = process.argv.slice(2).filter((a) => a !== "--dry-run");

const PACKAGES_IN_ORDER = [
  "turboschema-ir",
  "turboschema-runtime",
  "turboschema-codegen",
  "turboschema-zod",
  "turboschema-valibot",
  "turboschema-arktype",
  "turboschema-effect",
  "turboschema-yup",
  "turboschema-typia",
  "turboschema-transform",
  "turboschema-vite",
  "turboschema-esbuild",
  "turboschema-rollup",
  "turboschema-bun",
  "turboschema-aws",
  "turboschema-vercel",
] as const;

function runCapture(
  cmd: ReadonlyArray<string>,
  cwd: string,
): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function isAlreadyPublished(name: string, version: string): boolean {
  const res = runCapture(["npm", "view", `${name}@${version}`, "version"], REPO_ROOT);
  return res.exitCode === 0 && res.stdout.trim() === version;
}

// 1. Clean & compile all 16 packages with plain tsc -b
console.log("[turboschema] compiling all 16 packages via tsc -b...");
const buildRes = runCapture(
  [join(REPO_ROOT, "node_modules/.bin/tsc"), "-b", "tsconfig.build.json"],
  REPO_ROOT,
);
if (buildRes.exitCode !== 0) {
  console.error(buildRes.stdout);
  console.error(buildRes.stderr);
  process.exit(1);
}

// 2. Read package manifests in parallel, then publish in topological order
const manifests = await Promise.all(
  PACKAGES_IN_ORDER.map(async (dir) => {
    const pkgDir = join(REPO_ROOT, "packages", dir);
    const raw = await readFile(join(pkgDir, "package.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const nameVal =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "name") : undefined;
    const verVal =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "version") : undefined;
    return {
      pkgDir,
      name: typeof nameVal === "string" ? nameVal : dir,
      version: typeof verVal === "string" ? verVal : "0.0.0",
    };
  }),
);

for (const { pkgDir, name, version } of manifests) {

  if (!dryRun && isAlreadyPublished(name, version)) {
    console.log(`[skip] ${name}@${version} already on npm`);
    continue;
  }

  const cmd = [
    "bun",
    "publish",
    "--access",
    "public",
    ...(dryRun ? ["--dry-run"] : []),
    ...extraArgs,
  ];
  console.log(`[${dryRun ? "dry-run" : "publish"}] ${name}@${version}`);
  const proc = Bun.spawnSync(cmd, {
    cwd: pkgDir,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (proc.exitCode !== 0) {
    console.error(`Failed to publish ${name}@${version} (exit ${proc.exitCode})`);
    process.exit(proc.exitCode);
  }
}

console.log(`[turboschema] ${dryRun ? "dry-run complete" : "published all 16 packages"}!`);
