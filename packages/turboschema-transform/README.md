# @turboschema/transform

Shared TypeScript AST transform and build-time schema evaluator powering the Vite, esbuild, Bun, and Rollup plugins.

Handles:
- Zero-code-change auto mode across Zod, Valibot, ArkType, Effect Schema, Yup, and Typia.
- Explicit `compile()` / `compileJson()` / `compileStringify()` macro rewriting.
- Minimal transitive AST dependency slicing so schemas can be evaluated at build time without importing `cloudflare:workers`, AWS SDK clients, Vercel / Next.js platform modules, or app runtime code.
- Dead schema declaration and import pruning with lexical shadowing safety.
