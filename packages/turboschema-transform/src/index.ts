/**
 * Shared TypeScript AST transform and build-time schema evaluator for zod-opt plugins.
 *
 * Strategy:
 *  1. Parse source file with TypeScript's parser to find compile / compileJson /
 *     compileStringify calls imported from "@turboschema/zod" (or configured packageName),
 *     respecting lexical shadowing.
 *  2. For each call site, compute the minimal transitive AST dependency slice needed
 *     to evaluate the schema argument — so files importing `cloudflare:workers`,
 *     DurableObject classes, AWS Lambda SDK clients, or Vercel / Next.js platform
 *     imports never fail during build-time evaluation.
 *  3. Bundle the tiny slice via esbuild to a temp .mjs file and dynamically import it
 *     in Node/Bun to obtain the live Zod v4 schema object.
 *  4. Compile the schema via compileSchemaToCode() into a zero-eval, zero-zod module.
 *  5. Rewrite the call site to import the compiled virtual module, and prune any
 *     now-unreferenced non-exported schema imports / local consts / helpers so bundlers
 *     tree-shake `zod` 100% out of the production bundle.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  compileIRToCode,
  resolveCodegenOptimize,
  type CodegenOptimizeOptions,
  type CompileTarget,
  type InlineLevel,
  type OptimizePreset,
  type ParserResultStyle,
  type SharedVirtualModule,
} from "@turboschema/codegen";

export type { CodegenOptimizeOptions, InlineLevel, OptimizePreset };
import { TurboSchemaCompileError, type ClosureAnalyzer, type CompiledIR } from "@turboschema/ir";
import { analyzeClosure } from "./closure-analyzer.js";

export { analyzeClosure };
import {
  applyTextEdits,
  collectBindingNames,
  collectBlockDeclaredNames,
  collectRemainingRefOwners,
  collectSchemaImportBindings,
  extendLexicalScope,
  isExecutionCall,
  isPureSchemaExpr,
  pickLocalVarPrefix,
  type TextEdit,
} from "./ast-helpers.js";

export interface ExtractOptions {
  readonly side?: "decode" | "type";
  readonly onExcessProperty?: "ignore" | "error" | "preserve";
  readonly analyzeClosure?: ClosureAnalyzer;
}

export interface SchemaFrontend {
  readonly name: string;
  readonly packageNames: ReadonlyArray<string>;
  readonly schemaImportSpecifiers: ReadonlyArray<string>;
  readonly defaultRuntimeSpecifier: string;
  match(schema: unknown): boolean;
  extract(schema: unknown, options?: ExtractOptions): CompiledIR;
  /** Optional input-only extractor for type-guard methods that skip morphs (e.g. ArkType `.allows()`). */
  extractAllows?(schema: unknown): CompiledIR;
  /** Optional cast-only extractor (e.g. Yup `.cast()`). */
  extractCast?(schema: unknown): CompiledIR;
}

export type UnsupportedBehavior = "fallback" | "warn" | "error";
export type BuiltinFrontendId = "zod" | "valibot" | "arktype" | "effect" | "yup" | "typia";

export interface TurboSchemaTransformOptions extends CodegenOptimizeOptions {
  /** Schema frontends to activate by name (e.g. ["valibot"]) or adapter object (default: auto-loads on demand). */
  readonly frontends?: ReadonlyArray<SchemaFrontend | BuiltinFrontendId>;
  /**
   * Automatically optimize native Zod (`schema.parse(x)`, `schema.safeParse(x)`) and
   * Valibot (`v.parse(schema, x)`, `v.safeParse(schema, x)`, `v.is(schema, x)`) calls
   * with zero changes to app code (default: true).
   */
  readonly auto?: boolean;
  /**
   * How auto-mode handles uncompilable schemas (e.g. `.refine()`, `v.check()`, dynamic closures):
   * - "fallback" (default): leave that call on the native library
   * - "warn": log a warning and leave that call on the native library
   * - "error": fail the build with TurboSchemaCompileError
   * Explicit `compile()` / `compileJson()` / `compileStringify()` macro calls always fail loudly.
   */
  readonly onUnsupported?: UnsupportedBehavior;
  /** Override package name to intercept macro imports from. */
  readonly packageName?: string;
  /** Runtime helper import specifier emitted in compiled modules. */
  readonly runtimeSpecifier?: string;
  /** Virtual module prefix for generated compiled modules (default: "virtual:turboschema/"). */
  readonly virtualPrefix?: string;
  /** Optional custom esbuild alias map. */
  readonly alias?: Record<string, string>;
}

/** Alias retained for zod-opt ergonomics. */
export type ZodOptTransformOptions = TurboSchemaTransformOptions;

const BUILTIN_FRONTEND_LOADERS: ReadonlyArray<{
  readonly id: "zod" | "valibot" | "arktype" | "effect" | "yup";
  readonly packageNames: ReadonlyArray<string>;
  readonly autoTriggers: ReadonlyArray<string>;
  readonly load: () => Promise<SchemaFrontend | null>;
}> = [
  {
    id: "zod",
    packageNames: ["@turboschema/zod", "turboschema/zod"],
    autoTriggers: ["zod", ".parse(", ".safeParse("],
    async load() {
      try {
        const mod = await import("@turboschema/zod/extractor");
        return mod.zodFrontend;
      } catch {
        return null;
      }
    },
  },
  {
    id: "valibot",
    packageNames: ["@turboschema/valibot", "turboschema/valibot"],
    autoTriggers: ["valibot"],
    async load() {
      try {
        const mod = await import("@turboschema/valibot/extractor");
        return mod.valibotFrontend;
      } catch {
        return null;
      }
    },
  },
  {
    id: "arktype",
    packageNames: ["@turboschema/arktype", "turboschema/arktype"],
    autoTriggers: ["arktype", ".assert(", ".allows("],
    async load() {
      try {
        const mod = await import("@turboschema/arktype/extractor");
        return mod.arktypeFrontend;
      } catch {
        return null;
      }
    },
  },
  {
    id: "effect",
    packageNames: ["@turboschema/effect", "turboschema/effect"],
    autoTriggers: ["effect"],
    async load() {
      try {
        const mod = await import("@turboschema/effect/extractor");
        return mod.effectFrontend;
      } catch {
        return null;
      }
    },
  },
  {
    id: "yup",
    packageNames: ["@turboschema/yup", "turboschema/yup"],
    autoTriggers: ["yup", ".validateSync(", ".isValidSync(", ".cast("],
    async load() {
      try {
        const mod = await import("@turboschema/yup/extractor");
        return mod.yupFrontend;
      } catch {
        return null;
      }
    },
  },
];

const installedPkgCache = new Map<string, boolean>();

function isPackageInstalled(pkgName: string, fromDir: string): boolean {
  const key = `${fromDir}\0${pkgName}`;
  const cached = installedPkgCache.get(key);
  if (cached !== undefined) return cached;

  let cur = resolve(fromDir);
  while (true) {
    if (existsSync(join(cur, "node_modules", pkgName, "package.json"))) {
      installedPkgCache.set(key, true);
      return true;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const cwdFound = existsSync(join(process.cwd(), "node_modules", pkgName, "package.json"));
  installedPkgCache.set(key, cwdFound);
  return cwdFound;
}

async function resolveActiveFrontends(
  sourceText: string,
  filePath: string,
  options: TurboSchemaTransformOptions,
): Promise<{ frontends: SchemaFrontend[]; allowTypia: boolean }> {
  if (options.frontends && options.frontends.length > 0) {
    const resolved: SchemaFrontend[] = [];
    const loaderIds: Array<"zod" | "valibot" | "arktype" | "effect" | "yup"> = [];
    let allowTypia = false;
    for (const item of options.frontends) {
      if (typeof item === "string") {
        if (item === "typia") {
          allowTypia = true;
        } else {
          loaderIds.push(item);
        }
      } else {
        resolved.push(item);
      }
    }
    if (loaderIds.length > 0) {
      const loaders = BUILTIN_FRONTEND_LOADERS.filter((e) => loaderIds.includes(e.id));
      const loaded = await Promise.all(loaders.map((e) => e.load()));
      for (const f of loaded) {
        if (f !== null) resolved.push(f);
      }
    }
    return { frontends: resolved, allowTypia };
  }

  const auto = options.auto ?? true;
  const fileDir = dirname(resolve(filePath));
  const matchedLoaders = BUILTIN_FRONTEND_LOADERS.filter((entry) => {
    if (entry.packageNames.some((pkg) => sourceText.includes(pkg) || options.packageName === pkg)) {
      return true;
    }
    if (!auto) return false;
    if (entry.autoTriggers.some((tok) => sourceText.includes(tok))) {
      return true;
    }
    // Cross-file ArkType schemas can be invoked directly as `Schema(x)` without
    // importing `arktype` in the caller file; only enable that heuristic when
    // `arktype` is actually installed in the project's node_modules.
    if (
      entry.id === "arktype" &&
      (sourceText.includes("./") || sourceText.includes("../")) &&
      isPackageInstalled("arktype", fileDir)
    ) {
      return true;
    }
    return false;
  });
  if (matchedLoaders.length === 0) return { frontends: [], allowTypia: true };
  const loaded = await Promise.all(matchedLoaders.map((entry) => entry.load()));
  return {
    frontends: loaded.filter((f): f is SchemaFrontend => f !== null),
    allowTypia: true,
  };
}

export interface CompiledVirtualModule {
  readonly id: string;
  readonly code: string;
}

export interface TransformFileResult {
  readonly code: string;
  readonly virtualModules: ReadonlyArray<CompiledVirtualModule>;
}

const MACRO_TARGETS: Record<string, CompileTarget> = {
  compile: "parser",
  compileJson: "json",
  compileStringify: "stringify",
};

interface MacroBinding {
  readonly localName: string;
  readonly target: CompileTarget;
  readonly packageName: string;
}

interface MacroCallSite {
  readonly callNode: ts.CallExpression;
  readonly argNode: ts.Expression;
  readonly target: CompileTarget;
  readonly packageName: string;
}

function findMacroImports(
  sf: ts.SourceFile,
  packageNames: ReadonlySet<string>,
): {
  named: Map<string, MacroBinding>;
  namespaces: Map<string, string>;
  importDecls: Set<ts.ImportDeclaration>;
} {
  const named = new Map<string, MacroBinding>();
  const namespaces = new Map<string, string>();
  const importDecls = new Set<ts.ImportDeclaration>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const pkg = stmt.moduleSpecifier.text;
    if (!packageNames.has(pkg)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      let matched = false;
      for (const spec of clause.namedBindings.elements) {
        if (spec.isTypeOnly) continue;
        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
        const target = MACRO_TARGETS[importedName];
        if (target) {
          named.set(spec.name.text, { localName: spec.name.text, target, packageName: pkg });
          matched = true;
        }
      }
      if (matched) importDecls.add(stmt);
    } else if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      namespaces.set(clause.namedBindings.name.text, pkg);
      importDecls.add(stmt);
    }
  }

  return { named, namespaces, importDecls };
}

