import assert from "node:assert/strict";
import test from "node:test";
import { compile, evaluate, isDiagnostic } from "../lib/index.js";

let caught = (fn) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected an error");
};

test("prototype escape hatches are blocked", () => {
  assert.throws(() => evaluate("a.constructor", { a: {} }), TypeError);
  assert.throws(() => evaluate('a["constructor"]', { a: {} }), TypeError);
  assert.throws(
    () => evaluate("a[key]", { a: {}, key: "constructor" }),
    TypeError,
    "computed key resolved at runtime",
  );
  assert.throws(() => evaluate("a.__proto__", { a: {} }), TypeError);
  assert.throws(() => evaluate("a.prototype", { a: () => {} }), TypeError);
  assert.throws(
    () => evaluate("constructor", {}),
    TypeError,
    "bare variable lookup is guarded too",
  );
  assert.throws(
    () => evaluate("$.constructor", { $: {} }),
    TypeError,
    "the $ anchor does not bypass the guard",
  );
  assert.throws(
    () => evaluate('@["__proto__"]', { "@": {} }),
    TypeError,
    "the @ anchor does not bypass the guard",
  );
  assert.throws(
    () => evaluate("a?.constructor", { a: {} }),
    TypeError,
    "null-safe access is still guarded",
  );
  assert.throws(() => evaluate('a?.["constructor"]', { a: {} }), TypeError);
  assert.strictEqual(
    evaluate("a?.constructor", { a: null }),
    null,
    "nullish base short-circuits before the key is touched",
  );
  assert.throws(() => evaluate("__proto__", {}), TypeError);
  assert.throws(
    () => evaluate('a.constructor.constructor("return 1")', { a: {} }),
    TypeError,
    "the classic Function escape",
  );
});

test("a key that only becomes a blocked name once coerced is blocked", () => {
  const hatch = () => ({ toString: () => "constructor" });
  assert.strictEqual(
    caught(() => evaluate("a[hatch()]", { a: {} }, { hatch })).code,
    "XPRSN_BLOCKED_KEY",
    "an object keyed by its toString() does not slip past the guard",
  );

  let calls = 0;
  const flip = () => ({ toString: () => (calls++ ? "safe" : "constructor") });
  assert.throws(
    () => evaluate("a[flip()]", { a: { safe: 1 } }, { flip }),
    TypeError,
    "a key that changes between the check and the read is still blocked",
  );

  assert.strictEqual(evaluate("a[k]", { a: [10, 20], k: 1 }), 20, "numeric keys still index");
  assert.strictEqual(evaluate("a[b]", { a: { 3: "x" }, b: 3 }), "x", "and still coerce to strings");
});

test("every blocked key is blocked in every read shape, and inert as a hash key", () => {
  for (const k of ["__proto__", "constructor", "prototype"]) {
    const q = JSON.stringify(k);
    for (const [src, values] of [
      [k, {}],
      [`base.${k}`, { base: { a: 1 } }],
      [`base[${q}]`, { base: { a: 1 } }],
      [`$.${k}`, { $: {} }],
      [`@[${q}]`, { "@": {} }],
    ])
      assert.throws(() => evaluate(src, values), { code: "XPRSN_BLOCKED_KEY" }, src);
    assert.strictEqual(Object.getPrototypeOf(evaluate(`{${k}: 1}`)), null, `{${k}: 1}`);
  }
  assert.strictEqual({}.polluted, undefined);
});

test("hash literals cannot pollute prototypes", () => {
  const before = {}.polluted;
  const h = evaluate('{"__proto__": {"polluted": true}}');
  assert.strictEqual({}.polluted, before, "Object.prototype untouched");
  assert.strictEqual(Object.getPrototypeOf(h), null, "hash results have a null prototype");
  assert.deepStrictEqual({ ...h.__proto__ }, { polluted: true }, "__proto__ is inert own data");
});

test("in does not see inherited properties", () => {
  assert.strictEqual(evaluate('"toString" in obj', { obj: {} }), false);
  assert.strictEqual(evaluate('"hasOwnProperty" in obj', { obj: { a: 1 } }), false);
});

test("null-base access throws a readable error", () => {
  assert.throws(() => evaluate("a.b", { a: null }), /Cannot read "b" of null/);
  assert.throws(() => evaluate("a.b.c", {}), /Cannot read "b" of null/, "absent variable");
  assert.throws(() => evaluate("a.b.c", { a: {} }), /Cannot read "c" of null/, "absent property");
});

