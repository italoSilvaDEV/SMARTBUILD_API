import { CellValue, QueryError, Row } from "./queryEngine";

/**
 * Avaliador de expressões aritméticas seguro (sem eval, sem acesso a nada além das colunas da linha).
 * Serve para colunas derivadas pedidas pelo modelo, ex.: "(soldValue - totalCost) / soldValue * 100".
 *
 * Operadores: + - * / % ^ == != < <= > >= && || !  |  Funções: abs, round, floor, ceil, min, max, sqrt, log,
 * pow, clamp, if, coalesce, pct(a,b), days(dataA, dataB).  Nulo propaga; divisão por zero dá nulo.
 */

type Value = number | boolean | string | null;
type Node =
  | { t: "num"; v: number }
  | { t: "id"; name: string }
  | { t: "call"; fn: string; args: Node[] }
  | { t: "un"; op: string; a: Node }
  | { t: "bin"; op: string; a: Node; b: Node };

const MAX_LENGTH = 300;
const MAX_DEPTH = 24;

interface Token {
  k: "num" | "id" | "op" | "(" | ")" | ",";
  v: string;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i += 1;
    } else if (/[0-9.]/.test(c)) {
      const m = /^[0-9]*\.?[0-9]+(e[+-]?[0-9]+)?/i.exec(text.slice(i));
      if (!m) throw new QueryError(`número inválido na expressão perto de "${text.slice(i, i + 8)}"`);
      tokens.push({ k: "num", v: m[0] });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))!;
      tokens.push({ k: "id", v: m[0] });
      i += m[0].length;
    } else if (c === "(" || c === ")" || c === ",") {
      tokens.push({ k: c, v: c });
      i += 1;
    } else {
      const two = text.slice(i, i + 2);
      if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) {
        tokens.push({ k: "op", v: two });
        i += 2;
      } else if ("+-*/%^<>!".includes(c)) {
        tokens.push({ k: "op", v: c });
        i += 1;
      } else {
        throw new QueryError(`caractere não permitido na expressão: "${c}"`);
      }
    }
  }
  return tokens;
}

class Parser {
  private pos = 0;
  constructor(private tokens: Token[]) {}

  parse(): Node {
    const node = this.or(0);
    if (this.pos < this.tokens.length) throw new QueryError(`expressão inválida perto de "${this.tokens[this.pos].v}"`);
    return node;
  }
  private peek() {
    return this.tokens[this.pos];
  }
  private take(op?: string) {
    const token = this.tokens[this.pos];
    if (op && (!token || token.v !== op)) throw new QueryError(`expressão inválida: esperado "${op}"`);
    this.pos += 1;
    return token;
  }
  private level(next: (d: number) => Node, ops: string[], depth: number): Node {
    if (depth > MAX_DEPTH) throw new QueryError("expressão profunda demais");
    let left = next(depth + 1);
    while (this.peek()?.k === "op" && ops.includes(this.peek().v)) {
      const op = this.take().v;
      left = { t: "bin", op, a: left, b: next(depth + 1) };
    }
    return left;
  }
  private or = (d: number): Node => this.level(this.and, ["||"], d);
  private and = (d: number): Node => this.level(this.eq, ["&&"], d);
  private eq = (d: number): Node => this.level(this.cmp, ["==", "!="], d);
  private cmp = (d: number): Node => this.level(this.add, ["<", "<=", ">", ">="], d);
  private add = (d: number): Node => this.level(this.mul, ["+", "-"], d);
  private mul = (d: number): Node => this.level(this.unary, ["*", "/", "%"], d);
  private unary = (d: number): Node => {
    if (d > MAX_DEPTH) throw new QueryError("expressão profunda demais");
    if (this.peek()?.k === "op" && (this.peek().v === "-" || this.peek().v === "!")) {
      const op = this.take().v;
      return { t: "un", op, a: this.unary(d + 1) };
    }
    return this.power(d + 1);
  };
  private power = (d: number): Node => {
    const base = this.primary(d + 1);
    if (this.peek()?.k === "op" && this.peek().v === "^") {
      this.take();
      return { t: "bin", op: "^", a: base, b: this.unary(d + 1) };
    }
    return base;
  };
  private primary = (d: number): Node => {
    if (d > MAX_DEPTH) throw new QueryError("expressão profunda demais");
    const token = this.peek();
    if (!token) throw new QueryError("expressão incompleta");
    if (token.k === "num") {
      this.take();
      return { t: "num", v: Number(token.v) };
    }
    if (token.k === "(") {
      this.take();
      const inner = this.or(d + 1);
      this.take(")");
      return inner;
    }
    if (token.k === "id") {
      this.take();
      if (this.peek()?.k === "(") {
        this.take();
        const args: Node[] = [];
        if (this.peek()?.k !== ")") {
          args.push(this.or(d + 1));
          while (this.peek()?.k === ",") {
            this.take();
            args.push(this.or(d + 1));
          }
        }
        this.take(")");
        return { t: "call", fn: token.v, args };
      }
      return { t: "id", name: token.v };
    }
    throw new QueryError(`expressão inválida perto de "${token.v}"`);
  };
}

