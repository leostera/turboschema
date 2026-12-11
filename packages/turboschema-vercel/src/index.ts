/**
 * Fetch handlers for Vercel Functions and Vercel Edge Functions.
 *
 * Vercel Functions (Node.js and Fluid compute) are the Lambda equivalent.
 * Edge Functions use this same Request → Response signature on an isolate.
 */

import type { CompiledJsonParser, ParseResult } from "@turboschema/runtime";

/** Read a Request body and run a compiled JSON parser. Does not throw. */
export async function parseRequestJson<T>(
  parser: CompiledJsonParser<T>,
  request: Request,
): Promise<ParseResult<T>> {
  const raw = await request.text();
  if (raw === "") return { ok: false, path: "$", message: "missing body" };
  return parser.safeParse(raw);
}

/**
 * Vercel route handler: 400 `{ path, message }` when the body is missing or invalid,
 * 204 when the callback returns undefined, otherwise 200 JSON.
 * Return a `Response` to choose the status yourself.
 *
 * Use it for Vercel Functions (Node / Fluid) and for Vercel Edge Functions.
 */
export function vercelJson<T, R>(
  parser: CompiledJsonParser<T>,
  handle: (value: T, request: Request) => R | Response | Promise<R | Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const parsed = await parseRequestJson(parser, request);
    if (!parsed.ok) {
      return Response.json({ path: parsed.path, message: parsed.message }, { status: 400 });
    }
    const result = await handle(parsed.value, request);
    if (result instanceof Response) return result;
    if (result === undefined) return new Response(null, { status: 204 });
    return Response.json(result);
  };
}

/** Vercel Functions on Node.js and Fluid compute. Same handler as {@link vercelJson}. */
export const vercelFunction = vercelJson;

/** Vercel Edge Functions. Same handler as {@link vercelJson}. */
export const vercelEdge = vercelJson;
