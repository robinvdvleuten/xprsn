// Type smoke test for index.d.ts — run via `npm run test:types`.
// The declarations are plain (no expression-level inference), so this only
// checks the public API is callable with the expected shapes.
import {
  compile,
  evaluate,
  isDiagnostic,
  signatures,
  type XprsnDiagnostic,
  type XprsnErrorCode,
  type XprsnEvaluator,
  type XprsnRead,
  type XprsnSignature,
} from "../lib/index.js";

const error: unknown = new Error();
if (isDiagnostic(error)) {
  const diagnostic: XprsnDiagnostic = error;
  diagnostic.code satisfies XprsnErrorCode;
  diagnostic.start satisfies number;
  diagnostic.end satisfies number;
}

const fn = compile("user.age > 18 and (discount ?? 0) > 0");
export const evaluator: XprsnEvaluator = fn;
fn({ user: { age: 30 }, discount: 5 });
fn(); // values arg is optional

if (fn.isDiagnostic(error)) {
  const diagnostic: XprsnDiagnostic = error;
  diagnostic.code satisfies XprsnErrorCode;
}

export const names: string[] = fn.names;
const reads: XprsnRead[] = fn.reads;
export const path: string[] = reads[0].path;
export const dynamic: true | undefined = reads[0].dynamic;
export const functions: string[] = fn.functions;
export const sigs: XprsnSignature[] = signatures({ fmt: (n: number) => String(n) });
signatures(); // registry arg is optional

// funcs registry is optional and typed as functions
compile("fmt(price)", { fmt: (n: number) => String(n) })({ price: 4.5 });

// evaluate is the one-shot form
export const out: any = evaluate("a + b", { a: 1, b: 2 });
evaluate("lower(name)", { name: "X" }, { lower: (s: string) => s.toLowerCase() });
