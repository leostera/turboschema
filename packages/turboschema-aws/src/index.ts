/**
 * AWS Lambda proxy handlers for a compiled JSON parser.
 *
 * API Gateway REST (payload 1.0), HTTP API / Function URLs (payload 2.0), and
 * ALB all deliver the request body as a string plus `isBase64Encoded`.
 */

import type { CompiledJsonParser, ParseResult } from "@turboschema/runtime";

const RESULT = Symbol.for("turboschema.lambdaResult");

export interface LambdaBodyEvent {
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
}

export interface LambdaProxyResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

interface BrandedLambdaResult extends LambdaProxyResult {
  readonly [RESULT]: true;
}

export function lambdaResult(
  statusCode: number,
  value: unknown,
  headers?: Readonly<Record<string, string>>,
): LambdaProxyResult {
  const result: BrandedLambdaResult = {
    [RESULT]: true,
    statusCode,
    headers: {
      "content-type": "application/json",
      ...(headers ?? {}),
    },
    body: encodeJson(value),
  };
  return result;
}

function isBrandedResult(value: unknown): value is BrandedLambdaResult {
  return typeof value === "object" && value !== null && RESULT in value && value[RESULT] === true;
}

function encodeJson(value: unknown): string {
  const body = JSON.stringify(value);
  return body === undefined ? "null" : body;
}

function jsonResult(statusCode: number, value: unknown): LambdaProxyResult {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: encodeJson(value),
  };
}

function decodeLambdaBody(
  event: LambdaBodyEvent,
): { readonly ok: true; readonly json: string } | { readonly ok: false; readonly message: string } {
  if (event.body == null || event.body === "") {
    return { ok: false, message: "missing body" };
  }
  if (!event.isBase64Encoded) return { ok: true, json: event.body };
  try {
    const binary = atob(event.body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { ok: true, json: new TextDecoder().decode(bytes) };
  } catch {
    return { ok: false, message: "invalid base64 body" };
  }
}

/** Decode a Lambda proxy body and run a compiled JSON parser. Does not throw. */
export function parseLambdaJson<T>(parser: CompiledJsonParser<T>, event: LambdaBodyEvent): ParseResult<T> {
  const decoded = decodeLambdaBody(event);
  if (!decoded.ok) return { ok: false, path: "$", message: decoded.message };
  return parser.safeParse(decoded.json);
}

/**
 * Lambda handler: 400 `{ path, message }` when the body is missing or invalid,
 * 204 when the callback returns undefined, otherwise 200 JSON.
 * Return {@link lambdaResult} for any other status.
 */
export function lambdaJson<T, TEvent extends LambdaBodyEvent, R>(
  parser: CompiledJsonParser<T>,
  handle: (value: T, event: TEvent) => R | Promise<R>,
): (event: TEvent) => Promise<LambdaProxyResult> {
  return async (event) => {
    const parsed = parseLambdaJson(parser, event);
    if (!parsed.ok) return jsonResult(400, { path: parsed.path, message: parsed.message });
    const result = await handle(parsed.value, event);
    if (isBrandedResult(result)) {
      return { statusCode: result.statusCode, headers: result.headers, body: result.body };
    }
    if (result === undefined) return { statusCode: 204, headers: {}, body: "" };
    return jsonResult(200, result);
  };
}
