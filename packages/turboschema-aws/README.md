# @turboschema/aws

AWS Lambda proxy handlers for a turboschema compiled JSON parser. Works with API Gateway REST (payload 1.0), HTTP API and Function URLs (payload 2.0), and Application Load Balancer events.

Schemas that live in the same module as an AWS SDK client still compile. The build-time evaluator stubs `@aws-sdk/*`, `aws-sdk`, `@aws-lambda-powertools/*`, and `aws-lambda` instead of loading them.

```bash
bun add @turboschema/aws
bun add -D @turboschema/esbuild
```

```ts
import * as z from "zod";
import { compileJson } from "@turboschema/zod";
import { lambdaJson, lambdaResult } from "@turboschema/aws";

const Event = z.strictObject({
  key: z.string().min(1),
  bytes: z.int32().min(0),
});

export const handler = lambdaJson(compileJson(Event), (event) => {
  if (event.bytes === 0) return lambdaResult(400, { path: "$.bytes", message: "empty object" });
  return { key: event.key };
});
```

Invalid JSON or a schema mismatch returns `400` with `{ path, message }`. A callback that returns `undefined` becomes `204`. Any other return value is `200` JSON.
