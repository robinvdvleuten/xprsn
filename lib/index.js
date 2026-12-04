/** Tiny, CSP-safe expression language for JavaScript. */

/**
 * @import { XprsnDiagnostic, XprsnErrorCode, XprsnEvaluator, XprsnRead, XprsnSignature } from './index.js'
 * @import { Relocation, Store } from 'waarmerk'
 */
import { mint, relocate as relocateFault, store } from "waarmerk";

/**
 * @internal
 * @typedef {(v: any) => any} Node
 */

/** `?.` must not swallow the `?` of a ternary before a bare decimal. */
const TOKEN =
  /\s+|\d*\.?\d+(?:[eE][+-]?\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w$@]+|\?\.(?!\d)|\?\?|=>|[<>=!*]=|&&|\|\||\*\*|\S/y;

/** @type {Store<XprsnErrorCode>} */
const diags = store("xprsn");

/** Test whether an error was created by this xprsn module instance. */
export let isDiagnostic = diags.isDiagnostic;

/**
 * Copy a diagnostic into an embedder's coordinates.
 *
 * @type {(diag: unknown, opts?: Relocation) => XprsnDiagnostic}
 */
export let relocate = (diag, opts) => {
  return /** @type {any} */ (relocateFault(diags, diag, opts));
};

/**
 * Throw a located diagnostic.
 *
 * @type {(Type: (msg: string) => Error, msg: string, code: XprsnErrorCode,
 *   start: number, end: number, own?: any) => never}
 */
const fault = (Type, msg, code, start, end, own) =>
  mint(diags, Type, msg, { code, start, end }, own);

/** @param {string} s */
let lex = (s) => {
  let at, t;
  toks = [];
  pos = [];
  length = s.length;
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < length;) {
    at = TOKEN.lastIndex;
    // TOKEN ends in `\S`, so a non-empty remainder always matches.
    t = /** @type {RegExpExecArray} */ (TOKEN.exec(s))[0];
    if ("\"'".includes(t)) fault(SyntaxError, "Unexpected " + t, "XPRSN_SYNTAX", at, length);
    // oxlint-disable-next-line no-unused-expressions
    if (t.trim()) (toks.push(t), pos.push(at));
  }
};

/**
 * Null-prototype: arbitrary token text is the key, and `constructor` must miss.
 *
 * @template T
 * @param {T} entries
 * @returns {T}
 */
let table = (entries) => Object.assign(Object.create(null), entries);

/** @param {(a: any, b: any) => any} f */
let bin = (f) => /** @type {Bin} */ (lhs, right) => (scope) => f(lhs(scope), right(scope));

/**
 * `Object.hasOwn` would throw an uncoded engine error for a null or absent
 * right operand.
 *
 * @type {(a: any, b: any, start: number, end: number, own: object) => boolean}
 */
let has = (a, b, start, end, own) =>
  b == null
    ? fault(TypeError, 'Cannot use "in" on ' + String(b), "XPRSN_NOT_CONTAINER", start, end, own)
    : b && b.includes
      ? b.includes(a)
      : Object.hasOwn(b, a);

/**
 * `[precedence, builder]`, higher binds tighter. `fuzz/structured.fuzz.js`
 * reads the keys of `BIN`, `UNARY` and `BLOCKED` out of this file's text.
 *
 * @typedef {(lhs: Node, right: Node, start: number, end: number) => Node} Bin
 * @type {Record<string, [number, Bin]>}
 */
const BIN = table({
  "??": [1, (lhs, right) => (scope) => lhs(scope) ?? right(scope)],
  or: [2, (lhs, right) => (scope) => lhs(scope) || right(scope)],
  "||": [2, (lhs, right) => (scope) => lhs(scope) || right(scope)],
  and: [3, (lhs, right) => (scope) => lhs(scope) && right(scope)],
  "&&": [3, (lhs, right) => (scope) => lhs(scope) && right(scope)],
  "==": [4, bin((a, b) => a === b)],
  "!=": [4, bin((a, b) => a !== b)],
  in: [
    5,
    (lhs, right, start, end, own = origin) =>
      (scope) =>
        has(lhs(scope), right(scope), start, end, own),
  ],
  "<": [6, bin((a, b) => a < b)],
  ">": [6, bin((a, b) => a > b)],
  "<=": [6, bin((a, b) => a <= b)],
  ">=": [6, bin((a, b) => a >= b)],
  "~": [7, bin((a, b) => "" + a + b)],
  "+": [8, bin((a, b) => a + b)],
  "-": [8, bin((a, b) => a - b)],
  "*": [9, bin((a, b) => a * b)],
  "/": [9, bin((a, b) => a / b)],
  "%": [9, bin((a, b) => a % b)],
  "**": [10, bin((a, b) => a ** b)],
});

