# turboschema

A drop-in, bundle-time optimizing parser for Zod, Valibot, ArkType, Effect Schema, Yup, and TypeScript types.

- 1 line in your bundler config — zero changes to your schema or application code.
- Zero library in production — strips `zod`, `valibot`, `arktype`, `effect`, `yup`, and `typia` from your bundle with zero `eval` or `new Function` (safe for Cloudflare Workers / `workerd` CSP).
- Rich errors in dev/test, fail-fast errors in prod — keep native library diagnostics locally; ship minimal `{ path, message }` errors in production.

| Metric (12-schema Worker + DO app, `balanced`) | Zod v4 | Valibot 1.6 | ArkType v3 | Effect v3 | Yup v1.7 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Gzipped bundle | 13× smaller<br>(94.4 → 7.19&nbsp;KB) | 1.4× larger<sup>*</sup><br>(4.96 → 6.81&nbsp;KB) | 20× smaller<br>(123.5 → 6.12&nbsp;KB) | 8.7× smaller<br>(58.5 → 6.71&nbsp;KB) | 2.4× smaller<br>(16.0 → 6.76&nbsp;KB) |
| Minified bundle | 14× smaller<br>(451.8 → 31.3&nbsp;KB) | 2.1× larger<sup>*</sup><br>(14.9 → 30.6&nbsp;KB) | 13× smaller<br>(368.3 → 28.6&nbsp;KB) | 5.7× smaller<br>(182.6 → 31.9&nbsp;KB) | 1.5× smaller<br>(50.4 → 33.7&nbsp;KB) |
| Uses `eval` / `new Function` | no → no | no → no | yes<sup>†</sup> → no | yes → no | no → no |
| Cold V8 heap Δ | 22× less<br>(2,303 → 107.1&nbsp;KB) | 2.4× less<br>(254.5 → 105.8&nbsp;KB) | 13× less<br>(1,444 → 111.9&nbsp;KB) | 20× less<br>(2,069 → 106.0&nbsp;KB) | 3.6× less<br>(480 → 134.1&nbsp;KB) |
| OS RSS Δ / isolate | 30× less<br>(7,281 → 239&nbsp;KB) | 1.6× less<br>(367 → 226&nbsp;KB) | 25× less<br>(5,672 → 226&nbsp;KB) | 28× less<br>(6,024 → 215&nbsp;KB) | 11× less<br>(2,825 → 267&nbsp;KB) |
| Cold boot Δ / isolate | 29× faster<br>(16.2 → 0.56&nbsp;ms) | 1.7× faster<br>(1.03 → 0.60&nbsp;ms) | 27× faster<br>(15.4 → 0.57&nbsp;ms) | 26× faster<br>(23.1 → 0.88&nbsp;ms) | 8.4× faster<br>(6.43 → 0.77&nbsp;ms) |
| `JSON.parse` + validate (16 mixed valid) | 3.1× faster<br>(1,930 → 628&nbsp;ns) | 2.2× faster<br>(1,244 → 576&nbsp;ns) | 2.2× faster<br>(1,413 → 650&nbsp;ns) | 5.6× faster<br>(3,880 → 691&nbsp;ns) | 11× faster<br>(8,310 → 728&nbsp;ns) |
| Validate only (16 mixed valid) | 9.3× faster<br>(1,348 → 145&nbsp;ns) | 5.5× faster<br>(716 → 130&nbsp;ns) | 6.2× faster<br>(770 → 124&nbsp;ns) | 20× faster<br>(3,307 → 162&nbsp;ns) | 44× faster<br>(7,514 → 171&nbsp;ns) |
| Validate reject (16 mixed invalid) | 14× faster<br>(2,312 → 166&nbsp;ns) | 8.5× faster<br>(750 → 88&nbsp;ns) | 3.8× faster<br>(399 → 105&nbsp;ns) | 2.2× faster<br>(6,301 → 2,849&nbsp;ns) | 126× faster<br>(14,796 → 118&nbsp;ns) |