function findMacroCalls(
  sf: ts.SourceFile,
  named: Map<string, MacroBinding>,
  namespaces: Map<string, string>,
): MacroCallSite[] {
  const calls: MacroCallSite[] = [];

  function walk(node: ts.Node, shadowed: ReadonlySet<string>): void {
    if (ts.isCallExpression(node) && !ts.isOptionalChain(node) && node.arguments.length >= 1) {
      const expr = node.expression;
      let target: CompileTarget | undefined;
      let pkg: string | undefined;
      if (ts.isIdentifier(expr) && !shadowed.has(expr.text)) {
        const b = named.get(expr.text);
        target = b?.target;
        pkg = b?.packageName;
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        !expr.questionDotToken &&
        ts.isIdentifier(expr.expression) &&
        !shadowed.has(expr.expression.text)
      ) {
        const nsPkg = namespaces.get(expr.expression.text);
        if (nsPkg !== undefined) {
          target = MACRO_TARGETS[expr.name.text];
          pkg = nsPkg;
        }
      }
      const firstArg = node.arguments[0];
      if (target && pkg && firstArg) {
        const argRefs = collectReferencedIdentifiers(firstArg);
        let anyShadowed = false;
        for (const r of argRefs) {
          if (shadowed.has(r)) {
            anyShadowed = true;
            break;
          }
        }
        if (!anyShadowed) {
          calls.push({
            callNode: node,
            argNode: firstArg,
            target,
            packageName: pkg,
          });
          return;
        }
      }
    }

    const nextShadowed = extendLexicalScope(node, shadowed, sf);
    ts.forEachChild(node, (child) => walk(child, nextShadowed));
  }

  walk(sf, new Set<string>());
  return calls;
}

/**
 * Collects free identifier names referenced as values inside a node (ignoring property access
 * right-hand names, type positions, and lexically scoped local parameter/variable names).
 */
function collectReferencedIdentifiers(root: ts.Node): Set<string> {
  const refs = new Set<string>();

  function walk(node: ts.Node, scope: ReadonlySet<string>): void {
    if (ts.isTypeNode(node)) return;

    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if (
        parent &&
        ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isBindingElement(parent) && parent.propertyName === node) ||
          (ts.isImportSpecifier(parent) && parent.propertyName === node) ||
          (ts.isTypeReferenceNode(parent) && parent.typeName === node))
      ) {
        return;
      }
      if (!scope.has(node.text)) {
        refs.add(node.text);
      }
      return;
    }

    if (ts.isVariableDeclaration(node)) {
      // Only traverse the initializer (not the binding pattern LHS!)
      if (node.initializer) walk(node.initializer, scope);
      return;
    }

    const nextScope = extendLexicalScope(node, scope);
    ts.forEachChild(node, (child) => walk(child, nextScope));
  }

  walk(root, new Set<string>());
  return refs;
}

interface TopLevelBinding {
  readonly name: string;
  readonly stmt: ts.Statement;
  readonly declNode: ts.Node;
  readonly exported: boolean;
}

function indexTopLevelBindings(sf: ts.SourceFile): Map<string, TopLevelBinding> {
  const map = new Map<string, TopLevelBinding>();

  function hasExportModifier(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false;
    return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  }

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
      const clause = stmt.importClause;
      if (clause.name) {
        map.set(clause.name.text, { name: clause.name.text, stmt, declNode: clause, exported: false });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          const n = clause.namedBindings.name.text;
          map.set(n, { name: n, stmt, declNode: clause.namedBindings, exported: false });
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) {
              map.set(el.name.text, { name: el.name.text, stmt, declNode: el, exported: false });
            }
          }
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        const names = new Set<string>();
        collectBindingNames(decl.name, names);
        for (const name of names) {
          map.set(name, { name, stmt, declNode: decl, exported });
        }
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      map.set(stmt.name.text, {
        name: stmt.name.text,
        stmt,
        declNode: stmt,
        exported: hasExportModifier(stmt),
      });
    }
  }

  return map;
}

/**
 * Extracts a minimal self-contained TypeScript slice that evaluates `argNode`,
 * excluding unrelated Durable Object classes or runtime imports like `cloudflare:workers`,
 * `@aws-sdk/*`, and `next/server`.
 */
function buildEvaluationSlice(
  sf: ts.SourceFile,
  sourceText: string,
  argNode: ts.Expression,
  bindings: Map<string, TopLevelBinding>,
): { sliceCode: string; usedTopLevelNames: Set<string> } {
  const neededStmts = new Set<ts.Statement>();
  const neededDeclsByStmt = new Map<ts.VariableStatement, Set<ts.VariableDeclaration>>();
  const usedTopLevelNames = new Set<string>();
  const worklist = Array.from(collectReferencedIdentifiers(argNode));
  const visited = new Set<string>();

  while (worklist.length > 0) {
    const name = worklist.pop();
    if (name === undefined) break;
    if (visited.has(name)) continue;
    visited.add(name);

    const binding = bindings.get(name);
    if (!binding) continue;

    usedTopLevelNames.add(name);
    if (
      ts.isVariableStatement(binding.stmt) &&
      ts.isVariableDeclaration(binding.declNode) &&
      binding.stmt.declarationList.declarations.length > 1
    ) {
      let declSet = neededDeclsByStmt.get(binding.stmt);
      if (!declSet) {
        declSet = new Set<ts.VariableDeclaration>();
        neededDeclsByStmt.set(binding.stmt, declSet);
      }
      if (!declSet.has(binding.declNode)) {
        declSet.add(binding.declNode);
        neededStmts.add(binding.stmt);
        for (const dep of collectReferencedIdentifiers(binding.declNode)) {
          if (!visited.has(dep)) worklist.push(dep);
        }
      }
    } else if (!neededStmts.has(binding.stmt)) {
      neededStmts.add(binding.stmt);
      if (!ts.isImportDeclaration(binding.stmt)) {
        for (const dep of collectReferencedIdentifiers(binding.stmt)) {
          if (!visited.has(dep)) worklist.push(dep);
        }
      }
    }
  }

  // Emit statements in original source order, stripping `export` modifiers to keep slice clean
  const lines: string[] = [];
  for (const stmt of sf.statements) {
    if (!neededStmts.has(stmt)) continue;
    if (ts.isVariableStatement(stmt)) {
      const partialDecls = neededDeclsByStmt.get(stmt);
      if (partialDecls && partialDecls.size < stmt.declarationList.declarations.length) {
        const kw =
          (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
            ? "const"
            : (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0
              ? "let"
              : "var";
        for (const decl of stmt.declarationList.declarations) {
          if (!partialDecls.has(decl)) continue;
          lines.push(`${kw} ${sourceText.slice(decl.getStart(sf), decl.getEnd())};`);
        }
        continue;
      }
    }
    let text = sourceText.slice(stmt.getStart(sf), stmt.getEnd());
    if (!ts.isImportDeclaration(stmt)) {
      text = text.replace(/^export\s+(?:default\s+)?/, "");
    }
    lines.push(text);
  }

  const argText = sourceText.slice(argNode.getStart(sf), argNode.getEnd());
  lines.push(`export default (${argText});`);

  return { sliceCode: lines.join("\n"), usedTopLevelNames };
}

let evalSeq = 0;

/**
 * Evaluates a TypeScript schema slice using esbuild + native dynamic import().
 */
const CLOUDFLARE_STUB_CONTENTS = [
  "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "export class RpcTarget {}",
  "export class RpcStub {}",
  "export class WorkflowStep {}",
  "export const env = {};",
  "export function waitUntil() {}",
  "export function withEnv(_e, fn) { return fn(); }",
  "export function withExports(_e, fn) { return fn(); }",
  "export default {};",
].join("\n");

function onResolveCloudflareStub(args: { path: string }): { path: string; namespace: string } {
  return { path: args.path, namespace: "turboschema-cf-stub" };
}

function onLoadCloudflareStub(): { contents: string; loader: "js" } {
  return { contents: CLOUDFLARE_STUB_CONTENTS, loader: "js" };
}

const CLOUDFLARE_STUB_PLUGIN = {
  name: "turboschema-cloudflare-stub",
  setup(build: {
    onResolve: (
      opts: { filter: RegExp },
      cb: (args: { path: string }) => { path: string; namespace: string },
    ) => void;
    onLoad: (
      opts: { filter: RegExp; namespace: string },
      cb: () => { contents: string; loader: "js" },
    ) => void;
  }) {
    build.onResolve({ filter: /^cloudflare:/ }, onResolveCloudflareStub);
    build.onLoad({ filter: /.*/, namespace: "turboschema-cf-stub" }, onLoadCloudflareStub);
  },
};

/**
 * Specifiers that show up beside a Lambda or Vercel handler and must not be
 * executed while the schema slice is imported. Constructors succeed so
 * `new S3Client({})` or `new NextRequest(url)` at module scope is inert;
 * calling one still fails the build.
 *
 * Vercel Functions (Node.js and Fluid) are the Lambda equivalent. Vercel Edge
 * Functions share the Fetch handler and the same platform imports.
 */
const PLATFORM_STUB_FILTER =
  /^(?:@aws-sdk\/|aws-sdk(?:$|\/)|@aws-lambda-powertools\/|aws-lambda(?:$|\/)|@vercel\/(?:functions|edge|oidc|kv|postgres|blob|og)(?:$|\/)|next\/(?:server|headers|cache|navigation|og)(?:$|\/))/;

interface PlatformImportShape {
  readonly exportNames: ReadonlyArray<string>;
  readonly hasDefault: boolean;
}

function collectPlatformImportShape(source: string, specifier: string): PlatformImportShape {
  const sf = ts.createSourceFile("platform-importer.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const exportNames = new Set<string>();
  let hasDefault = false;
  const namespaceAliases = new Set<string>();

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === specifier
    ) {
      const clause = stmt.importClause;
      if (!clause) continue;
      if (clause.name) hasDefault = true;
      const named = clause.namedBindings;
      if (!named) continue;
      if (ts.isNamespaceImport(named)) {
        namespaceAliases.add(named.name.text);
        continue;
      }
      for (const el of named.elements) {
        exportNames.add((el.propertyName ?? el.name).text);
      }
      continue;
    }
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === specifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        exportNames.add((el.propertyName ?? el.name).text);
      }
    }
  }

  if (namespaceAliases.size > 0) {
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        namespaceAliases.has(node.expression.text)
      ) {
        exportNames.add(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { exportNames: [...exportNames], hasDefault };
}

function renderPlatformStub(specifier: string, shape: PlatformImportShape): string {
  const names = shape.exportNames.filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name));
  const lines = [
    "function __turboschemaPlatformStub() {",
    `  if (!new.target) throw new Error("[turboschema] called a platform import while evaluating a schema (" + ${JSON.stringify(specifier)} + ")");`,
    "  return new Proxy(this, {",
    "    get(target, prop, receiver) {",
    "      if (prop === \"then\" || typeof prop === \"symbol\") return Reflect.get(target, prop, receiver);",
    "      return __turboschemaPlatformStub;",
    "    },",
    "  });",
    "}",
    ...names.map((name) => `export const ${name} = __turboschemaPlatformStub;`),
  ];
  if (shape.hasDefault || names.length === 0) {
    lines.push("export default __turboschemaPlatformStub;");
  }
  return lines.join("\n");
}