/** @type {Record<string, (x: any) => any>} */
const UNARY = table({ "!": (x) => !x, not: (x) => !x, "-": (x) => -x, "+": (x) => +x });

/** @template T @param {T} v @returns {() => T} */
let konst = (v) => () => v;
const BLOCKED = new Set(["__proto__", "constructor", "prototype"]);

// Shared parser state, reset by every compile; parsing is synchronous.
/** @type {string[]} */
let toks;
/** @type {number[]} */
let pos;
/** @type {number} */
let length;
/** @type {number} */
let i;
/** @type {Record<string, Function>} */
let fns;
/** @type {Set<string>} */
let names;
/** @type {XprsnRead[]} */
let reads;
/** @type {Set<string>} */
let functions;
/** @type {Set<string>} */
let bound;
/** The evaluator's identity: every runtime fault it throws carries this. @type {object} */
let origin;

/**
 * `t` and `p` are default parameters, not a body: no caller passes them.
 *
 * @param {string} msg
 * @param {number} [at]
 * @param {XprsnErrorCode} [code]
 * @param {string} [t]
 * @param {number} [p]
 * @returns {never}
 */
const err = (msg, at = i, code = "XPRSN_SYNTAX", t = toks[at], p = t ? pos[at] : length) =>
  fault(SyntaxError, msg, code, p, t ? endPos(at) : p);

/** @type {() => never} */
const bad = () => err("Unexpected " + (toks[i] || "end of expression"));
/** @param {string} t @returns {boolean} */
let eat = (t) => /** @type {boolean} */ (toks[i] === t && ++i);
/** @param {string} t */
let expect = (t) => eat(t) || bad();
/** @param {number} j */
let endPos = (j) => pos[j] + toks[j].length;

/**
 * The single gate every dynamic key read goes through.
 *
 * @param {any} o
 * @param {any} k
 * @param {number} start
 * @param {number} end
 * @param {any} [own]
 * @returns {any}
 */
let get = (o, k, start, end, own) => {
  if (o == null)
    fault(TypeError, 'Cannot read "' + k + '" of ' + o, "XPRSN_NULL_BASE", start, end, own);
  // Guard and read the same coerced string: a host key's toString() could
  // answer "constructor" only on the second call. String(), not "" + k, so a
  // symbol stringifies instead of throwing an uncoded TypeError.
  k = String(k);
  if (BLOCKED.has(k))
    fault(TypeError, 'Cannot access "' + k + '"', "XPRSN_BLOCKED_KEY", start, end, own);
  // `==` is strict, so absence has to read as null for `x == null` to hold.
  return o[k] ?? null;
};

/**
 * @param {string} t
 * @param {number} at
 * @returns {any}
 */