<sub>Exact same 12-schema Worker + Durable Object TypeScript source before → after adding <code>turboschemaEsbuild()</code> in zero-code-change auto mode, measured in native Cloudflare <code>workerd</code> V8 across 16 mixed valid &amp; 16 mixed invalid payloads (<code>bun run bench:workerd</code>, raw provenance in <code>bench/results/workerd.json</code>; interactive Library × Optimize breakdown at <a href="https://turboschema.leostera.dev">turboschema.leostera.dev</a>). * With <code>optimize: "size"</code>, Valibot drops below native on both minified (14.9 → 14.4&nbsp;KB) and gzipped (4.96 → 4.78&nbsp;KB) size while still validating 2.3× faster (307&nbsp;ns) and rejecting 4.1× faster (184&nbsp;ns); Zod drops to 4.97&nbsp;KB gz / 15.2&nbsp;KB min. Also compiles plain TypeScript types via Typia with zero <code>ts-patch</code> on the same 12 schemas (6.31&nbsp;KB gz, 104&nbsp;KB cold heap, 153&nbsp;ns validate, zero <code>eval</code>). † ArkType's JIT uses <code>new Function()</code> and falls back to interpreted mode under <code>workerd</code> CSP; <code>turboschema</code> compiles it AOT with zero <code>eval</code>.</sub>

## 1-line setup

```bash
bun add -D @turboschema/vite
# also available: @turboschema/esbuild, @turboschema/bun, @turboschema/rollup
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { turboschema } from "@turboschema/vite";

export default defineConfig({
  plugins: [
    // Auto-detects Zod, Valibot, ArkType, Effect, Yup & Typia automatically
    // optimize: "balanced" (default) | "size" (smallest bundle) | "speed" (max throughput)
    turboschema(),
  ],
});
```

## What you write

Keep writing normal Zod, Valibot, ArkType, Effect Schema, Yup, or Typia — no wrapper imports required:

```ts
// Zod v4
import * as z from "zod";
const Message = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join"), user: z.string().min(1).max(32) }),
  z.strictObject({ type: z.literal("cursor"), x: z.int32().min(0), y: z.int32().min(0) }),
]);
export const handle = (raw: unknown) => Message.safeParse(raw);
```

```ts
// Valibot v1
import * as v from "valibot";
const Message = v.variant("type", [
  v.strictObject({ type: v.literal("join"), user: v.pipe(v.string(), v.minLength(1), v.maxLength(32)) }),
  v.strictObject({ type: v.literal("cursor"), x: v.pipe(v.number(), v.safeInteger(), v.minValue(0)), y: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
]);
export const handle = (raw: unknown) => v.safeParse(Message, raw);
```

```ts
// ArkType v3 (zero `new Function` in production — runs natively under workerd CSP)
import { type } from "arktype";
const Message = type({ "+": "reject", type: "'join'", user: "1 <= string <= 32" })
  .or({ "+": "reject", type: "'cursor'", x: "0 <= number.integer", y: "0 <= number.integer" });
export const handle = (raw: unknown) => Message(raw);
```

```ts
// Effect Schema v3
import * as S from "effect/Schema";
const Message = S.Union(
  S.Struct({ type: S.Literal("join"), user: S.String.pipe(S.minLength(1), S.maxLength(32)) }),
  S.Struct({ type: S.Literal("cursor"), x: S.Int.pipe(S.greaterThanOrEqualTo(0)), y: S.Int.pipe(S.greaterThanOrEqualTo(0)) }),
);
export const handle = S.decodeUnknownSync(Message);
```

```ts
// Yup v1
import * as yup from "yup";
const User = yup.object({ name: yup.string().min(1).max(32).required(), age: yup.number().integer().min(0).required() }).strict(true).noUnknown(true);
export const handle = (raw: unknown) => User.validateSync(raw);
```

```ts
// Typia — zero ts-patch, zero tsconfig plugins, compiled straight from TypeScript types
import typia, { type tags } from "typia";
type Message =
  | { type: "join"; user: string & tags.MinLength<1> & tags.MaxLength<32> }
  | { type: "cursor"; x: number & tags.Type<"int32"> & tags.Minimum<0>; y: number & tags.Type<"int32"> & tags.Minimum<0> };
export const handle = typia.createValidateEquals<Message>();
```

## What ships in production

```js
// schema library is gone (~400 B tree-shakeable runtime)
function parse(v) {
  if (typeof v !== "object" || v === null) return _fail("expected object");
  switch (v.type) {
    case "join":   /* inlined checks, zero-copy return */
    case "cursor": /* inlined checks, zero-copy return */
    default:       return _prop(".type");
  }
}
```