test("runtime diagnostics identify the failing read operation", () => {
  let check = (src, values, code, start, end) => {
    assert.throws(
      () => evaluate(src, values),
      (e) => {
        assert.ok(e instanceof TypeError);
        assert.ok(isDiagnostic(e));
        assert.strictEqual(e.code, code);
        assert.deepStrictEqual([e.start, e.end], [start, end]);
        return true;
      },
    );
  };
  check("a.b", { a: null }, "XPRSN_NULL_BASE", 2, 3);
  check("constructor", {}, "XPRSN_BLOCKED_KEY", 0, 11);
  check("a[key]", { a: {}, key: "constructor" }, "XPRSN_BLOCKED_KEY", 1, 6);
  check("a.m()", { a: { m: 1 } }, "XPRSN_NOT_CALLABLE", 2, 5);
  // A missing method normalizes to null, which still has to reach the guard as a
  // diagnostic rather than as the engine's own error.
  check("a.m()", { a: {} }, "XPRSN_NOT_CALLABLE", 2, 5);
  // `in` blames its whole right operand; null must not reach Object.hasOwn.
  check('"a" in x', { x: null }, "XPRSN_NOT_CONTAINER", 7, 8);
  check('"a" in x', {}, "XPRSN_NOT_CONTAINER", 7, 8);
  check('"a" in null', {}, "XPRSN_NOT_CONTAINER", 7, 11);
  check('"a" in x.y', { x: {} }, "XPRSN_NOT_CONTAINER", 7, 10);
  // Other primitives keep answering through Object.hasOwn.
  assert.strictEqual(compile("1 in n")({ n: 1 }), false);
  assert.strictEqual(compile("1 in b")({ b: true }), false);
});

test("runtime diagnostic provenance is scoped to its evaluator", () => {
  const first = compile("a.b");
  const second = compile("a.b");
  const one = caught(() => first({ a: null }));
  const two = caught(() => first({ a: null }));

  assert.ok(isDiagnostic(one));
  assert.ok(first.isDiagnostic(one));
  assert.ok(first.isDiagnostic(two), "repeated calls keep the same evaluator origin");
  assert.strictEqual(second.isDiagnostic(one), false);
  const member = compile('"a" in x');
  assert.ok(member.isDiagnostic(caught(() => member({}))), "an `in` fault is the evaluator's");

  const compileError = caught(() => compile("1 +"));
  assert.ok(isDiagnostic(compileError));
  assert.strictEqual(
    first.isDiagnostic(compileError),
    false,
    "compile errors have package provenance only",
  );
});

test("runtime provenance is local to a module instance", async () => {
  const other = await import("../lib/index.js?instance=runtime-provenance");
  const first = compile("a.b");
  const second = other.compile("a.b");
  const one = caught(() => first({ a: null }));
  const two = caught(() => second({ a: null }));

  assert.ok(first.isDiagnostic(one));
  assert.ok(second.isDiagnostic(two));
  assert.strictEqual(first.isDiagnostic(two), false);
  assert.strictEqual(second.isDiagnostic(one), false);
  assert.strictEqual(isDiagnostic(two), false);
  assert.strictEqual(other.isDiagnostic(one), false);
});