const FUNCTIONS = new Set(["abs", "round", "floor", "ceil", "min", "max", "sqrt", "log", "pow", "clamp", "if", "coalesce", "pct", "days"]);

export interface CompiledExpression {
  /** Colunas usadas pela expressão. */
  identifiers: string[];
  evaluate(row: Row): CellValue;
}

export function compileExpression(text: string): CompiledExpression {
  if (typeof text !== "string" || !text.trim()) throw new QueryError("expressão vazia");
  if (text.length > MAX_LENGTH) throw new QueryError(`expressão longa demais (máx. ${MAX_LENGTH} caracteres)`);
  const ast = new Parser(tokenize(text)).parse();

  const identifiers = new Set<string>();
  const check = (node: Node) => {
    if (node.t === "id") identifiers.add(node.name);
    else if (node.t === "call") {
      if (!FUNCTIONS.has(node.fn)) throw new QueryError(`função desconhecida na expressão: "${node.fn}"`, `funções: ${[...FUNCTIONS].join(", ")}`);
      node.args.forEach(check);
    } else if (node.t === "un") check(node.a);
    else if (node.t === "bin") {
      check(node.a);
      check(node.b);
    }
  };
  check(ast);

  const evaluate = (row: Row): CellValue => {
    const v = run(ast, row);
    if (typeof v === "number" && !Number.isFinite(v)) return null;
    return v as CellValue;
  };
  return { identifiers: [...identifiers], evaluate };
}

const isNum = (v: Value): v is number => typeof v === "number";

function run(node: Node, row: Row): Value {
  switch (node.t) {
    case "num":
      return node.v;
    case "id":
      // Só propriedades próprias da linha: nunca "constructor", "__proto__" etc. do protótipo.
      return (Object.prototype.hasOwnProperty.call(row, node.name) ? (row[node.name] ?? null) : null) as Value;
    case "un": {
      const a = run(node.a, row);
      if (node.op === "!") return a === null ? null : !a;
      return isNum(a) ? -a : null;
    }
    case "bin": {
      const a = run(node.a, row);
      if (node.op === "&&") return a === null || a === false ? false : Boolean(run(node.b, row));
      if (node.op === "||") return a === true || (a !== null && a !== false && a !== 0) ? true : Boolean(run(node.b, row));
      const b = run(node.b, row);
      switch (node.op) {
        case "==":
          return a === b;
        case "!=":
          return a !== b;
        case "<":
        case "<=":
        case ">":
        case ">=": {
          if (a === null || b === null || typeof a !== typeof b) return false;
          const x = a as number | string;
          const y = b as number | string;
          return node.op === "<" ? x < y : node.op === "<=" ? x <= y : node.op === ">" ? x > y : x >= y;
        }
      }
      if (!isNum(a) || !isNum(b)) return null;
      switch (node.op) {
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
        case "/":
          return b === 0 ? null : a / b;
        case "%":
          return b === 0 ? null : a % b;
        case "^":
          return Math.pow(a, b);
      }
      return null;
    }
    case "call": {
      if (node.fn === "if") {
        const cond = run(node.args[0], row);
        return cond === true || (typeof cond === "number" && cond !== 0) ? run(node.args[1] ?? { t: "num", v: 0 }, row) : run(node.args[2] ?? { t: "num", v: 0 }, row);
      }
      if (node.fn === "coalesce") {
        for (const arg of node.args) {
          const v = run(arg, row);
          if (v !== null) return v;
        }
        return null;
      }
      const args = node.args.map((arg) => run(arg, row));
      if (node.fn === "days") {
        const [x, y] = args;
        if (typeof x !== "string" || typeof y !== "string") return null;
        const dx = Date.parse(x);
        const dy = Date.parse(y);
        return Number.isNaN(dx) || Number.isNaN(dy) ? null : Math.round((dx - dy) / 86_400_000);
      }
      const nums = args.filter(isNum);
      if (nums.length !== args.length || !args.length) return null;
      switch (node.fn) {
        case "abs":
          return Math.abs(nums[0]);
        case "round": {
          const f = Math.pow(10, nums[1] ?? 0);
          return Math.round(nums[0] * f) / f;
        }
        case "floor":
          return Math.floor(nums[0]);
        case "ceil":
          return Math.ceil(nums[0]);
        case "min":
          return Math.min(...nums);
        case "max":
          return Math.max(...nums);
        case "sqrt":
          return nums[0] < 0 ? null : Math.sqrt(nums[0]);
        case "log":
          return nums[0] <= 0 ? null : Math.log(nums[0]);
        case "pow":
          return Math.pow(nums[0], nums[1] ?? 1);
        case "clamp":
          return Math.min(Math.max(nums[0], nums[1] ?? nums[0]), nums[2] ?? nums[0]);
        case "pct":
          return nums[1] === undefined || Math.abs(nums[1]) < 1 ? null : (nums[0] / nums[1]) * 100;
      }
      return null;
    }
  }
}