## Optional helpers: JSON parsing & fast stringify

If you also want AOT `JSON.parse + validate` or specialized `JSON.stringify` (~7× faster on small payloads):

```ts
import * as z from "zod";
import { compileJson, compileStringify } from "@turboschema/zod"; // also @turboschema/{valibot,arktype,effect,yup}

const Event = z.strictObject({ id: z.uuid(), count: z.int32().min(0) });

export const parseEventJson = compileJson(Event);
export const stringifyEvent = compileStringify(Event);
```

## Tradeoffs

- Fail-fast errors in production — returns the first failing path and reason (`{ path, message }`) instead of collecting every issue. Dev and tests keep full native errors.
- Pure JS closures compile AOT; capturing closures fall back safely — closed pure predicates, transforms, and 0-arg dynamic defaults/fallbacks in Valibot (`v.custom`, `v.check`, `v.forward`, `v.transform`, `v.fallback`, `v.optional`/`v.nullish`/`v.nullable` defaults) and Zod (`.refine`, `z.custom`, 1-arg `.transform`, 0-arg `.catch`) plus allowlisted native builtins compile ahead-of-time. Closures capturing external module state, function-valued error callbacks, `superRefine`/`rawCheck`, or multi-arg context callbacks fall back cleanly to the native library in auto mode (or fail the build with `onUnsupported: "error"`).
- Static schemas only — schemas must be statically evaluable at build time.
- No runtime reflection — run OpenAPI / JSON Schema generation against the original schema at build time.

## Packages

| Package | Role |
| --- | --- |
| `@turboschema/vite` | Drop-in Vite plugin (`apply: "build"` by default; batteries included for all 6 libraries) |
| `@turboschema/esbuild` | Drop-in esbuild plugin (batteries included for all 6 libraries) |
| `@turboschema/bun` | Drop-in `Bun.build` plugin (batteries included for all 6 libraries) |
| `@turboschema/aws` | AWS Lambda proxy handler for a compiled JSON parser (API Gateway, Function URL, ALB) |
| `@turboschema/vercel` | Vercel Functions (Node / Fluid) and Edge Functions handler for a compiled JSON parser |
| `@turboschema/rollup` | Drop-in Rollup / Rolldown plugin (batteries included for all 6 libraries) |
| `@turboschema/zod` | Zod v4 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/valibot` | Valibot v1 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/arktype` | ArkType v3 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/effect` | Effect Schema v3 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/yup` | Yup v1 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/typia` | Zero-`ts-patch` TypeScript-type & `typia.tags.*` compiler |
| `@turboschema/{ir,codegen,runtime,transform}` | Shared compiler internals (zero dep on any schema library) |

## AWS Lambda

A handler file can construct `@aws-sdk/*`, `aws-sdk`, or `@aws-lambda-powertools/*` clients and still compile. `@turboschema/aws` adapts API Gateway, Function URL, and ALB events:

```ts
import * as z from "zod";
import { compileJson } from "@turboschema/zod";
import { lambdaJson } from "@turboschema/aws";

const Event = z.strictObject({ key: z.string().min(1), bytes: z.int32().min(0) });

export const handler = lambdaJson(compileJson(Event), (event) => ({ key: event.key }));
```

## Vercel

Vercel Functions (Node.js and Fluid compute) are the Lambda equivalent. Vercel Edge Functions use the same Fetch handler on an isolate. A route file can import `next/server` or `@vercel/functions` and still compile. `@turboschema/vercel` reads the request body with a compiled JSON parser:

```ts
import * as z from "zod";
import { compileJson } from "@turboschema/zod";
import { vercelJson } from "@turboschema/vercel";

const Event = z.strictObject({ key: z.string().min(1), bytes: z.int32().min(0) });

export const POST = vercelJson(compileJson(Event), (event) => ({ key: event.key }));
```

## Development

```bash
bun install
bun run check          # TypeScript typecheck
bun run lint           # semguard architectural rules
bun run specs          # formal model checks with pinned Spock 0.15.0
bun test               # unit, oracle, AST fuzzer, auto-mode & bundler E2E tests
bun run bench:workerd  # native workerd benchmark across all 6 frontends
```