function loadPlatformStub(args: {
  readonly path: string;
  readonly pluginData?: { readonly importer?: string };
}): { contents: string; loader: "js" } {
  const importer = args.pluginData?.importer;
  const shape =
    importer && !importer.includes("\0") && existsSync(importer)
      ? collectPlatformImportShape(readFileSync(importer, "utf8"), args.path)
      : { exportNames: [], hasDefault: true };
  return { contents: renderPlatformStub(args.path, shape), loader: "js" };
}

const PLATFORM_STUB_PLUGIN = {
  name: "turboschema-platform-stub",
  setup(build: {
    onResolve: (
      opts: { filter: RegExp },
      cb: (args: { path: string; importer: string }) => {
        path: string;
        namespace: string;
        pluginData: { importer: string };
      },
    ) => void;
    onLoad: (
      opts: { filter: RegExp; namespace: string },
      cb: (args: { path: string; pluginData?: { importer?: string } }) => {
        contents: string;
        loader: "js";
      },
    ) => void;
  }) {
    build.onResolve({ filter: PLATFORM_STUB_FILTER }, (args) => ({
      path: args.path,
      namespace: "turboschema-platform-stub",
      pluginData: { importer: args.importer },
    }));
    build.onLoad({ filter: /.*/, namespace: "turboschema-platform-stub" }, (args) => loadPlatformStub(args));
  },
};

