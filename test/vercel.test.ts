import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import type { CompiledJsonParser, ParseResult } from "@turboschema/runtime";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { parseRequestJson, vercelEdge, vercelFunction, vercelJson } from "@turboschema/vercel";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");

interface Named {
  readonly name: string;
}

function nameParser(): CompiledJsonParser<Named> {
  return {
    parse(json: string): Named {
      const parsed = this.safeParse(json);
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.value;
    },
    safeParse(json: string): ParseResult<Named> {
      let value: unknown;
      try {
        value = JSON.parse(json);
      } catch {
        return { ok: false, path: "$", message: "invalid JSON" };
      }
      if (
        typeof value === "object" &&
        value !== null &&
        "name" in value &&
        typeof value.name === "string" &&
        value.name.length > 0
      ) {
        return { ok: true, value: { name: value.name } };
      }
      return { ok: false, path: "$.name", message: "expected non-empty string" };
    },
  };
}

function post(body: string): Request {
  return new Request("https://example.com/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

async function loadModule(code: string, dir: string, name: string): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) throw new Error("expected module object");
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mod)) out[key] = value;
  return out;
}

describe("Vercel Functions and Edge Functions", () => {
  test("vercelJson serves Functions and Edge with the same Fetch handler", async () => {
    expect(vercelFunction).toBe(vercelJson);
    expect(vercelEdge).toBe(vercelJson);

    const handler = vercelFunction(nameParser(), (value) => ({ hello: value.name }));
    const ok = await handler(post(JSON.stringify({ name: "ada" })));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ hello: "ada" });

    const missing = await handler(post(""));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ path: "$", message: "missing body" });

    const invalid = await vercelEdge(nameParser(), (value) => value)(post(JSON.stringify({ name: "" })));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ path: "$.name", message: "expected non-empty string" });

    const empty = await vercelJson(nameParser(), () => undefined)(post(JSON.stringify({ name: "ada" })));
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe("");

    const created = await vercelFunction(nameParser(), () => Response.json({ id: "ada" }, { status: 201 }))(
      post(JSON.stringify({ name: "ada" })),
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: "ada" });

    expect(await parseRequestJson(nameParser(), post(JSON.stringify({ name: "ada" })))).toEqual({
      ok: true,
      value: { name: "ada" },
    });
  });

  test("compiles a schema that lives next to Next.js and Vercel platform imports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-vercel-"));
    try {
      await writeFile(
        join(dir, "route.ts"),
        `
import { NextRequest, NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { geolocation } from "@vercel/edge";
import * as z from "zod";

const incoming = new NextRequest("https://example.com/api");
void incoming;
void NextResponse;
void waitUntil;
void geolocation;

export const Body = z.strictObject({
  name: z.string().min(1),
});
`,
        "utf8",
      );
      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import { Body } from "./route.ts";

export function check(raw: unknown) {
  return Body.safeParse(raw);
}
`,
        "utf8",
      );

      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        write: false,
        external: ["next/server", "@vercel/functions", "@vercel/edge"],
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ onUnsupported: "error" })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("ZodError");
      expect(code).not.toMatch(/node_modules\/zod/);

      const mod = await loadModule(code, dir, "handler.mjs");
      if (typeof mod.check !== "function") throw new Error("missing check");
      expect(mod.check({ name: "ada" })).toEqual({ success: true, data: { name: "ada" } });
      expect(mod.check({ name: "" }).success).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails the build when schema evaluation calls a Vercel platform import", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-vercel-call-"));
    try {
      await writeFile(
        join(dir, "route.ts"),
        `
import { waitUntil } from "@vercel/functions";
import * as z from "zod";

waitUntil(Promise.resolve());

export const Body = z.strictObject({ name: z.string() });
`,
        "utf8",
      );
      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import { Body } from "./route.ts";
export function check(raw: unknown) {
  return Body.safeParse(raw);
}
`,
        "utf8",
      );

      await expect(
        esbuild.build({
          logLevel: "silent",
          entryPoints: [entry],
          bundle: true,
          format: "esm",
          platform: "neutral",
          write: false,
          external: ["@vercel/functions"],
          alias: { "@turboschema/runtime": RUNTIME_ENTRY },
          plugins: [turboschemaEsbuild({ onUnsupported: "error" })],
        }),
      ).rejects.toThrow(/platform import/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
