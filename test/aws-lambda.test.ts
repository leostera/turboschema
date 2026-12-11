import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { lambdaJson, lambdaResult, parseLambdaJson } from "@turboschema/aws";
import type { CompiledJsonParser, ParseResult } from "@turboschema/runtime";
import { turboschemaEsbuild } from "@turboschema/esbuild";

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

async function loadModule(code: string, dir: string, name: string): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) throw new Error("expected module object");
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mod)) out[key] = value;
  return out;
}

describe("AWS Lambda", () => {
  test("lambdaJson decodes plain and base64 proxy bodies and rejects invalid ones", async () => {
    const handler = lambdaJson(nameParser(), (value) => ({ hello: value.name }));

    const ok = await handler({ body: JSON.stringify({ name: "ada" }) });
    expect(ok).toEqual({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "ada" }),
    });

    const encoded = btoa(JSON.stringify({ name: "ada" }));
    const fromBase64 = await handler({ body: encoded, isBase64Encoded: true });
    expect(JSON.parse(fromBase64.body)).toEqual({ hello: "ada" });

    const missing = await handler({ body: null });
    expect(missing.statusCode).toBe(400);
    expect(JSON.parse(missing.body)).toEqual({ path: "$", message: "missing body" });

    const bad64 = await handler({ body: "%%%", isBase64Encoded: true });
    expect(JSON.parse(bad64.body).message).toBe("invalid base64 body");

    const invalid = await handler({ body: JSON.stringify({ name: "" }) });
    expect(invalid.statusCode).toBe(400);
    expect(JSON.parse(invalid.body)).toEqual({
      path: "$.name",
      message: "expected non-empty string",
    });

    const empty = lambdaJson(nameParser(), () => undefined);
    expect(await empty({ body: "{\"name\":\"ada\"}" })).toEqual({
      statusCode: 204,
      headers: {},
      body: "",
    });

    const created = lambdaJson(nameParser(), (value) => lambdaResult(201, { id: value.name }));
    const createdResult = await created({ body: "{\"name\":\"ada\"}" });
    expect(createdResult.statusCode).toBe(201);
    expect(JSON.parse(createdResult.body)).toEqual({ id: "ada" });

    expect(parseLambdaJson(nameParser(), { body: "{\"name\":\"ada\"}" })).toEqual({
      ok: true,
      value: { name: "ada" },
    });
  });

  test("compiles a schema that lives next to an AWS SDK client", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-aws-lambda-"));
    try {
      await writeFile(
        join(dir, "repo.ts"),
        `
import { S3Client } from "@aws-sdk/client-s3";
import { Logger } from "@aws-lambda-powertools/logger";
import * as AWS from "aws-sdk";
import * as z from "zod";

const s3 = new S3Client({});
const logger = new Logger({ serviceName: "uploads" });
const v2 = new AWS.S3({});
void s3;
void logger;
void v2;

export class Bucket extends S3Client {}

export const PutEvent = z.strictObject({
  key: z.string().min(1),
  bytes: z.int32().min(0),
});
`,
        "utf8",
      );
      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import { PutEvent } from "./repo.ts";

export function check(raw: unknown) {
  return PutEvent.safeParse(raw);
}
`,
        "utf8",
      );

      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "node",
        write: false,
        external: ["@aws-sdk/client-s3", "@aws-lambda-powertools/logger", "aws-sdk"],
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ onUnsupported: "error" })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("ZodError");
      expect(code).not.toMatch(/node_modules\/zod/);

      const mod = await loadModule(code, dir, "handler.mjs");
      if (typeof mod.check !== "function") throw new Error("missing check");
      expect(mod.check({ key: "a/b", bytes: 4 })).toEqual({
        success: true,
        data: { key: "a/b", bytes: 4 },
      });
      expect(mod.check({ key: "", bytes: 4 }).success).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails the build when schema evaluation calls an AWS client", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-aws-call-"));
    try {
      await writeFile(
        join(dir, "repo.ts"),
        `
import { S3Client } from "@aws-sdk/client-s3";
import * as z from "zod";

const s3 = new S3Client({});
s3.send();

export const PutEvent = z.strictObject({ key: z.string() });
`,
        "utf8",
      );
      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import { PutEvent } from "./repo.ts";
export function check(raw: unknown) {
  return PutEvent.safeParse(raw);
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
          platform: "node",
          write: false,
          external: ["@aws-sdk/client-s3"],
          alias: { "@turboschema/runtime": RUNTIME_ENTRY },
          plugins: [turboschemaEsbuild({ onUnsupported: "error" })],
        }),
      ).rejects.toThrow(/platform import/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