async function evaluateSchemaSlice(
  sliceCode: string,
  sourceFilePath: string,
  alias?: Record<string, string>,
): Promise<unknown> {
  const esbuild = await import("esbuild");
  const resolveDir = dirname(resolve(sourceFilePath));
  const hash = createHash("sha256")
    .update(sourceFilePath)
    .update("\0")
    .update(sliceCode)
    .digest("hex")
    .slice(0, 16);

  const outFile = join(
    tmpdir(),
    `turboschema-eval-${process.pid}-${++evalSeq}-${hash}-${Date.now()}.mjs`,
  );

  try {
    const result = await esbuild.build({
      stdin: {
        contents: sliceCode,
        resolveDir,
        sourcefile: sourceFilePath,
        loader: sourceFilePath.endsWith(".tsx") ? "tsx" : "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      nodePaths: [join(process.cwd(), "node_modules")],
      plugins: [CLOUDFLARE_STUB_PLUGIN, PLATFORM_STUB_PLUGIN],
      write: false,
      ...(alias ? { alias } : {}),
    });

    const js = result.outputFiles[0]?.text;
    if (!js) {
      throw new Error("[zod-opt] esbuild produced empty output while evaluating schema slice");
    }
    await writeFile(outFile, js, "utf8");
    const mod: unknown = await import(pathToFileURL(outFile).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("[zod-opt] evaluated schema slice had no default export");
    }
    return mod.default;
  } finally {
    await rm(outFile, { force: true }).catch(() => {});
  }
}


interface AutoCallSite {
  readonly callNode: ts.CallExpression;
  readonly schemaNode: ts.Expression;
  readonly inputNode?: ts.Expression;
  readonly method: "parse" | "safeParse" | "is" | "apply" | "asserts" | "validateSync" | "isValidSync" | "cast";
  readonly style: "zod" | "valibot" | "arktype" | "effect" | "yup";
  readonly extractOptions?: ExtractOptions;
}

interface ArkErrorCheckSite {
  readonly binaryNode: ts.BinaryExpression;
  readonly rhsNode: ts.Expression;
}

const VALIBOT_AUTO_METHODS: Record<string, "parse" | "safeParse" | "is"> = {
  parse: "parse",
  safeParse: "safeParse",
  is: "is",
};

const ZOD_AUTO_METHODS: Record<string, "parse" | "safeParse"> = {
  parse: "parse",
  safeParse: "safeParse",
};

const ARKTYPE_AUTO_METHODS: Record<string, "parse" | "is"> = {
  assert: "parse",
  allows: "is",
};

const EFFECT_AUTO_METHODS: Record<string, "parse" | "is" | "asserts"> = {
  decodeUnknownSync: "parse",
  decodeSync: "parse",
  is: "is",
  asserts: "asserts",
};

const YUP_AUTO_METHODS: Record<string, "validateSync" | "isValidSync" | "cast"> = {
  validateSync: "validateSync",
  isValidSync: "isValidSync",
  cast: "cast",
};

function parseStaticEffectParseOptions(
  expr: ts.Expression,
): { readonly onExcessProperty?: "ignore" | "error" | "preserve" } | null {
  if (!ts.isObjectLiteralExpression(expr)) return null;
  let onExcessProperty: "ignore" | "error" | "preserve" | undefined;
  for (const prop of expr.properties) {
    if (!ts.isPropertyAssignment(prop)) return null;
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteral(prop.name)
        ? prop.name.text
        : null;
    if (key !== "onExcessProperty") return null;
    if (!ts.isStringLiteral(prop.initializer)) return null;
    const val = prop.initializer.text;
    if (val !== "ignore" && val !== "error" && val !== "preserve") return null;
    onExcessProperty = val;
  }
  return onExcessProperty !== undefined ? { onExcessProperty } : {};
}
const NON_SCHEMA_GLOBALS = new Set<string>([
  "JSON",
  "Date",
  "URL",
  "Number",
  "BigInt",
  "Math",
  "Object",
  "Array",
  "String",
  "RegExp",
  "Promise",
  "Reflect",
  "Intl",
  "console",
  "process",
  "Buffer",
  "globalThis",
  "window",
  "self",
]);

function isZodSpecifier(spec: string): boolean {
  return spec === "zod" || spec.startsWith("zod/");
}

function isValibotSpecifier(spec: string): boolean {
  return spec === "valibot" || spec.startsWith("valibot/");
}

function isArkTypeSpecifier(spec: string): boolean {
  return spec === "arktype" || spec.startsWith("arktype/");
}

function isYupSpecifier(spec: string): boolean {
  return spec === "yup" || spec.startsWith("yup/");
}

const moduleYupCache = new Map<string, boolean>();

const moduleArkTypeCache = new Map<string, boolean>();
function resolveRelativeSourcePath(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.js"),
    join(base, "index.mjs"),
  ];
  if (base.endsWith(".js") || base.endsWith(".mjs")) {
    const stem = base.replace(/\.(?:m?js)$/, "");
    candidates.unshift(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`);
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function moduleMentionsZod(
  filePath: string,
  cache: Map<string, boolean>,
  depth = 0,
): boolean {
  const cached = cache.get(filePath);
  if (cached !== undefined) return cached;
  if (depth > 3) return false;
  // Break cycles pessimistically while walking
  cache.set(filePath, false);
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {

    return false;
  }
  if (/from\s+["']zod(?:\/[^"']*)?["']/.test(text)) {
    cache.set(filePath, true);
    return true;
  }
  // Follow relative re-exports/imports up to depth 3
  const re = /from\s+["'](\.[^"']+)["']/g;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const spec = match[1];
    if (spec) {
      const target = resolveRelativeSourcePath(filePath, spec);
      if (target && moduleMentionsZod(target, cache, depth + 1)) {
        cache.set(filePath, true);
        return true;
      }
    }
    match = re.exec(text);
  }

  return false;
}

function moduleMentionsArkType(filePath: string, depth = 0): boolean {
  const cached = moduleArkTypeCache.get(filePath);
  if (cached !== undefined) return cached;
  if (depth > 3) return false;
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    moduleArkTypeCache.set(filePath, false);
    return false;
  }
  if (/from\s+["']arktype(?:\/[^"']*)?["']/.test(text)) {
    moduleArkTypeCache.set(filePath, true);
    return true;
  }
  const re = /from\s+["'](\.[^"']+)["']/g;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const spec = match[1];
    if (spec) {
      const target = resolveRelativeSourcePath(filePath, spec);
      if (target && moduleMentionsArkType(target, depth + 1)) {
        moduleArkTypeCache.set(filePath, true);
        return true;
      }
    }
    match = re.exec(text);
  }
  moduleArkTypeCache.set(filePath, false);
  return false;
}

function moduleMentionsYup(filePath: string, depth = 0): boolean {
  const cached = moduleYupCache.get(filePath);
  if (cached !== undefined) return cached;
  if (depth > 3) return false;
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    moduleYupCache.set(filePath, false);
    return false;
  }
  if (/from\s+["']yup(?:\/[^"']*)?["']/.test(text)) {
    moduleYupCache.set(filePath, true);
    return true;
  }
  const re = /from\s+["'](\.[^"']+)["']/g;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const spec = match[1];
    if (spec) {
      const target = resolveRelativeSourcePath(filePath, spec);
      if (target && moduleMentionsYup(target, depth + 1)) {
        moduleYupCache.set(filePath, true);
        return true;
      }
    }
    match = re.exec(text);
  }
  moduleYupCache.set(filePath, false);
  return false;
}

function findAutoImports(
  sf: ts.SourceFile,
  filePath: string,
): {
  valibotNamespaces: Set<string>;
  valibotNamedFns: Map<string, "parse" | "safeParse" | "is">;
  valibotImportDecls: Set<ts.ImportDeclaration>;
  effectNamespaces: Set<string>;
  effectNamedFns: Map<string, "parse" | "is" | "asserts">;
  effectImportDecls: Set<ts.ImportDeclaration>;
  zodBindings: Set<string>;
  zodImportDecls: Set<ts.ImportDeclaration>;
  externalZodCandidates: Set<string>;
  arktypeBindings: Set<string>;
  arktypeTypeNames: Set<string>;
  arktypeErrorsNames: Set<string>;
  arktypeNamespaces: Set<string>;
  arktypeImportDecls: Set<ts.ImportDeclaration>;
  externalArkTypeCandidates: Set<string>;
  yupBindings: Set<string>;
  yupImportDecls: Set<ts.ImportDeclaration>;
  externalYupCandidates: Set<string>;
  externalImportDecls: Set<ts.ImportDeclaration>;
} {
  const valibotNamespaces = new Set<string>();
  const valibotNamedFns = new Map<string, "parse" | "safeParse" | "is">();
  const valibotImportDecls = new Set<ts.ImportDeclaration>();
  const effectNamespaces = new Set<string>();
  const effectNamedFns = new Map<string, "parse" | "is" | "asserts">();
  const effectImportDecls = new Set<ts.ImportDeclaration>();
  const zodBindings = new Set<string>();
  const zodImportDecls = new Set<ts.ImportDeclaration>();
  const externalZodCandidates = new Set<string>();
  const arktypeBindings = new Set<string>();
  const arktypeTypeNames = new Set<string>();
  const arktypeErrorsNames = new Set<string>();
  const arktypeNamespaces = new Set<string>();
  const arktypeImportDecls = new Set<ts.ImportDeclaration>();
  const externalArkTypeCandidates = new Set<string>();
  const yupBindings = new Set<string>();
  const yupImportDecls = new Set<ts.ImportDeclaration>();
  const externalYupCandidates = new Set<string>();
  const externalImportDecls = new Set<ts.ImportDeclaration>();
  const moduleZodCache = new Map<string, boolean>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    if (isValibotSpecifier(spec)) {
      valibotImportDecls.add(stmt);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        valibotNamespaces.add(clause.namedBindings.name.text);
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          const fn = VALIBOT_AUTO_METHODS[importedName];
          if (fn) valibotNamedFns.set(el.name.text, fn);
        }
      }
    } else if (spec === "effect/Schema") {
      effectImportDecls.add(stmt);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        effectNamespaces.add(clause.namedBindings.name.text);
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          const fn = EFFECT_AUTO_METHODS[importedName];
          if (fn) effectNamedFns.set(el.name.text, fn);
        }
      }
    } else if (spec === "effect") {
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          if (importedName === "Schema") {
            effectNamespaces.add(el.name.text);
            effectImportDecls.add(stmt);
          }
        }
      }
    } else if (isZodSpecifier(spec)) {
      zodImportDecls.add(stmt);
      if (clause.name) zodBindings.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          zodBindings.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) zodBindings.add(el.name.text);
          }
        }
      }
    } else if (isArkTypeSpecifier(spec)) {
      arktypeImportDecls.add(stmt);
      if (clause.name) {
        arktypeBindings.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          arktypeBindings.add(clause.namedBindings.name.text);
          arktypeNamespaces.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const localName = el.name.text;
            const importedName = el.propertyName ? el.propertyName.text : localName;
            arktypeBindings.add(localName);
            if (importedName === "type") arktypeTypeNames.add(localName);
            if (importedName === "ArkErrors") arktypeErrorsNames.add(localName);
          }
        }
      }
    } else if (isYupSpecifier(spec)) {
      yupImportDecls.add(stmt);
      if (clause.name) yupBindings.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          yupBindings.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) yupBindings.add(el.name.text);
          }
        }
      }
    } else if (spec.startsWith("./") || spec.startsWith("../")) {
      const resolved = resolveRelativeSourcePath(filePath, spec);
      if (resolved) {
        const hasZod = moduleMentionsZod(resolved, moduleZodCache);
        const hasArk = moduleMentionsArkType(resolved);
        const hasYup = moduleMentionsYup(resolved);
        if (hasZod || hasArk || hasYup) {
          externalImportDecls.add(stmt);
          const targets = [
            ...(hasZod ? [externalZodCandidates] : []),
            ...(hasArk ? [externalArkTypeCandidates] : []),
            ...(hasYup ? [externalYupCandidates] : []),
          ];
          for (const set of targets) {
            if (clause.name) set.add(clause.name.text);
            if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                if (!el.isTypeOnly) set.add(el.name.text);
              }
            }
          }
        }
      }
    }
  }

  return {
    valibotNamespaces,
    valibotNamedFns,
    valibotImportDecls,
    effectNamespaces,
    effectNamedFns,
    effectImportDecls,
    zodBindings,
    zodImportDecls,
    externalZodCandidates,
    arktypeBindings,
    arktypeTypeNames,
    arktypeErrorsNames,
    arktypeNamespaces,
    arktypeImportDecls,
    externalArkTypeCandidates,
    yupBindings,
    yupImportDecls,
    externalYupCandidates,
    externalImportDecls,
  };
}

/**
 * Returns true iff `expr` is a call or property-access chain rooted in a known schema root
 * (e.g. `z.string().refine(...)`, `z.string().transform((v) => v)`, `Base.extend(...)`,
 * `type.string`, `type({ a: "string" }).or(...)`).
 * Unlike `isPureSchemaExpr`, this allows arbitrary arguments such as arrow functions so
 * identity branding transforms compile in auto mode and unsupported `.refine()`/`.narrow()`
 * calls are properly surfaced when `onUnsupported: "error"`.
 */
function isSchemaBuilderChain(expr: ts.Expression, roots: ReadonlySet<string>): boolean {
  if (roots.size === 0) return false;
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    return isSchemaBuilderChain(expr.expression, roots);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    let base: ts.Expression = expr.expression;
    while (ts.isPropertyAccessExpression(base)) {
      base = base.expression;
    }
    if (ts.isIdentifier(base)) return roots.has(base.text);
    return isSchemaBuilderChain(base, roots);
  }
  if (!ts.isCallExpression(expr)) return false;
  if (isExecutionCall(expr)) return false;
  let callee: ts.Expression = expr.expression;
  while (ts.isPropertyAccessExpression(callee)) {
    callee = callee.expression;
  }
  if (ts.isIdentifier(callee)) return roots.has(callee.text);
  return isSchemaBuilderChain(callee, roots);
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function collectLocalArkTypeSchemas(
  sf: ts.SourceFile,
  arktypeBindings: ReadonlySet<string>,
  externalArkTypeCandidates: ReadonlySet<string>,
): Set<string> {
  const known = new Set<string>([...arktypeBindings, ...externalArkTypeCandidates]);
  const localSchemas = new Set<string>();

  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer) continue;
        if (!isSchemaBuilderChain(decl.initializer, known)) continue;
        const names = new Set<string>();
        collectBindingNames(decl.name, names);
        for (const name of names) {
          if (!localSchemas.has(name)) {
            localSchemas.add(name);
            known.add(name);
            changed = true;
          }
        }
      }
    }
  }

  return localSchemas;
}

function collectLocalZodSchemas(
  sf: ts.SourceFile,
  zodBindings: ReadonlySet<string>,
  externalZodCandidates: ReadonlySet<string>,
): Set<string> {
  const known = new Set<string>([...zodBindings, ...externalZodCandidates]);
  const schemaRefs = new Set<string>([...externalZodCandidates]);
  const localSchemas = new Set<string>();

  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        if (localSchemas.has(name)) continue;
        const init = unwrapExpr(decl.initializer);
        const isAlias = ts.isIdentifier(init) && schemaRefs.has(init.text);
        if (isAlias || isSchemaBuilderChain(init, known)) {
          localSchemas.add(name);
          known.add(name);
          schemaRefs.add(name);
          changed = true;
        }
      }
    }
  }

  return localSchemas;
}

function isInsideAnySpan(
  sf: ts.SourceFile,
  node: ts.Node,
  spans: ReadonlyArray<{ start: number; end: number }>,
): boolean {
  const start = node.getStart(sf);
  const end = node.getEnd();
  return spans.some((s) => start >= s.start && end <= s.end);
}

function isArkErrorsReference(
  node: ts.Expression,
  autoImports: ReturnType<typeof findAutoImports>,
  shadowed: ReadonlySet<string>,
): boolean {
  if (ts.isIdentifier(node)) {
    return !shadowed.has(node.text) && autoImports.arktypeErrorsNames.has(node.text);
  }
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text === "errors" && ts.isIdentifier(node.expression)) {
      return (
        !shadowed.has(node.expression.text) &&
        autoImports.arktypeTypeNames.has(node.expression.text)
      );
    }
    if (node.name.text === "ArkErrors" && ts.isIdentifier(node.expression)) {
      return (
        !shadowed.has(node.expression.text) &&
        autoImports.arktypeNamespaces.has(node.expression.text)
      );
    }
    if (
      node.name.text === "errors" &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "type" &&
      ts.isIdentifier(node.expression.expression)
    ) {
      return (
        !shadowed.has(node.expression.expression.text) &&
        autoImports.arktypeNamespaces.has(node.expression.expression.text)
      );
    }
  }
  return false;
}

function findAutoCalls(
  sf: ts.SourceFile,
  macroCallSpans: ReadonlyArray<{ start: number; end: number }>,
  autoImports: ReturnType<typeof findAutoImports>,
  localZodSchemas: ReadonlySet<string>,
  localArkTypeSchemas: ReadonlySet<string>,
  localYupSchemas: ReadonlySet<string>,
  hasZodFrontend: boolean,
  hasValibotFrontend: boolean,
  hasArkTypeFrontend: boolean,
  hasEffectFrontend: boolean,
  hasYupFrontend: boolean,
): { calls: AutoCallSite[]; arkErrorChecks: ArkErrorCheckSite[] } {
  const calls: AutoCallSite[] = [];
  const arkErrorChecks: ArkErrorCheckSite[] = [];
  const allZodRoots = new Set<string>([
    ...autoImports.zodBindings,
    ...localZodSchemas,
    ...autoImports.externalZodCandidates,
  ]);
  const allArkTypeRoots = new Set<string>([
    ...autoImports.arktypeBindings,
    ...localArkTypeSchemas,
    ...autoImports.externalArkTypeCandidates,
  ]);
  const allYupRoots = new Set<string>([
    ...autoImports.yupBindings,
    ...localYupSchemas,
    ...autoImports.externalYupCandidates,
  ]);

  function walk(node: ts.Node, shadowed: ReadonlySet<string>): void {
    if (isInsideAnySpan(sf, node, macroCallSpans)) return;

    if (
      hasArkTypeFrontend &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
      isArkErrorsReference(node.right, autoImports, shadowed)
    ) {
      arkErrorChecks.push({ binaryNode: node, rhsNode: node.right });
    }

    if (ts.isCallExpression(node) && !ts.isOptionalChain(node)) {
      const expr = node.expression;

      // 0. Effect Schema auto-calls:
      //    Schema.decodeUnknownSync(S), Schema.decodeSync(S), Schema.is(S), Schema.asserts(S)
      //    (both curried `const fn = Schema.decodeUnknownSync(S)` and immediate `Schema.decodeUnknownSync(S)(x)`).
      if (
        hasEffectFrontend &&
        (node.arguments.length === 1 || node.arguments.length === 2)
      ) {
        const arg0 = node.arguments[0];
        const arg1 = node.arguments[1];
        if (arg0 && !ts.isSpreadElement(arg0) && (!arg1 || !ts.isSpreadElement(arg1))) {
          let method: "parse" | "is" | "asserts" | undefined;
          if (ts.isIdentifier(expr) && !shadowed.has(expr.text)) {
            method = autoImports.effectNamedFns.get(expr.text);
          } else if (
            ts.isPropertyAccessExpression(expr) &&
            ts.isIdentifier(expr.expression) &&
            !shadowed.has(expr.expression.text) &&
            autoImports.effectNamespaces.has(expr.expression.text)
          ) {
            method = EFFECT_AUTO_METHODS[expr.name.text];
          }
          if (method) {
            const hasRuntimeOverrideArgs =
              ts.isCallExpression(node.parent) &&
              node.parent.expression === node &&
              node.parent.arguments.length > 1;
            const parsedOpts = arg1 ? parseStaticEffectParseOptions(arg1) : {};
            if (!hasRuntimeOverrideArgs && parsedOpts !== null) {
              calls.push({
                callNode: node,
                schemaNode: arg0,
                method,
                style: "effect",
                extractOptions: {
                  side: method === "parse" ? "decode" : "type",
                  ...(parsedOpts.onExcessProperty !== undefined
                    ? { onExcessProperty: parsedOpts.onExcessProperty }
                    : {}),
                },
              });
              return;
            }
          }
        }
      }

      // 1. Valibot auto-calls: v.parse(schema, input) / parse(schema, input) (exact 2 non-spread args)
      if (hasValibotFrontend && node.arguments.length === 2) {
        const arg0 = node.arguments[0];
        const arg1 = node.arguments[1];
        if (arg0 && arg1 && !ts.isSpreadElement(arg0) && !ts.isSpreadElement(arg1)) {
          let method: "parse" | "safeParse" | "is" | undefined;
          if (ts.isIdentifier(expr) && !shadowed.has(expr.text)) {
            method = autoImports.valibotNamedFns.get(expr.text);
          } else if (
            ts.isPropertyAccessExpression(expr) &&
            !expr.questionDotToken &&
            ts.isIdentifier(expr.expression) &&
            !shadowed.has(expr.expression.text) &&
            autoImports.valibotNamespaces.has(expr.expression.text)
          ) {
            method = VALIBOT_AUTO_METHODS[expr.name.text];
          }
          if (method) {
            const schemaRefs = collectReferencedIdentifiers(arg0);
            let anyShadowed = false;
            for (const r of schemaRefs) {
              if (shadowed.has(r)) {
                anyShadowed = true;
                break;
              }
            }
            if (!anyShadowed) {
              calls.push({
                callNode: node,
                schemaNode: arg0,
                inputNode: arg1,
                method,
                style: "valibot",
              });
              // Still walk into inputNode to catch nested v.parse(Outer, v.parse(Inner, x))
              walk(arg1, shadowed);
              return;
            }
          }
        }
      }

      // 2. Zod auto-calls: Schema.parse(input) / Schema.safeParse(input) (exact 1 non-spread arg)
      if (
        hasZodFrontend &&
        node.arguments.length === 1 &&
        ts.isPropertyAccessExpression(expr) &&
        !expr.questionDotToken
      ) {
        const inputArg = node.arguments[0];
        const method = ZOD_AUTO_METHODS[expr.name.text];
        if (method && inputArg && !ts.isSpreadElement(inputArg)) {
          const receiver = expr.expression;
          let isCandidate = false;
          if (ts.isIdentifier(receiver)) {
            const name = receiver.text;
            if (
              !shadowed.has(name) &&
              !NON_SCHEMA_GLOBALS.has(name) &&
              (localZodSchemas.has(name) || autoImports.externalZodCandidates.has(name))
            ) {
              isCandidate = true;
            }
          } else if (allZodRoots.size > 0 && isSchemaBuilderChain(receiver, allZodRoots)) {
            const refs = collectReferencedIdentifiers(receiver);
            let anyShadowed = false;
            for (const r of refs) {
              if (shadowed.has(r)) {
                anyShadowed = true;
                break;
              }
            }
            if (!anyShadowed) isCandidate = true;
          }
          if (isCandidate) {
            calls.push({
              callNode: node,
              schemaNode: receiver,
              inputNode: inputArg,
              method,
              style: "zod",
            });
            // Still walk into inputArg to catch nested Outer.parse(Inner.parse(x))
            walk(inputArg, shadowed);
            return;
          }
        }
      }
      // 2b. Yup auto-calls: Schema.validateSync(input) / Schema.isValidSync(input) / Schema.cast(input)
      //    (exact 1 non-spread arg; skips async validate()/isValid() and custom options calls)
      if (
        hasYupFrontend &&
        node.arguments.length === 1 &&
        ts.isPropertyAccessExpression(expr)
      ) {
        const inputArg = node.arguments[0];
        const method = YUP_AUTO_METHODS[expr.name.text];
        if (method && inputArg && !ts.isSpreadElement(inputArg)) {
          const receiver = expr.expression;
          let isCandidate = false;
          if (ts.isIdentifier(receiver)) {
            const name = receiver.text;
            if (
              !shadowed.has(name) &&
              !NON_SCHEMA_GLOBALS.has(name) &&
              (localYupSchemas.has(name) || autoImports.externalYupCandidates.has(name))
            ) {
              isCandidate = true;
            }
          } else if (allYupRoots.size > 0 && isSchemaBuilderChain(receiver, allYupRoots)) {
            const refs = collectReferencedIdentifiers(receiver);
            let anyShadowed = false;
            for (const r of refs) {
              if (shadowed.has(r)) {
                anyShadowed = true;
                break;
              }
            }
            if (!anyShadowed) isCandidate = true;
          }
          if (isCandidate) {
            calls.push({
              callNode: node,
              schemaNode: receiver,
              inputNode: inputArg,
              method,
              style: "yup",
            });
            // Still walk into inputArg to catch nested Outer.validateSync(Inner.cast(x))
            walk(inputArg, shadowed);
            return;
          }
        }
      }

      // 3. ArkType method auto-calls: Schema.assert(input) / Schema.allows(input) (exact 1 non-spread arg)
      if (
        hasArkTypeFrontend &&
        node.arguments.length === 1 &&
        ts.isPropertyAccessExpression(expr)
      ) {
        const inputArg = node.arguments[0];
        const method = ARKTYPE_AUTO_METHODS[expr.name.text];
        if (method && inputArg && !ts.isSpreadElement(inputArg)) {
          const receiver = expr.expression;
          let isCandidate = false;
          if (ts.isIdentifier(receiver)) {
            const name = receiver.text;
            if (
              !shadowed.has(name) &&
              !NON_SCHEMA_GLOBALS.has(name) &&
              !autoImports.arktypeBindings.has(name) &&
              (localArkTypeSchemas.has(name) || autoImports.externalArkTypeCandidates.has(name))
            ) {
              isCandidate = true;
            }
          } else if (allArkTypeRoots.size > 0 && isSchemaBuilderChain(receiver, allArkTypeRoots)) {
            const refs = collectReferencedIdentifiers(receiver);
            let anyShadowed = false;
            for (const r of refs) {
              if (shadowed.has(r)) {
                anyShadowed = true;
                break;
              }
            }
            if (!anyShadowed) isCandidate = true;
          }
          if (isCandidate) {
            calls.push({
              callNode: node,
              schemaNode: receiver,
              inputNode: inputArg,
              method,
              style: "arktype",
            });
            walk(inputArg, shadowed);
            return;
          }
        }
      }

      // 4. ArkType direct invocation auto-calls: Schema(input) or type(...)(input) (exact 1 non-spread arg)
      if (hasArkTypeFrontend && node.arguments.length === 1) {
        const inputArg = node.arguments[0];
        if (inputArg && !ts.isSpreadElement(inputArg)) {
          let isCandidate = false;
          if (ts.isIdentifier(expr)) {
            const name = expr.text;
            if (
              !shadowed.has(name) &&
              !NON_SCHEMA_GLOBALS.has(name) &&
              !autoImports.arktypeBindings.has(name) &&
              (localArkTypeSchemas.has(name) || autoImports.externalArkTypeCandidates.has(name))
            ) {
              isCandidate = true;
            }
          } else if (
            ts.isCallExpression(expr) &&
            allArkTypeRoots.size > 0 &&
            isSchemaBuilderChain(expr, allArkTypeRoots)
          ) {
            const refs = collectReferencedIdentifiers(expr);
            let anyShadowed = false;
            for (const r of refs) {
              if (shadowed.has(r)) {
                anyShadowed = true;
                break;
              }
            }
            if (!anyShadowed) isCandidate = true;
          }
          if (isCandidate) {
            calls.push({
              callNode: node,
              schemaNode: expr,
              inputNode: inputArg,
              method: "apply",
              style: "arktype",
            });
            walk(inputArg, shadowed);
            return;
          }
        }
      }
    }

    const nextShadowed = extendLexicalScope(node, shadowed, sf);
    ts.forEachChild(node, (child) => walk(child, nextShadowed));
  }

  walk(sf, new Set<string>());
  return { calls, arkErrorChecks };
}

interface TypiaOpSpec {
  readonly isFactory: boolean;
  readonly target: CompileTarget;
  readonly objectMode: "loose" | "strict";
  readonly memberProp: "parse" | "is" | "safeParse" | "isParse" | null;
}

const TYPIA_TOP_OPS: Record<string, TypiaOpSpec> = {
  assert: { isFactory: false, target: "parser", objectMode: "loose", memberProp: "parse" },
  is: { isFactory: false, target: "parser", objectMode: "loose", memberProp: "is" },
  validate: { isFactory: false, target: "parser", objectMode: "loose", memberProp: "safeParse" },
  assertEquals: { isFactory: false, target: "parser", objectMode: "strict", memberProp: "parse" },
  equals: { isFactory: false, target: "parser", objectMode: "strict", memberProp: "is" },
  validateEquals: { isFactory: false, target: "parser", objectMode: "strict", memberProp: "safeParse" },
  createAssert: { isFactory: true, target: "parser", objectMode: "loose", memberProp: "parse" },
  createIs: { isFactory: true, target: "parser", objectMode: "loose", memberProp: "is" },
  createValidate: { isFactory: true, target: "parser", objectMode: "loose", memberProp: "safeParse" },
  createAssertEquals: { isFactory: true, target: "parser", objectMode: "strict", memberProp: "parse" },
  createEquals: { isFactory: true, target: "parser", objectMode: "strict", memberProp: "is" },
  createValidateEquals: { isFactory: true, target: "parser", objectMode: "strict", memberProp: "safeParse" },
};

const TYPIA_JSON_OPS: Record<string, TypiaOpSpec> = {
  assertParse: { isFactory: false, target: "json", objectMode: "loose", memberProp: "parse" },
  isParse: { isFactory: false, target: "json", objectMode: "loose", memberProp: "isParse" },
  validateParse: { isFactory: false, target: "json", objectMode: "loose", memberProp: "safeParse" },
  stringify: { isFactory: false, target: "stringify", objectMode: "strict", memberProp: null },
  createAssertParse: { isFactory: true, target: "json", objectMode: "loose", memberProp: "parse" },
  createIsParse: { isFactory: true, target: "json", objectMode: "loose", memberProp: "isParse" },
  createValidateParse: { isFactory: true, target: "json", objectMode: "loose", memberProp: "safeParse" },
  createStringify: { isFactory: true, target: "stringify", objectMode: "strict", memberProp: null },
};

const TYPIA_PACKAGE_SPECIFIERS = new Set<string>([
  "@turboschema/typia",
  "turboschema/typia",
]);

interface TypiaImportInfo {
  readonly namespaces: Set<string>;
  readonly jsonNamespaces: Set<string>;
  readonly namedFns: Map<string, TypiaOpSpec>;
  readonly importDecls: Set<ts.ImportDeclaration>;
}

interface TypiaCallSite {
  readonly callNode: ts.CallExpression;
  readonly spec: TypiaOpSpec;
  readonly inputNode: ts.Expression | null;
}

function hasTypiaTrigger(sourceText: string, autoEnabled: boolean): boolean {
  if (sourceText.includes("@turboschema/typia") || sourceText.includes("turboschema/typia")) {
    return true;
  }
  return autoEnabled && sourceText.includes("typia");
}

function findTypiaImports(sf: ts.SourceFile, autoEnabled: boolean): TypiaImportInfo {
  const namespaces = new Set<string>();
  const jsonNamespaces = new Set<string>();
  const namedFns = new Map<string, TypiaOpSpec>();
  const importDecls = new Set<ts.ImportDeclaration>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const isExplicitPkg = TYPIA_PACKAGE_SPECIFIERS.has(spec);
    const isNativeTypia = autoEnabled && spec === "typia";
    if (!isExplicitPkg && !isNativeTypia) continue;

    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    importDecls.add(stmt);

    if (clause.name) {
      namespaces.add(clause.name.text);
    }
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaces.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          if (importedName === "json") {
            jsonNamespaces.add(el.name.text);
          } else {
            const op = TYPIA_TOP_OPS[importedName];
            if (op) namedFns.set(el.name.text, op);
          }
        }
      }
    }
  }

  return { namespaces, jsonNamespaces, namedFns, importDecls };
}

function matchTypiaCallSpec(
  expr: ts.Expression,
  imports: TypiaImportInfo,
  shadowed: ReadonlySet<string>,
): TypiaOpSpec | undefined {
  if (ts.isIdentifier(expr) && !shadowed.has(expr.text)) {
    return imports.namedFns.get(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    if (ts.isIdentifier(expr.expression) && !shadowed.has(expr.expression.text)) {
      if (imports.namespaces.has(expr.expression.text)) {
        return TYPIA_TOP_OPS[expr.name.text];
      }
      if (imports.jsonNamespaces.has(expr.expression.text)) {
        return TYPIA_JSON_OPS[expr.name.text];
      }
    }
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === "json" &&
      ts.isIdentifier(expr.expression.expression) &&
      !shadowed.has(expr.expression.expression.text) &&
      imports.namespaces.has(expr.expression.expression.text)
    ) {
      return TYPIA_JSON_OPS[expr.name.text];
    }
  }
  return undefined;
}

function findTypiaCalls(
  sf: ts.SourceFile,
  imports: TypiaImportInfo,
  excludedSpans: ReadonlyArray<{ start: number; end: number }>,
): TypiaCallSite[] {
  if (
    imports.namespaces.size === 0 &&
    imports.jsonNamespaces.size === 0 &&
    imports.namedFns.size === 0
  ) {
    return [];
  }

  const calls: TypiaCallSite[] = [];

  function walk(node: ts.Node, shadowed: ReadonlySet<string>): void {
    if (isInsideAnySpan(sf, node, excludedSpans)) return;

    if (ts.isCallExpression(node)) {
      const opSpec = matchTypiaCallSpec(node.expression, imports, shadowed);
      if (opSpec) {
        if (opSpec.isFactory) {
          if (node.arguments.length > 0) {
            throw new TurboSchemaCompileError(
              "$",
              "typia create*() factories with custom arguments (e.g. errorFactory) are not supported",
              "@turboschema/typia",
            );
          }
          calls.push({ callNode: node, spec: opSpec, inputNode: null });
          return;
        }
        if (node.arguments.length > 1) {
          throw new TurboSchemaCompileError(
            "$",
            "typia calls with custom errorFactory argument are not supported",
            "@turboschema/typia",
          );
        }
        const arg0 = node.arguments[0];
        if (arg0 && !ts.isSpreadElement(arg0)) {
          calls.push({ callNode: node, spec: opSpec, inputNode: arg0 });
          walk(arg0, shadowed);
          return;
        }
      }
    }

    let nextShadowed = shadowed;
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const added = new Set<string>(shadowed);
      if (
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
        node.name &&
        node.parent !== sf
      ) {
        added.add(node.name.text);
      }
      for (const param of node.parameters) collectBindingNames(param.name, added);
      nextShadowed = added;
    } else if (ts.isBlock(node)) {
      const added = new Set<string>(shadowed);
      collectBlockDeclaredNames(node.statements, added);
      nextShadowed = added;
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const added = new Set<string>(shadowed);
      collectBindingNames(node.variableDeclaration.name, added);
      nextShadowed = added;
    } else if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      const added = new Set<string>(shadowed);
      for (const decl of node.initializer.declarations) collectBindingNames(decl.name, added);
      nextShadowed = added;
    }

    ts.forEachChild(node, (child) => walk(child, nextShadowed));
  }

  walk(sf, new Set<string>());
  return calls;
}

function indexCallExpressionsBySpan(sf: ts.SourceFile): Map<string, ts.CallExpression> {
  const map = new Map<string, ts.CallExpression>();
  function walk(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      map.set(`${node.getStart(sf)}:${node.getEnd()}`, node);
    }
    ts.forEachChild(node, walk);
  }
  walk(sf);
  return map;
}

export async function transformSource(
  sourceText: string,
  filePath: string,
  options: TurboSchemaTransformOptions = {},
): Promise<TransformFileResult | null> {
  const virtualPrefix = options.virtualPrefix ?? "virtual:turboschema/";
  const autoEnabled = options.auto ?? true;
  const onUnsupported: UnsupportedBehavior = options.onUnsupported ?? "fallback";

  const { frontends, allowTypia } = await resolveActiveFrontends(sourceText, filePath, options);
  const maybeTypia = allowTypia && hasTypiaTrigger(sourceText, autoEnabled);
  if (frontends.length === 0 && !maybeTypia) return null;

  const packageNames = new Set<string>();
  const schemaSpecifiers = new Set<string>();
  const frontendByPkg = new Map<string, SchemaFrontend>();
  let zodFrontendRef: SchemaFrontend | undefined;
  let valibotFrontendRef: SchemaFrontend | undefined;
  let arktypeFrontendRef: SchemaFrontend | undefined;
  let effectFrontendRef: SchemaFrontend | undefined;
  let yupFrontendRef: SchemaFrontend | undefined;
  for (const fe of frontends) {
    if (fe.schemaImportSpecifiers.includes("zod")) zodFrontendRef = fe;
    if (fe.schemaImportSpecifiers.includes("valibot")) valibotFrontendRef = fe;
    if (fe.schemaImportSpecifiers.includes("arktype")) arktypeFrontendRef = fe;
    if (fe.schemaImportSpecifiers.includes("effect/Schema")) effectFrontendRef = fe;
    if (fe.schemaImportSpecifiers.includes("yup")) yupFrontendRef = fe;
    for (const pkg of fe.packageNames) {
      packageNames.add(pkg);
      frontendByPkg.set(pkg, fe);
    }
    for (const spec of fe.schemaImportSpecifiers) {
      schemaSpecifiers.add(spec);
    }
  }
  if (options.packageName) {
    packageNames.add(options.packageName);
  }

  const scriptKind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : filePath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : filePath.endsWith(".js") || filePath.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
  const { named, namespaces, importDecls } = findMacroImports(sf, packageNames);
  const macroCalls = named.size > 0 || namespaces.size > 0 ? findMacroCalls(sf, named, namespaces) : [];
  const macroCallSpans = macroCalls.map((c) => ({
    start: c.callNode.getStart(sf),
    end: c.callNode.getEnd(),
  }));

  const autoImports = autoEnabled ? findAutoImports(sf, filePath) : null;
  const localZodSchemas = autoImports
    ? collectLocalZodSchemas(sf, autoImports.zodBindings, autoImports.externalZodCandidates)
    : new Set<string>();
  const localArkTypeSchemas = autoImports
    ? collectLocalArkTypeSchemas(
        sf,
        autoImports.arktypeBindings,
        autoImports.externalArkTypeCandidates,
      )
    : new Set<string>();
  const localYupSchemas = autoImports
    ? collectLocalZodSchemas(sf, autoImports.yupBindings, autoImports.externalYupCandidates)
    : new Set<string>();
  const autoDiscovery = autoImports
    ? findAutoCalls(
        sf,
        macroCallSpans,
        autoImports,
        localZodSchemas,
        localArkTypeSchemas,
        localYupSchemas,
        zodFrontendRef !== undefined,
        valibotFrontendRef !== undefined,
        arktypeFrontendRef !== undefined,
        effectFrontendRef !== undefined,
        yupFrontendRef !== undefined,
      )
    : { calls: [], arkErrorChecks: [] };
  const autoCalls = autoDiscovery.calls;
  const arkErrorChecks = autoDiscovery.arkErrorChecks;

  const typiaImports = maybeTypia ? findTypiaImports(sf, autoEnabled) : null;
  const typiaCalls = typiaImports ? findTypiaCalls(sf, typiaImports, macroCallSpans) : [];

  if (macroCalls.length === 0 && autoCalls.length === 0 && typiaCalls.length === 0) return null;

  const bindings = indexTopLevelBindings(sf);
  const virtualModuleMap = new Map<string, CompiledVirtualModule>();
  const localVarByVirtualId = new Map<string, string>();
  const edits: TextEdit[] = [];
  const prependedImports: string[] = [];
  const excludedSpans: Array<{ start: number; end: number }> = [];
  const candidatePruneNames = new Set<string>();
  const localPrefix = pickLocalVarPrefix(sourceText);
  let varCounter = 0;

  const codegenOpt = resolveCodegenOptimize(options);

  function registerCompiledModule(
    keyPrefix: string,
    code: string,
    sharedModules?: ReadonlyArray<SharedVirtualModule>,
  ): string {
    if (sharedModules) {
      for (const sm of sharedModules) {
        if (!virtualModuleMap.has(sm.id)) {
          virtualModuleMap.set(sm.id, { id: sm.id, code: sm.code });
        }
      }
    }
    const hash = createHash("sha256")
      .update(keyPrefix)
      .update("\0")
      .update(code)
      .digest("hex")
      .slice(0, 14);
    const virtualId = `${virtualPrefix}${keyPrefix}-${hash}.js`;
    const existing = localVarByVirtualId.get(virtualId);
    if (existing !== undefined) return existing;

    const localVar = `${localPrefix}${varCounter++}`;
    virtualModuleMap.set(virtualId, { id: virtualId, code });
    localVarByVirtualId.set(virtualId, localVar);
    prependedImports.push(`import ${localVar} from ${JSON.stringify(virtualId)};`);
    return localVar;
  }

  // 1. Explicit macro calls (always strict fail-fast)
  if (macroCalls.length > 0) {
    const slices = macroCalls.map((call) => {
      const slice = buildEvaluationSlice(sf, sourceText, call.argNode, bindings);
      for (const name of slice.usedTopLevelNames) candidatePruneNames.add(name);
      return { call, sliceCode: slice.sliceCode };
    });

    const schemas = await Promise.all(
      slices.map(({ sliceCode }) => evaluateSchemaSlice(sliceCode, filePath, options.alias)),
    );

    for (const [i, { call }] of slices.entries()) {
      const schema = schemas[i];
      const frontend =
        frontendByPkg.get(call.packageName) ??
        frontends.find((fe) => fe.match(schema)) ??
        frontends[0];
      if (!frontend) {
        throw new TurboSchemaCompileError(
          "$",
          `no schema frontend matched package '${call.packageName}'`,
        );
      }
      const ir = frontend.extract(schema, { analyzeClosure });
      const runtimeSpecifier = options.runtimeSpecifier ?? frontend.defaultRuntimeSpecifier;
      const compiled = compileIRToCode(ir, {
        target: call.target,
        runtimeSpecifier,
        optimize: codegenOpt.optimize,
        lto: codegenOpt.lto,
        inline: codegenOpt.inline,
      });

      const localVar = registerCompiledModule(call.target, compiled.code, compiled.sharedModules);
      const start = call.callNode.getStart(sf);
      const end = call.callNode.getEnd();
      excludedSpans.push({ start, end });
      edits.push({ start, end, replacement: localVar });
    }
  }

  let arktypeApplyCompiled = false;
  let arktypeFallbackCount = 0;

  // 2. Zero-code-change auto calls (deduplicated by sliceCode; safe fallback by default)
  if (autoCalls.length > 0) {
    const sliceEntries = autoCalls.map((call) => {
      const slice = buildEvaluationSlice(sf, sourceText, call.schemaNode, bindings);
      return { call, slice };
    });

    // Deduplicate build-time evaluations for repeated references to the same schema
    const uniqueSliceCodes = Array.from(new Set(sliceEntries.map((e) => e.slice.sliceCode)));
    const evaluatedBySlice = new Map<string, { ok: true; value: unknown } | { ok: false; err: unknown }>();
    await Promise.all(
      uniqueSliceCodes.map(async (sliceCode) => {
        try {
          const value = await evaluateSchemaSlice(sliceCode, filePath, options.alias);
          evaluatedBySlice.set(sliceCode, { ok: true, value });
        } catch (err) {
          evaluatedBySlice.set(sliceCode, { ok: false, err });
        }
      }),
    );

    for (const { call, slice } of sliceEntries) {
      const evalRes = evaluatedBySlice.get(slice.sliceCode);
      if (!evalRes) continue;
      if (!evalRes.ok) {
        if (call.style === "arktype") arktypeFallbackCount++;
        if (onUnsupported === "error") throw evalRes.err;
        if (onUnsupported === "warn") {
          console.warn(`[turboschema] skipping dynamic schema in ${filePath}:`, evalRes.err);
        }
        continue;
      }

      const frontend =
        call.style === "zod"
          ? zodFrontendRef
          : call.style === "valibot"
            ? valibotFrontendRef
            : call.style === "arktype"
              ? arktypeFrontendRef
              : call.style === "effect"
                ? effectFrontendRef
                : yupFrontendRef;
      if (!frontend || !frontend.match(evalRes.value)) {
        // Not an actual schema of this library (e.g. a non-schema helper with a .parse() method)
        continue;
      }

      const resultStyle: ParserResultStyle =
        call.style === "yup" ? "turboschema" : call.style;
      const isYupCast = call.style === "yup" && call.method === "cast";
      let compiledCode: string;
      let compiledShared: ReadonlyArray<SharedVirtualModule> | undefined;
      try {
        const ir = isYupCast
          ? frontend.extractCast
            ? frontend.extractCast(evalRes.value)
            : (() => {
                throw new TurboSchemaCompileError("$", "frontend does not support cast extraction");
              })()
          : call.style === "arktype" && call.method === "is" && frontend.extractAllows
            ? frontend.extractAllows(evalRes.value)
            : frontend.extract(evalRes.value, { ...call.extractOptions, analyzeClosure });
        const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
        const compiled = compileIRToCode(ir, {
          target: "parser",
          runtimeSpecifier,
          resultStyle,
          optimize: codegenOpt.optimize,
          lto: codegenOpt.lto,
          inline: codegenOpt.inline,
        });
        compiledCode = compiled.code;
        compiledShared = compiled.sharedModules;
      } catch (err) {
        if (call.style === "arktype") arktypeFallbackCount++;
        if (onUnsupported === "error") throw err;
        if (onUnsupported === "warn") {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[turboschema] falling back to ${call.style} in ${filePath}: ${msg}`);
        }
        continue;
      }

      for (const name of slice.usedTopLevelNames) candidatePruneNames.add(name);
      const keyPrefix = isYupCast
        ? "yup-cast"
        : call.style === "arktype" && call.method === "is"
          ? "arktype-allows"
          : `${call.style}-parser`;
      const localVar = registerCompiledModule(keyPrefix, compiledCode, compiledShared);

      if (call.style === "zod" || call.style === "arktype") {
        // Replace `Schema.parse` / `Schema.assert` / `Schema.allows` / `Schema` -> `__turboschema_0.<method>`, keeping `(input)` untouched
        const start = call.callNode.expression.getStart(sf);
        const end = call.callNode.expression.getEnd();
        excludedSpans.push({ start, end });
        edits.push({ start, end, replacement: `${localVar}.${call.method}` });
        if (call.style === "arktype" && call.method === "apply") {
          arktypeApplyCompiled = true;
        }
      } else if (call.style === "effect") {
        // Replace curried `Schema.decodeUnknownSync(S)` / `Schema.is(S)` / `Schema.asserts(S)` -> `__turboschema_0.parse` / `.is` / `.asserts`
        const start = call.callNode.getStart(sf);
        const end = call.callNode.getEnd();
        excludedSpans.push({ start, end });
        edits.push({ start, end, replacement: `${localVar}.${call.method}` });
      } else if (call.style === "yup") {
        // Replace `Schema.validateSync` / `Schema.cast` -> `__turboschema_0.parse`,
        // `Schema.isValidSync` -> `__turboschema_0.is`, keeping `(input)` untouched
        const compiledMethod = call.method === "isValidSync" ? "is" : "parse";
        const start = call.callNode.expression.getStart(sf);
        const end = call.callNode.expression.getEnd();
        excludedSpans.push({ start, end });
        edits.push({ start, end, replacement: `${localVar}.${compiledMethod}` });
      } else if (call.inputNode) {
        // Replace `v.parse(Schema, ` -> `__turboschema_0.parse(`, keeping `input)` untouched
        const start = call.callNode.getStart(sf);
        const end = call.inputNode.getStart(sf);
        excludedSpans.push({ start, end });
        edits.push({ start, end, replacement: `${localVar}.${call.method}(` });
      }
    }
  }

  // Rewrite `out instanceof type.errors` / `out instanceof ArkErrors` when ArkType `Schema(x)` calls were compiled:
  // - If no fallback ArkType schemas remain and `arktype` imports have no other surviving uses,
  //   replace RHS directly with `ArkTypeErrors` so `arktype` is 100% tree-shaken out.
  // - Otherwise (coexisting fallback or exported live schemas), replace RHS with a
  //   `Symbol.hasInstance` guard matching BOTH `ArkTypeErrors` and the original `type.errors`.
  if (arktypeApplyCompiled && arkErrorChecks.length > 0) {
    const arkErrorsVar = `${localPrefix}ArkTypeErrors`;
    const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
    prependedImports.push(
      `import { ArkTypeErrors as ${arkErrorsVar} } from ${JSON.stringify(runtimeSpecifier)};`,
    );

    // Determine whether replacing RHS directly allows pruning all arktype imports cleanly:
    // keep the dual `Symbol.hasInstance` guard if any fallback occurred or if an exported
    // statement still references an arktype binding outside our replaced call/check spans.
    let directReplace = arktypeFallbackCount === 0;
    if (directReplace && autoImports) {
      const tentativeSpans = [
        ...excludedSpans,
        ...arkErrorChecks.map((c) => ({ start: c.rhsNode.getStart(sf), end: c.rhsNode.getEnd() })),
      ];
      const hasLiveArkRefOutsideSpans = (node: ts.Node): boolean => {
        if (ts.isTypeNode(node)) return false;
        if (isInsideAnySpan(sf, node, tentativeSpans)) return false;
        if (ts.isIdentifier(node) && autoImports.arktypeBindings.has(node.text)) {
          const parent = node.parent;
          if (
            parent &&
            ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
              (ts.isPropertyAssignment(parent) && parent.name === node))
          ) {
            return false;
          }
          return true;
        }
        let found = false;
        ts.forEachChild(node, (child) => {
          if (!found && hasLiveArkRefOutsideSpans(child)) found = true;
        });
        return found;
      };
      for (const stmt of sf.statements) {
        const hasExport =
          ts.canHaveModifiers(stmt) &&
          Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (!hasExport) continue;
        if (hasLiveArkRefOutsideSpans(stmt)) {
          directReplace = false;
          break;
        }
      }
    }

    for (const check of arkErrorChecks) {
      const start = check.rhsNode.getStart(sf);
      const end = check.rhsNode.getEnd();
      if (directReplace) {
        excludedSpans.push({ start, end });
        edits.push({ start, end, replacement: arkErrorsVar });
      } else {
        const rhsText = sourceText.slice(start, end);
        edits.push({
          start,
          end,
          replacement: `({ [Symbol.hasInstance](_e) { return _e instanceof ${arkErrorsVar} || _e instanceof ${rhsText}; } })`,
        });
      }
    }
  }

  // 3. Typia / @turboschema/typia TypeScript-type calls (always strict fail-fast)
  if (typiaCalls.length > 0) {
    const typiaMod = await import("@turboschema/typia/extractor");
    const { sourceFile: progSf, checker } = typiaMod.createTypiaProgram(
      sourceText,
      filePath,
      options.alias,
    );
    const callBySpan = indexCallExpressionsBySpan(progSf);
    const runtimeSpecifier =
      options.runtimeSpecifier ?? typiaMod.typiaFrontendMeta.defaultRuntimeSpecifier;

    for (const call of typiaCalls) {
      const start = call.callNode.getStart(sf);
      const end = call.callNode.getEnd();
      const progCall = callBySpan.get(`${start}:${end}`);
      if (!progCall) {
        throw new TurboSchemaCompileError(
          "$",
          "internal error: could not locate typia call expression in TypeScript program",
          "@turboschema/typia",
        );
      }

      let tsType: ts.Type;
      const firstTypeArg = progCall.typeArguments?.[0];
      if (firstTypeArg) {
        tsType = checker.getTypeFromTypeNode(firstTypeArg);
      } else if (!call.spec.isFactory && progCall.arguments[0]) {
        tsType = checker.getTypeAtLocation(progCall.arguments[0]);
      } else {
        throw new TurboSchemaCompileError(
          "$",
          "typia call requires an explicit type argument <T>",
          "@turboschema/typia",
        );
      }

      const ir = typiaMod.extractTypeIR(checker, tsType, progCall, {
        objectMode: call.spec.objectMode,
      });
      const compiled = compileIRToCode(ir, {
        target: call.spec.target,
        runtimeSpecifier,
        resultStyle: "typia",
        optimize: codegenOpt.optimize,
        lto: codegenOpt.lto,
        inline: codegenOpt.inline,
      });

      const localVar = registerCompiledModule(
        `typia-${call.spec.target}-${call.spec.objectMode}`,
        compiled.code,
        compiled.sharedModules,
      );
      const accessor = call.spec.memberProp ? `${localVar}.${call.spec.memberProp}` : localVar;

      if (call.spec.isFactory || !call.inputNode) {
        excludedSpans.push({ start, end });
        edits.push({ start, end, replacement: accessor });
      } else {
        const argStart = call.inputNode.getStart(sf);
        excludedSpans.push({ start, end: argStart });
        edits.push({ start, end: argStart, replacement: `${accessor}(` });
      }
    }
  }

  if (edits.length === 0) return null;

  // Iteratively prune non-exported local schema declarations, helpers & imports that were ONLY
  // used by replaced compile()/auto calls — plus unused non-exported sibling pure schema
  // builder declarations in the same file — so bundlers tree-shake the schema library cleanly.
  const schemaBindings = collectSchemaImportBindings(sf, schemaSpecifiers);
  const prunableImportDecls = new Set<ts.ImportDeclaration>(importDecls);
  if (autoImports) {
    for (const d of autoImports.valibotImportDecls) prunableImportDecls.add(d);
    for (const d of autoImports.effectImportDecls) prunableImportDecls.add(d);
    for (const d of autoImports.zodImportDecls) prunableImportDecls.add(d);
    for (const d of autoImports.arktypeImportDecls) prunableImportDecls.add(d);
    for (const d of autoImports.yupImportDecls) prunableImportDecls.add(d);
    for (const d of autoImports.externalImportDecls) prunableImportDecls.add(d);
  }
  if (typiaImports) {
    for (const d of typiaImports.importDecls) prunableImportDecls.add(d);
  }
  const pureSchemaRoots = new Set<string>([
    ...schemaBindings,
    ...localZodSchemas,
    ...localArkTypeSchemas,
    ...localYupSchemas,
  ]);
  const extraExecNames = autoImports
    ? new Set<string>(autoImports.valibotNamedFns.keys())
    : undefined;
  const statementOverlapsAnyEdit = (stmt: ts.Statement): boolean => {
    const start = stmt.getStart(sf);
    const end = stmt.getEnd();
    return edits.some((e) => e.start < end && start < e.end);
  };

  const prunedStmts = new Set<ts.Statement>();
  let changed = true;
  while (changed) {
    changed = false;
    const refOwners = collectRemainingRefOwners(sf, excludedSpans, prunedStmts);
    const isReferencedOutside = (name: string, owner: ts.Statement): boolean => {
      const owners = refOwners.get(name);
      return owners !== undefined && (owners.size > 1 || (owners.size === 1 && !owners.has(owner)));
    };

    for (const stmt of sf.statements) {
      if (prunedStmts.has(stmt)) continue;
      if (statementOverlapsAnyEdit(stmt)) continue;

      if (ts.isVariableStatement(stmt)) {
        const hasExport =
          ts.canHaveModifiers(stmt) &&
          Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (hasExport) continue;
        if (stmt.declarationList.declarations.length !== 1) continue;
        const decl = stmt.declarationList.declarations[0];
        if (!decl) continue;
        const names = new Set<string>();
        collectBindingNames(decl.name, names);
        const isPureDecl =
          decl.initializer !== undefined &&
          isPureSchemaExpr(decl.initializer, pureSchemaRoots, extraExecNames);
        if (
          names.size > 0 &&
          Array.from(names).every(
            (n) => (candidatePruneNames.has(n) || isPureDecl) && !isReferencedOutside(n, stmt),
          )
        ) {
          prunedStmts.add(stmt);
          changed = true;
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const hasExport =
          ts.canHaveModifiers(stmt) &&
          Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (hasExport) continue;
        const name = stmt.name.text;
        if (candidatePruneNames.has(name) && !isReferencedOutside(name, stmt)) {
          prunedStmts.add(stmt);
          changed = true;
        }
      } else if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
        const importedNames: string[] = [];
        const clause = stmt.importClause;
        if (clause.name) importedNames.push(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            importedNames.push(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (!el.isTypeOnly) importedNames.push(el.name.text);
            }
          }
        }
        if (importedNames.length === 0) continue;

        const isRelevantImport =
          prunableImportDecls.has(stmt) ||
          importedNames.some((n) => candidatePruneNames.has(n) || schemaBindings.has(n));
        if (isRelevantImport && importedNames.every((n) => !refOwners.has(n))) {
          prunedStmts.add(stmt);
          changed = true;
        }
      }
    }
  }

  for (const stmt of prunedStmts) {
    edits.push({ start: stmt.getStart(sf), end: stmt.getEnd(), replacement: "" });
  }

  const edited = applyTextEdits(sourceText, edits);
  const importsBlock = prependedImports.join("\n");
  let transformed: string;
  if (edited.startsWith("#!")) {
    const nl = edited.indexOf("\n");
    if (nl === -1) {
      transformed = `${edited}\n${importsBlock}\n`;
    } else {
      transformed = `${edited.slice(0, nl + 1)}${importsBlock}\n${edited.slice(nl + 1)}`;
    }
  } else {
    transformed = `${importsBlock}\n${edited}`;
  }

  return { code: transformed, virtualModules: Array.from(virtualModuleMap.values()) };
}