test("authentic host errors do not inherit the outer evaluator origin", () => {
  const compileError = caught(() => compile("1 +"));
  const foreign = compile("a.b");
  const runtimeError = caught(() => foreign({ a: null }));
  const cases = [
    compile("boom()", {
      boom: () => {
        throw compileError;
      },
    }),
    compile("boom()", { boom: () => foreign({ a: null }) }),
    compile("a.b"),
    compile("a.m()"),
    compile('a ~ ""'),
  ];
  const values = [
    {},
    {},
    {
      a: {
        get b() {
          throw runtimeError;
        },
      },
    },
    {
      a: {
        m() {
          throw runtimeError;
        },
      },
    },
    {
      a: {
        [Symbol.toPrimitive]() {
          throw runtimeError;
        },
      },
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const e = caught(() => cases[i](values[i]));
    assert.ok(isDiagnostic(e), "the package still authenticates the inner error");
    assert.strictEqual(cases[i].isDiagnostic(e), false, "the outer evaluator rejects it");
  }
});

test("lambda guard errors retain their compiled evaluator origin", () => {
  const fn = compile("map(rows, r => r.missing.value)", {
    map: (rows, pick) => rows.map(pick),
  });
  const e = caught(() => fn({ rows: [{}] }));
  assert.ok(isDiagnostic(e));
  assert.ok(fn.isDiagnostic(e));
});

test("host errors pass through without xprsn diagnostics", () => {
  let registry = TypeError("registry failed");
  assert.throws(
    () =>
      evaluate(
        "boom()",
        {},
        {
          boom: () => {
            throw registry;
          },
        },
      ),
    (e) => e === registry && !Object.hasOwn(e, "code") && !isDiagnostic(e),
  );
  let getter = TypeError("getter failed");
  assert.throws(
    () =>
      evaluate("a.b", {
        a: {
          get b() {
            throw getter;
          },
        },
      }),
    (e) => e === getter && !Object.hasOwn(e, "code") && !isDiagnostic(e),
  );
  let method = TypeError("method failed");
  assert.throws(
    () =>
      evaluate("a.m()", {
        a: {
          m() {
            throw method;
          },
        },
      }),
    (e) => e === method && !Object.hasOwn(e, "code") && !isDiagnostic(e),
  );
  let coercion = TypeError("coercion failed");
  let value = {
    [Symbol.toPrimitive]() {
      throw coercion;
    },
  };
  assert.throws(
    () => evaluate('value ~ ""', { value }),
    (e) => e === coercion && !Object.hasOwn(e, "code") && !isDiagnostic(e),
  );
});

test("host errors cannot spoof diagnostic provenance", () => {
  let spoof = Object.assign(TypeError("getter failed"), {
    code: "XPRSN_NULL_BASE",
    start: 2,
    end: 3,
  });
  assert.throws(
    () =>
      evaluate("a.b", {
        a: {
          get b() {
            throw spoof;
          },
        },
      }),
    (e) => e === spoof && !isDiagnostic(e),
  );
});

test("functions only resolve from the registry", () => {
  assert.throws(() => evaluate("toString()"), SyntaxError, "inherited names are not functions");
  assert.throws(
    () => evaluate("boom()", { boom: () => 1 }),
    SyntaxError,
    "values are not callable as functions",
  );
});

test("lambda values cannot reach the Function constructor", () => {
  assert.throws(
    () => evaluate("(x => x).constructor"),
    TypeError,
    "constructor blocked on a lambda value",
  );
  assert.throws(
    () => evaluate('(x => x)["constructor"]'),
    TypeError,
    "computed constructor blocked too",
  );
  assert.throws(
    () => evaluate("(x => x).__proto__"),
    TypeError,
    "__proto__ (Function.prototype) blocked",
  );
  assert.throws(() => evaluate("(x => x).prototype"), TypeError, "prototype blocked");
  // .call/.apply/.bind are readable but only re-invoke the safe closure; the
  // pivot to Function still needs .constructor, which the next hop blocks.
  assert.throws(
    () => evaluate("(x => x).call.constructor"),
    TypeError,
    "call chain terminates at the guard",
  );
  assert.throws(
    () => evaluate("(x => x).bind.constructor"),
    TypeError,
    "bind chain terminates at the guard",
  );
  const reducers = { map: (a, f) => a.map((x) => f(x)) };
  assert.throws(
    () =>
      evaluate('map(rows, r => r.constructor.constructor("return 1"))', { rows: [{}] }, reducers),
    TypeError,
    "the classic escape is blocked inside a lambda body",
  );
});

test("a lambda param cannot be invoked as a function", () => {
  const reducers = { map: (a, f) => a.map((x) => f(x)) };
  assert.throws(
    () => compile("map(a, f => f(f))", reducers),
    SyntaxError,
    "calling the param is a compile-time error",
  );
});

test("a param named for a blocked key stays inert", () => {
  const reducers = { map: (a, f) => a.map((x) => f(x)) };
  const before = {}.polluted;
  assert.throws(
    () => evaluate("map(rows, __proto__ => __proto__.x)", { rows: [{ x: 1 }] }, reducers),
    TypeError,
    "reading a __proto__ param is blocked",
  );
  assert.throws(
    () => evaluate("map(rows, constructor => constructor.x)", { rows: [{ x: 1 }] }, reducers),
    TypeError,
    "reading a constructor param is blocked",
  );
  assert.strictEqual({}.polluted, before, "Object.prototype is untouched");
});

test("tokenizer stays linear on repeated unterminated quote prefixes", () => {
  // A size ratio, not a wall-clock budget: a slow machine slows both sizes
  // alike. 8x the input costs about 8x when linear, about 64x when every quote
  // rescans the rest. The fastest of several runs drops GC and JIT spikes.
  const fastest = (n) => {
    const srcs = ['"', "'"].map((q) => q + ("\\" + q).repeat(n));
    let best = Infinity;
    for (let k = 0, spent = 0; k < 50 && spent < 200; k++) {
      const t0 = performance.now();
      for (const src of srcs) assert.throws(() => compile(src), SyntaxError);
      const t = performance.now() - t0;
      best = Math.min(best, t);
      spent += t;
    }
    return best;
  };
  const ratio = fastest(16_000) / fastest(2_000);
  assert.ok(ratio < 20, `8x the input took ${ratio.toFixed(1)}x the time`);
});