let str = (t, at) => {
  try {
    return JSON.parse(
      t[0] === '"'
        ? t
        : '"' +
            t.slice(1, -1).replace(/\\.|"/g, (c) => (c === "\\'" ? "'" : c === '"' ? '\\"' : c)) +
            '"',
    );
  } catch (x) {
    err(/** @type {Error} */ (x).message, at);
  }
};

let ID = /^[A-Za-z_$@]/;

/** @template T @param {string} end @param {() => T} item @returns {T[]} */
let seq = (end, item) => {
  let items = /** @type {T[]} */ ([]);
  if (!eat(end)) {
    do items.push(item());
    while (eat(","));
    expect(end);
  }
  return items;
};

/** @param {RegExp} re */
let take = (re) => {
  let k = toks[i++] || bad();
  return re.test(k) ? k : (i--, bad());
};

/**
 * @param {string} token
 * @param {number} start
 * @returns {Node}
 */
let ident = (token, start) => {
  let at = pos[start],
    own = origin,
    /** @type {any} */ node;
  if (eat("(")) {
    // oxlint-disable-next-line no-unused-expressions
    Object.hasOwn(fns, token) || err(token + " is not a function", start, "XPRSN_UNKNOWN_FUNCTION");
    functions.add(token);
    let fn = fns[token],
      args = seq(")", ternary),
      to = endPos(i - 1),
      /** @type {Node} */ raw = (scope) => fn(...args.map((e) => e(scope)));
    // Only the caller can await a promise, so only the root call (`compile`
    // runs `raw`) may return one; an operator would consume it unawaited.
    node = (/** @type {any} */ scope) => {
      let out = raw(scope);
      return typeof out?.then !== "function"
        ? out
        : fault(
            TypeError,
            token + " returned a promise, and nothing here can await it",
            "XPRSN_PENDING_VALUE",
            at,
            to,
            own,
          );
    };
    node.raw = raw;
    return node;
  }
  // oxlint-disable-next-line no-unused-expressions
  bound.has(token) || names.add(token);
  let to = endPos(start);
  node = (/** @type {any} */ scope) => get(scope, token, at, to, own);
  reads.push((node.read = { name: token, start: at, end: to, path: [] }));
  return node;
};

/** @type {Record<string, () => Node>} */
const HEAD = table({
  "(": (e = ternary()) => (expect(")"), e),
  "[":
    (items = seq("]", ternary)) =>
    (scope) =>
      items.map((e) => e(scope)),
  // Null-prototype, so `{"__proto__": x}` stays inert data.
  "{":
    (
      pairs = seq(
        "}",
        /** @returns {[string, Node]} */ () => {
          let at = i,
            raw = take(/^["'\w.$@]/),
            k = /^["']/.test(raw) ? str(raw, at) : raw;
          expect(":");
          return [k, ternary()];
        },
      ),
    ) =>
    (scope) => {
      let o = /** @type {Record<string, any>} */ (Object.create(null));
      for (let [k, e] of pairs) o[k] = e(scope);
      return o;
    },
  true: konst(konst(!0)),
  false: konst(konst(!1)),
  null: konst(konst(null)),
});

/** @returns {Node} */
let primary = () => {
  let start = i,
    token = toks[i++] || bad(),
    head = HEAD[token];
  if (head) return head();
  return (
    (/^["']/.test(token)
      ? konst(str(token, start))
      : /^[\d.]/.test(token)
        ? konst(+token)
        : ID.test(token)
          ? ident(token, start)
          : null) || (i--, bad())
  );
};

/**
 * @param {any} m
 * @param {any} b
 * @param {Node[]} args
 * @param {number} callStart
 * @param {number} callEnd
 * @param {any} own
 * @param {any} scope
 * @returns {any}
 */
let invoke = (m, b, args, callStart, callEnd, own, scope) => {
  if (typeof m?.apply !== "function")
    fault(TypeError, "Cannot call method", "XPRSN_NOT_CALLABLE", callStart, callEnd, own);
  return m.apply(
    b,
    args.map((e) => e(scope)),
  );
};

/**
 * @param {Node} o
 * @param {boolean} opt
 * @param {Node} key
 * @param {number} start
 * @param {number} end
 * @param {Node[] | false} args A method call's arguments.
 * @returns {Node}
 */
let step = (o, opt, key, start, end, args) => {
  let callEnd = args ? endPos(i - 1) : end,
    own = origin;
  return (scope) => {
    let b = o(scope);
    if (opt && b == null) return null;
    let m = get(b, key(scope), start, end, own);
    return args ? invoke(m, b, args, start, callEnd, own, scope) : m;
  };
};

/** @returns {Node} */
let postfix = () => {
  // A parenthesised name is a value: what follows is not its member path.
  let paren = toks[i] == "(",
    e = primary(),
    /** @type {XprsnRead | null} */ read = paren ? null : /** @type {any} */ (e).read,
    open = read,
    opAt,
    opt;
  let past = () => {
    // oxlint-disable-next-line no-unused-expressions
    read && (read.dynamic = true);
    open = null;
  };
  for (;;) {
    opAt = i;
    opt = eat("?.");
    // `k` is per step: the `.name` key closure captures the binding it read.
    if (eat("[")) {
      past();
      let k = ternary();
      expect("]");
      e = step(e, opt, k, pos[opAt], endPos(i - 1), false);
    } else if (opt || eat(".")) {
      let at = i,
        k = take(ID),
        args = eat("(") && seq(")", ternary);
      if (!open) past();
      else if (args) open = null;
      else open.path.push(k);
      e = step(e, opt, () => k, pos[at], endPos(at), args);
    } else return e;
  }
};

/**
 * @param {any} [op]
 * @param {any} [e]
 * @returns {Node}
 */
let unary = (op = UNARY[toks[i]], e = op && (i++, unary())) =>
  op ? (scope) => op(e(scope)) : postfix();

/**
 * @param {number} [min]
 * @returns {Node}
 */
let expr = (min = 1) => {
  let left = unary();
  // `start`/`end` span the right operand, the side a runtime fault blames.
  for (let b, at; (b = BIN[toks[i]]) && b[0] >= min;) {
    at = i + 1;
    left = b[1](left, expr(toks[i++] === "**" ? b[0] : b[0] + 1), pos[at], endPos(i - 1));
  }
  return left;
};

/** @returns {Node} */
let lambda = () => {
  let param = toks[i];
  i += 2; // param + `=>`
  let had = bound.has(param);
  bound.add(param);
  let b = ternary();
  // oxlint-disable-next-line no-unused-expressions
  had || bound.delete(param);
  // A computed `[param]` is always an own prop, even for `__proto__`; only the
  // literal `__proto__:` sets the prototype.
  return (scope) => (/** @type {any} */ arg) => b({ __proto__: scope, [param]: arg });
};

/** @returns {Node} */
let ternary = () => {
  if (toks[i + 1] === "=>" && ID.test(toks[i])) return lambda();
  let c = expr();
  if (!eat("?")) return c;
  if (eat(":")) {
    let e = ternary();
    return (scope) => c(scope) || e(scope);
  }
  let t = ternary(),
    e = (expect(":"), ternary());
  return (scope) => (c(scope) ? t(scope) : e(scope));
};

/**
 * Compile an expression once, evaluate it many times.
 *
 * @param {string} src The expression, e.g. `'user.age > 18 and "admin" in user.roles'`.
 * @param {Record<string, Function>} [funcs] Functions callable from the expression.
 * @param {{bound?: Iterable<string>}} [opts] `bound`: root names to omit from `names`.
 * @returns {XprsnEvaluator} Evaluator for the compiled expression.
 * @throws {SyntaxError} On malformed input or unknown function names.
 */
export function compile(src, funcs, opts) {
  lex(String(src));
  i = 0;
  fns = funcs || {};
  names = new Set();
  reads = [];
  functions = new Set();
  bound = new Set(Object(opts).bound);
  let o = (origin = {}),
    /** @type {any} */ e;
  // Recursive descent overflows on deep input; that is still malformed input.
  try {
    e = toks.length ? ternary() : bad();
    // oxlint-disable-next-line no-unused-expressions
    i < toks.length && bad();
  } catch (x) {
    if (x instanceof RangeError)
      fault(SyntaxError, "Expression too deeply nested", "XPRSN_TOO_DEEP", 0, length);
    throw x;
  }
  let root = e.raw || e;
  /** @type {XprsnEvaluator} */
  let f = Object.assign((/** @type {any} */ v) => root(v || {}), {
    // Array.from, not a spread: a loose transpile turns `[...set]` into
    // `[].concat(set)`, which wraps the Set instead of unpacking it.
    names: Array.from(names),
    reads,
    functions: Array.from(functions),
    /** @param {unknown} x @returns {x is XprsnDiagnostic} */
    isDiagnostic: (x) => diags.origin(x) == o,
  });
  return f;
}

/**
 * Describe a function registry, in its own key order.
 *
 * @param {Record<string, Function>} [funcs] The registry to describe.
 * @returns {XprsnSignature[]} One signature per registry entry.
 */
export let signatures = (funcs) =>
  Object.entries(funcs || {}).map(([name, f]) => {
    let fn = /** @type {any} */ (f),
      s = /** @type {XprsnSignature} */ ({
        name,
        arity: typeof fn.arity == "number" ? fn.arity : fn.length,
      });
    if (typeof fn.doc == "string") s.doc = fn.doc;
    return s;
  });

/**
 * Compile and evaluate an expression in one go.
 *
 * @param {string} src The expression to evaluate.
 * @param {Record<string, any>} [values] Variables available to the expression.
 * @param {Record<string, Function>} [funcs] Functions callable from the expression.
 * @returns {any} The expression result.
 */
export function evaluate(src, values, funcs) {
  return compile(src, funcs)(values);
}
