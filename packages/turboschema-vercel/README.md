# @turboschema/vercel

Fetch handlers for a turboschema compiled JSON parser.

| Platform | What it corresponds to | Export |
| --- | --- | --- |
| Vercel Functions (Node.js and Fluid compute) | AWS Lambda | `vercelFunction` / `vercelJson` |
| Vercel Edge Functions | edge isolate (Workers-style `Request`) | `vercelEdge` / `vercelJson` |

Both runtimes use the same `Request` → `Response` signature. `vercelFunction` and `vercelEdge` are the same function, named so the platform is obvious at the call site.

A route file can import `next/server`, `next/headers`, `next/cache`, `next/navigation`, `next/og`, or `@vercel/functions`, `@vercel/edge`, `@vercel/oidc`, `@vercel/kv`, `@vercel/postgres`, `@vercel/blob`, `@vercel/og` and still compile. Those imports are stubbed while the schema is evaluated. Calling them at module scope fails the build.

```bash
bun add @turboschema/vercel
bun add -D @turboschema/esbuild
```

```ts
import * as z from "zod";
import { compileJson } from "@turboschema/zod";
import { vercelFunction } from "@turboschema/vercel";

const Event = z.strictObject({
  key: z.string().min(1),
  bytes: z.int32().min(0),
});

export const POST = vercelFunction(compileJson(Event), (event) => ({ key: event.key }));
```

On the edge runtime, use `vercelEdge` the same way. Invalid JSON or a schema mismatch returns `400` with `{ path, message }`. A callback that returns `undefined` becomes `204`. Return a `Response` to set another status.
