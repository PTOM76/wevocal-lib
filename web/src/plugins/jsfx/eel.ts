// EEL2（JSFX の言語）を JavaScript に変換する。式を読んで木にし、文と式の組（s: 先に実行する文、e: 値の式）にして書き出す。
// 変数はすべて 64 ビットの小数で、決まっていない変数は 0。x[i] はメモリ（M）の x + i 番地。真は |x| > 0.00001。
// 対応しないもの: 文字列（0 になる）、@gfx の描画、名前空間（this. と instance は、ふつうの変数として扱う）

export type Node =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'var'; n: string }
  | { t: 'mem'; base: Node; idx: Node }
  | { t: 'gmem'; idx: Node }
  | { t: 'call'; n: string; args: Node[] }
  | { t: 'while2'; c: Node; body: Node }
  | { t: 'un'; op: string; a: Node }
  | { t: 'bin'; op: string; a: Node; b: Node }
  | { t: 'tern'; c: Node; a: Node; b: Node | null }
  | { t: 'asg'; op: string; target: Node; v: Node }
  | { t: 'seq'; list: Node[] }
  /** 書き出しの中だけで使う、そのままの JS の式 */
  | { t: 'raw'; e: string }

export interface FnDef {
  name: string
  params: string[]
  /** * の付いた引数（名前空間を渡す） */
  stars: Set<string>
  locals: string[]
  /** 呼び出しをまたいで値を保つ変数 */
  statics: string[]
  /** 名前空間の変数（obj.f() で呼ぶと obj.x になる） */
  instance: string[]
  body: Node
}

// ---- 字句 ----

type Tok = ({ k: 'num'; v: number } | { k: 'str'; v: string } | { k: 'id'; v: string } | { k: 'op'; v: string } | { k: 'eof' }) & { line?: number }

const OPS = ['===', '!==', '==', '!=', '<=', '>=', '<<', '>>', '&&', '||', '+=', '-=', '*=', '/=', '%=', '^=', '|=', '&=', '~=', '+', '-', '*', '/', '%', '^', '|', '&', '~', '<', '>', '=', '!', '?', ':', ';', ',', '(', ')', '[', ']']
const CONSTS: Record<string, number> = { $pi: Math.PI, $e: Math.E, $phi: 1.618033988749895 }

/** 数（0x の 16 進、小数、指数）。長い桁も切らずに読む */
const NUM = /0x[0-9a-fA-F]+|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/y

export function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  let line = 1
  // 字句に行の番号を付ける（エラーの文に出す）
  const push = out.push.bind(out)
  out.push = (...t: Tok[]) => push(...t.map((x) => ({ ...x, line })))
  while (i < src.length) {
    const c = src[i]
    if (c === '\n') line++
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2)
      const stop = end < 0 ? src.length : end + 2
      for (let k = i; k < stop; k++) if (src[k] === '\n') line++
      i = stop
      continue
    }
    if (src.startsWith('//', i)) {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? src.length : end + 2
      continue
    }
    // 数（0x の 16 進、小数、指数）
    NUM.lastIndex = i
    const num = NUM.exec(src)
    if (num && /[\d.]/.test(c)) {
      out.push({ k: 'num', v: Number(num[0]) })
      i += num[0].length
      continue
    }
    // 定数（$pi など）と文字の番号（$'a'、$x41）
    if (c === '$') {
      const ch = /^\$'(.)'/.exec(src.slice(i, i + 4))
      if (ch) {
        out.push({ k: 'num', v: ch[1].charCodeAt(0) })
        i += ch[0].length
        continue
      }
      const hex = /^\$x([0-9a-fA-F]+)/.exec(src.slice(i, i + 20))
      if (hex) {
        out.push({ k: 'num', v: parseInt(hex[1], 16) })
        i += hex[0].length
        continue
      }
      const name = /^\$[a-zA-Z]+/.exec(src.slice(i, i + 20))
      if (name) {
        out.push({ k: 'num', v: CONSTS[name[0].toLowerCase()] ?? 0 })
        i += name[0].length
        continue
      }
    }
    // 'ab' は文字の番号を並べた数。"..." は文字列（扱わないので 0）
    if (c === "'") {
      const end = src.indexOf("'", i + 1)
      const s = src.slice(i + 1, end < 0 ? src.length : end)
      let v = 0
      for (const ch of s) v = v * 256 + ch.charCodeAt(0)
      out.push({ k: 'num', v })
      i = end < 0 ? src.length : end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      let v = ''
      const esc: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0' }
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) {
          v += esc[src[j + 1]] ?? src[j + 1]
          j += 2
        } else {
          if (src[j] === '\n') line++
          v += src[j++]
        }
      }
      out.push({ k: 'str', v })
      i = j + 1
      continue
    }
    const id = /^[a-zA-Z_#][a-zA-Z0-9_.#]*/.exec(src.slice(i, i + 256))
    if (id) {
      out.push({ k: 'id', v: id[0] })
      i += id[0].length
      continue
    }
    const op = OPS.find((o) => src.startsWith(o, i))
    if (!op) throw new Error(`EEL2: unexpected '${c}' (line ${line})`)
    out.push({ k: 'op', v: op })
    i += op.length
  }
  out.push({ k: 'eof' })
  return out
}

// ---- 構文 ----

/** 2 項の演算子の強さ（大きいほど先） */
const BIN: Record<string, number> = { '||': 1, '&&': 2, '|': 3, '~': 4, '&': 5, '==': 6, '!=': 6, '===': 6, '!==': 6, '<': 7, '>': 7, '<=': 7, '>=': 7, '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10, '^': 11 }
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '^=', '|=', '&=', '~='])
/** 代入できるもの（変数、メモリ、spl(n)、slider(n)） */
const isTarget = (n: Node): boolean => n.t === 'var' || n.t === 'mem' || n.t === 'gmem' || (n.t === 'call' && /^(spl|slider)$/i.test(n.n)) || (n.t === 'tern' && isTarget(n.a) && !!n.b && isTarget(n.b))

export class Parser {
  private p = 0
  readonly fns = new Map<string, FnDef>()
  /** 元の行（エラーの文に出す） */
  private lines: string[] = []
  private readonly toks: Tok[]
  constructor(toks: Tok[]) {
    this.toks = toks
  }

  static parse(src: string, fns?: Map<string, FnDef>): { body: Node; fns: Map<string, FnDef> } {
    const ps = new Parser(tokenize(src))
    ps.lines = src.split('\n')
    if (fns) for (const [k, v] of fns) ps.fns.set(k, v)
    const body = ps.seq([])
    if (ps.peek().k !== 'eof') throw ps.err(`EEL2: unexpected '${ps.text(ps.peek())}'`)
    return { body, fns: ps.fns }
  }

  private peek(o = 0) {
    return this.toks[this.p + o]
  }
  private text(t: Tok) {
    return t.k === 'eof' ? 'end' : String(t.v)
  }
  /** エラー（今の字句の行の番号を付ける） */
  private err(msg: string) {
    const line = this.peek().line
    const text = line ? this.lines[line - 1]?.trim().slice(0, 80) : ''
    return new Error(line ? `${msg} (line ${line}: ${text})` : msg)
  }
  private isOp(v: string, o = 0) {
    const t = this.peek(o)
    return t.k === 'op' && t.v === v
  }
  private eat(v: string) {
    if (!this.isOp(v)) throw this.err(`EEL2: expected '${v}' but got '${this.text(this.peek())}'`)
    this.p++
  }

  /** ; で区切った式の並び（stops のどれかか終わりまで）。値は最後の式 */
  seq(stops: string[]): Node {
    const list: Node[] = []
    for (;;) {
      const t = this.peek()
      if (t.k === 'eof' || (t.k === 'op' && stops.includes(t.v))) break
      if (this.isOp(';')) {
        this.p++
        continue
      }
      if (t.k === 'id' && t.v === 'function') {
        this.fn()
        continue
      }
      list.push(this.assign())
      if (this.isOp(';')) this.p++
      else {
        const n = this.peek()
        if (!(n.k === 'eof' || (n.k === 'op' && stops.includes(n.v)))) throw this.err(`EEL2: expected ';' but got '${this.text(n)}'`)
      }
    }
    return list.length === 1 ? list[0] : { t: 'seq', list }
  }

  /** function 名前(引数) local(…) instance(…) ( 本体 ) */
  private fn() {
    this.p++
    const name = this.id()
    const { list: params, stars } = this.names()
    const locals: string[] = []
    const statics: string[] = []
    const instance: string[] = []
    while (this.peek().k === 'id') {
      const mod = this.id().toLowerCase()
      const { list } = this.names()
      if (mod === 'local') locals.push(...list)
      else if (mod === 'static') statics.push(...list)
      else if (mod === 'instance') instance.push(...list)
    }
    this.eat('(')
    const body = this.seq([')'])
    this.eat(')')
    // 同じ名前でも引数の数が違えば別の関数（名前/数で覚え、名前だけでも最後のものを引ける）
    const def = { name, params, stars, locals, statics, instance, body }
    this.fns.set(`${name.toLowerCase()}/${params.length}`, def)
    this.fns.set(name.toLowerCase(), def)
  }
  private id(): string {
    const t = this.peek()
    if (t.k !== 'id') throw this.err(`EEL2: expected a name but got '${this.text(t)}'`)
    this.p++
    return t.v
  }
  /** (a b c) か (a, b, c) */
  private names(): { list: string[]; stars: Set<string> } {
    this.eat('(')
    const list: string[] = []
    const stars = new Set<string>()
    while (!this.isOp(')')) {
      if (this.isOp(',')) {
        this.p++
        continue
      }
      // 名前のあとの * は、名前空間を渡す引数の印
      if (this.isOp('*')) {
        this.p++
        if (list.length) stars.add(list[list.length - 1].toLowerCase())
        continue
      }
      list.push(this.id())
    }
    this.eat(')')
    return { list, stars }
  }

  private assign(): Node {
    const target = this.ternary()
    const t = this.peek()
    if (t.k === 'op' && ASSIGN.has(t.v) && isTarget(target)) {
      this.p++
      return { t: 'asg', op: t.v, target, v: this.assign() }
    }
    return target
  }

  private ternary(): Node {
    const c = this.binary(1)
    if (!this.isOp('?')) return c
    this.p++
    const a = this.assign()
    let b: Node | null = null
    if (this.isOp(':')) {
      this.p++
      b = this.assign()
    }
    return { t: 'tern', c, a, b }
  }

  private binary(min: number): Node {
    let a = this.unary()
    for (;;) {
      const t = this.peek()
      const prec = t.k === 'op' ? BIN[t.v] : undefined
      if (t.k !== 'op' || prec === undefined || prec < min) return a
      this.p++
      // ^ は右から
      let b = this.binary(t.v === '^' ? prec : prec + 1)
      // 右側の代入（a && b = 1 は a && (b = 1)）
      const nt = this.peek()
      if (nt.k === 'op' && ASSIGN.has(nt.v) && isTarget(b)) {
        this.p++
        b = { t: 'asg', op: nt.v, target: b, v: this.assign() }
      }
      a = { t: 'bin', op: t.v, a, b }
    }
  }

  private unary(): Node {
    if (this.isOp('-') || this.isOp('+') || this.isOp('!')) {
      const op = (this.peek() as { v: string }).v
      this.p++
      let a = this.unary()
      // -x = 1 は -(x = 1)
      const nt = this.peek()
      if (nt.k === 'op' && ASSIGN.has(nt.v) && isTarget(a)) {
        this.p++
        a = { t: 'asg', op: nt.v, target: a, v: this.assign() }
      }
      return { t: 'un', op, a }
    }
    return this.postfix()
  }

  private postfix(): Node {
    let n = this.primary()
    while (this.isOp('[')) {
      this.p++
      const idx = this.isOp(']') ? ({ t: 'num', v: 0 } as Node) : this.seq([']'])
      this.eat(']')
      n = n.t === 'var' && n.n.toLowerCase() === 'gmem' ? { t: 'gmem', idx } : { t: 'mem', base: n, idx }
    }
    return n
  }

  private primary(): Node {
    const t = this.peek()
    if (t.k === 'num') {
      this.p++
      return { t: 'num', v: t.v }
    }
    if (t.k === 'str') {
      this.p++
      return { t: 'str', v: t.v }
    }
    if (this.isOp('(')) {
      this.p++
      const s = this.seq([')'])
      this.eat(')')
      return s
    }
    if (t.k === 'id') {
      this.p++
      if (!this.isOp('(')) return { t: 'var', n: t.v }
      this.p++
      const args: Node[] = []
      while (!this.isOp(')')) {
        args.push(this.seq([',', ')']))
        if (this.isOp(',')) this.p++
      }
      this.eat(')')
      const name = t.v.toLowerCase()
      // while(条件) ( 本体 )
      if (name === 'while' && this.isOp('(')) {
        this.p++
        const body = this.seq([')'])
        this.eat(')')
        return { t: 'while2', c: args[0] ?? { t: 'num', v: 0 }, body }
      }
      return { t: 'call', n: t.v, args }
    }
    throw this.err(`EEL2: unexpected '${this.text(t)}'`)
  }
}

// ---- 書き出し ----

type Code = { s: string; e: string }

/** 組み込みの関数（引数の式 → JS の式） */
const BUILTIN: Record<string, (a: string[]) => string> = {
  sin: (a) => `Math.sin(${a[0]})`,
  cos: (a) => `Math.cos(${a[0]})`,
  tan: (a) => `Math.tan(${a[0]})`,
  asin: (a) => `Math.asin(${a[0]})`,
  acos: (a) => `Math.acos(${a[0]})`,
  atan: (a) => `Math.atan(${a[0]})`,
  atan2: (a) => `Math.atan2(${a[0]},${a[1]})`,
  sqr: (a) => `sqr(${a[0]})`,
  sqrt: (a) => `Math.sqrt(Math.abs(${a[0]}))`,
  pow: (a) => `Math.pow(${a[0]},${a[1]})`,
  exp: (a) => `Math.exp(${a[0]})`,
  log: (a) => `Math.log(${a[0]})`,
  log10: (a) => `Math.log10(${a[0]})`,
  abs: (a) => `Math.abs(${a[0]})`,
  min: (a) => `Math.min(${a[0]},${a[1]})`,
  max: (a) => `Math.max(${a[0]},${a[1]})`,
  sign: (a) => `Math.sign(${a[0]})`,
  floor: (a) => `Math.floor(${a[0]})`,
  ceil: (a) => `Math.ceil(${a[0]})`,
  int: (a) => `Math.trunc(${a[0]})`,
  invsqrt: (a) => `(1/Math.sqrt(Math.abs(${a[0]})))`,
  rand: (a) => `(Math.random()*(${a[0] ?? 1}))`,
  memset: (a) => `memset(${a[0]},${a[1]},${a[2]})`,
  memcpy: (a) => `memcpy(${a[0]},${a[1]},${a[2]})`,
  mem_set_values: (a) => `memsetv(${a[0]},[${a.slice(1).join(',')}])`,
  mem_get_values: (a) => `memgetv(${a[0]},${a.length - 1})`,
  freembuf: () => '0',
  spl: (a) => `getspl(${a[0]})`,
  slider: (a) => `getslider(${a[0]})`,
  slider_automate: () => '0',
  printf: (a) => `prf([${a.join(',')}])`,
  sprintf: (a) => `sprf([${a.join(',')}])`,
  strlen: (a) => `strl(${a[0]})`,
  slider_next_chg: () => '-1',
}

/** @gfx の関数のうち、結果を変数に書き戻す引数の番号（gfx_measurestr(s, w, h) の w と h など） */
const GFX_REFS: Record<string, number[]> = {
  gfx_measurestr: [1, 2],
  gfx_measurechar: [1, 2],
  gfx_getimgdim: [1, 2],
  gfx_getpixel: [0, 1, 2],
}

/** 変数の名前を JS で使える形にする */
const safe = (n: string) => n.toLowerCase().replace(/[^a-z0-9_]/g, (c) => `$${c.charCodeAt(0).toString(16)}`)

/** 書き出し全体で共有するもの */
export interface GenContext {
  fns: Map<string, FnDef>
  /** スライダーの変数（slider1 → その名前）。名前で書いたスライダーは、その変数と同じものにする */
  alias: Map<string, string>
  /** 使った大域変数（JS の名前） */
  globals: Set<string>
  /** 書き出した関数（関数、名前空間、* の引数の組 → JS の名前） */
  specs: Map<string, string>
  /** 書き出した関数のソース */
  code: string[]
  /** 文字列の表（文字列の値は STR_BASE + 番号の数） */
  strings: string[]
}

/** 文字列の番号の始まり（EEL2 と同じく、文字列は数で表す） */
export const STR_BASE = 90000

export const newContext = (fns: Map<string, FnDef>, alias: Map<string, string>): GenContext => ({ fns, alias, globals: new Set(), specs: new Map(), code: [], strings: [] })

/** 関数の中（名前空間、引数と local、static、instance、* の引数の名前空間） */
interface Frame {
  /** 今書いている関数（小文字の名前/引数の数）。中で同じ名前と数で呼ぶと、組み込みのほうを指す（EEL2 は自分自身を呼べない） */
  self?: string
  ns: string
  locals: Map<string, string>
  statics: Map<string, string>
  instance: Set<string>
  bind: Map<string, string>
}

export class Gen {
  private temps = 0
  private tempNames: string[] = []
  private readonly ctx: GenContext
  private readonly frame: Frame | null
  constructor(ctx: GenContext, frame: Frame | null = null) {
    this.ctx = ctx
    this.frame = frame
  }
  private get fns() {
    return this.ctx.fns
  }

  /** 文の並びと値の式。宣言する一時変数も返す */
  body(n: Node): { code: string; result: string } {
    const c = this.gen(n)
    const decl = this.tempNames.length ? `let ${this.tempNames.map((t) => `${t}=0`).join(',')};` : ''
    return { code: decl + c.s, result: c.e }
  }

  private temp() {
    const t = `_t${this.temps++}`
    this.tempNames.push(t)
    return t
  }

  private varName(raw: string): string {
    const lower = raw.toLowerCase()
    const f = this.frame
    const local = f?.locals.get(lower)
    if (local) return local
    const st = f?.statics.get(lower)
    return this.global(st ?? this.resolve(lower))
  }

  /** 大域の変数（EEL2 の名前 → JS の名前） */
  private global(name: string): string {
    const js = `g_${safe(name)}`
    this.ctx.globals.add(js)
    return js
  }

  /** 名前空間を当てはめた EEL2 の名前（this.x、* の引数、instance） */
  private resolve(lower: string): string {
    const f = this.frame
    const ns = f?.ns ?? ''
    const join = (a: string, b: string) => (a && b ? `${a}.${b}` : a || b)
    if (lower === 'this') return ns
    if (lower.startsWith('this.')) return join(ns, lower.slice(5))
    const dot = lower.indexOf('.')
    const head = dot < 0 ? lower : lower.slice(0, dot)
    const bound = f?.bind.get(head)
    if (bound !== undefined) return join(bound, dot < 0 ? '' : lower.slice(dot + 1))
    // instance の名前は、頭の部分が一致すれば今の名前空間の中（instance(filter) なら filter.x も）
    if (ns && (f?.instance.has(lower) || f?.instance.has(head))) return join(ns, lower)
    return this.ctx.alias.get(lower) ?? lower
  }

  /** 関数を、名前空間と * の引数の名前空間ごとに書き出す（同じ組は使い回す） */
  private spec(fn: FnDef, ns: string, bind: Map<string, string>): string {
    const key = `${fn.name.toLowerCase()}/${fn.params.length}|${ns}|${[...bind].map(([k, v]) => `${k}=${v}`).join(',')}`
    const have = this.ctx.specs.get(key)
    if (have) return have
    const name = `f_${safe(fn.name)}_${this.ctx.specs.size}`
    this.ctx.specs.set(key, name)
    const locals = new Map<string, string>()
    for (const p of [...fn.params.filter((p) => !fn.stars.has(p.toLowerCase())), ...fn.locals]) locals.set(p.toLowerCase(), `l_${safe(p)}`)
    const statics = new Map(fn.statics.map((x) => [x.toLowerCase(), `${fn.name.toLowerCase()}.static.${x.toLowerCase()}`]))
    const g = new Gen(this.ctx, { self: `${fn.name.toLowerCase()}/${fn.params.length}`, ns, locals, statics, instance: new Set(fn.instance.map((x) => x.toLowerCase())), bind })
    const { code, result } = g.body(fn.body)
    const params = fn.params.filter((p) => !fn.stars.has(p.toLowerCase())).map((p) => `l_${safe(p)}`)
    const decl = [...new Set(fn.locals.map((l) => `l_${safe(l)}`))].filter((l) => !params.includes(l)).map((l) => `${l}=0`)
    this.ctx.code.push(`function ${name}(${params.join(',')}){${decl.length ? `let ${decl.join(',')};` : ''}${code}return ${result};}`)
    return name
  }

  /** 値を一時変数に入れる（後ろの文で値が変わるのを防ぐ） */
  private keep(c: Code): Code {
    if (/^[\d.e+-]+$/.test(c.e)) return c
    const t = this.temp()
    return { s: `${c.s}${t}=${c.e};`, e: t }
  }

  /** 並べた式を、順に実行して値をそろえる（どれかが文を持てば、前の値を一時変数に取っておく） */
  private all(nodes: Node[]): { s: string; e: string[] } {
    const cs = nodes.map((n) => this.gen(n))
    let s = ''
    const e: string[] = []
    cs.forEach((c, i) => {
      const later = cs.slice(i + 1).some((x) => x.s)
      const k = later ? this.keep(c) : c
      s += k.s
      e.push(k.e)
    })
    return { s, e }
  }

  gen(n: Node): Code {
    switch (n.t) {
      case 'num':
        return { s: '', e: Number.isFinite(n.v) ? String(n.v) : '0' }
      case 'raw':
        return { s: '', e: n.e }
      case 'str': {
        let k = this.ctx.strings.indexOf(n.v)
        if (k < 0) k = this.ctx.strings.push(n.v) - 1
        return { s: '', e: String(STR_BASE + k) }
      }
      case 'var':
        return { s: '', e: this.varName(n.n) }
      case 'mem': {
        const { s, e } = this.all([n.base, n.idx])
        return { s, e: `M[ix(${e[0]}+${e[1]})]` }
      }
      case 'gmem': {
        const c = this.gen(n.idx)
        return { s: c.s, e: `G[gix(${c.e})]` }
      }
      case 'seq': {
        if (!n.list.length) return { s: '', e: '0' }
        let s = ''
        let e = '0'
        n.list.forEach((x, i) => {
          const c = this.gen(x)
          s += c.s
          if (i < n.list.length - 1) s += `${c.e};`
          else e = c.e
        })
        return { s, e }
      }
      case 'un': {
        const c = this.gen(n.a)
        if (n.op === '-') return { s: c.s, e: `(-${c.e})` }
        if (n.op === '+') return c
        return { s: c.s, e: `(T(${c.e})?0:1)` }
      }
      case 'bin':
        return this.binary(n.op, n.a, n.b)
      case 'tern': {
        const c = this.gen(n.c)
        const a = this.gen(n.a)
        const b = n.b ? this.gen(n.b) : { s: '', e: '0' }
        if (!a.s && !b.s) return { s: c.s, e: `(T(${c.e})?${a.e}:${b.e})` }
        const t = this.temp()
        return { s: `${c.s}if(T(${c.e})){${a.s}${t}=${a.e};}else{${b.s}${t}=${b.e};}`, e: t }
      }
      case 'asg':
        return this.assign(n.op, n.target, n.v)
      case 'while2': {
        const c = this.gen(n.c)
        const b = this.gen(n.body)
        const g = this.temp()
        return { s: `${g}=0;while(${g}++<1048576){${c.s}if(!T(${c.e}))break;${b.s}${b.e};}`, e: '0' }
      }
      case 'call':
        return this.call(n.n, n.args)
    }
  }

  private binary(op: string, an: Node, bn: Node): Code {
    if (op === '&&' || op === '||') {
      const a = this.gen(an)
      const b = this.gen(bn)
      if (!b.s) return { s: a.s, e: op === '&&' ? `(T(${a.e})&&T(${b.e})?1:0)` : `(T(${a.e})||T(${b.e})?1:0)` }
      const t = this.temp()
      return op === '&&'
        ? { s: `${a.s}${t}=0;if(T(${a.e})){${b.s}${t}=T(${b.e})?1:0;}`, e: t }
        : { s: `${a.s}${t}=1;if(!T(${a.e})){${b.s}${t}=T(${b.e})?1:0;}`, e: t }
    }
    const { s, e } = this.all([an, bn])
    const [a, b] = e
    const ex: Record<string, string> = {
      '+': `(${a}+${b})`,
      '-': `(${a}-${b})`,
      '*': `(${a}*${b})`,
      '/': `(${a}/${b})`,
      '%': `mod(${a},${b})`,
      '^': `Math.pow(${a},${b})`,
      '|': `((${a})|(${b}))`,
      '&': `((${a})&(${b}))`,
      '~': `((${a})^(${b}))`,
      '<<': `((${a})<<(${b}))`,
      '>>': `((${a})>>(${b}))`,
      '<': `(${a}<${b}?1:0)`,
      '>': `(${a}>${b}?1:0)`,
      '<=': `(${a}<=${b}?1:0)`,
      '>=': `(${a}>=${b}?1:0)`,
      '==': `(Math.abs(${a}-${b})<1e-5?1:0)`,
      '!=': `(Math.abs(${a}-${b})<1e-5?0:1)`,
      '===': `(${a}===${b}?1:0)`,
      '!==': `(${a}!==${b}?1:0)`,
    }
    return { s, e: ex[op] }
  }

  private assign(op: string, target: Node, value: Node): Code {
    // (c ? a : b) = v は、条件で選んだ方に入れる（値は一度だけ計算する）
    if (target.t === 'tern' && target.b) {
      const v = this.keep(this.gen(value))
      const c = this.gen(target.c)
      const a = this.assign(op, target.a, { t: 'raw', e: v.e })
      const b = this.assign(op, target.b, { t: 'raw', e: v.e })
      const r = this.temp()
      return { s: `${v.s}${c.s}if(T(${c.e})){${a.s}${r}=${a.e};}else{${b.s}${r}=${b.e};}`, e: r }
    }
    const val = this.gen(value)
    const apply = (cur: string, v: string) =>
      ({
        '=': v,
        '+=': `${cur}+${v}`,
        '-=': `${cur}-${v}`,
        '*=': `${cur}*${v}`,
        '/=': `${cur}/${v}`,
        '%=': `mod(${cur},${v})`,
        '^=': `Math.pow(${cur},${v})`,
        '|=': `(${cur})|(${v})`,
        '&=': `(${cur})&(${v})`,
        '~=': `(${cur})^(${v})`,
      })[op] ?? v
    if (target.t === 'var') {
      const name = this.varName(target.n)
      return { s: val.s, e: `(${name}=${apply(name, val.e)})` }
    }
    // spl(n) と slider(n) は、番号で決まる変数に入れる
    if (target.t === 'call') {
      const fn = target.n.toLowerCase() === 'spl' ? 'spl' : 'slider'
      const idx = this.gen(target.args[0] ?? { t: 'num', v: 0 })
      const t = this.temp()
      const k = this.keep(idx)
      return { s: k.s + val.s, e: `(${t}=${apply(`get${fn}(${k.e})`, val.e)},set${fn}(${k.e},${t}))` }
    }
    // メモリは番地を先に決める
    const addr = target.t === 'mem' ? this.all([target.base, target.idx]) : null
    const t = this.temp()
    const arr = target.t === 'mem' ? 'M' : 'G'
    const s = target.t === 'mem' ? `${addr!.s}${t}=ix(${addr!.e[0]}+${addr!.e[1]});` : (() => {
      const c = this.gen((target as { idx: Node }).idx)
      return `${c.s}${t}=gix(${c.e});`
    })()
    return { s: s + val.s, e: `(${arr}[${t}]=${apply(`${arr}[${t}]`, val.e)})` }
  }

  private call(raw: string, args: Node[]): Code {
    const name = raw.toLowerCase()
    if (name === 'loop') {
      const n = this.gen(args[0] ?? { t: 'num', v: 0 })
      const b = this.gen(args[1] ?? { t: 'num', v: 0 })
      const c = this.temp()
      return { s: `${n.s}${c}=Math.min(1048576,Math.floor(${n.e}));while(${c}-->0){${b.s}${b.e};}`, e: '0' }
    }
    if (name === 'while') {
      const b = this.gen(args[0] ?? { t: 'num', v: 0 })
      const g = this.temp()
      const r = this.temp()
      return { s: `${g}=0;do{${b.s}${r}=${b.e};}while(T(${r})&&${g}++<1048576);`, e: '0' }
    }
    // @serialize: file_var(h, 変数) は書くときは値を出し、読むときは変数に入れる（SER は compile.ts の出し入れ）
    if (name === 'file_var') {
      const target = args[1]
      if (target?.t === 'var') {
        const v = this.varName(target.n)
        return { s: '', e: `(SER.w?(SER.buf.push(${v}),1):(${v}=SER.rd(),1))` }
      }
      if (target?.t === 'mem') {
        const { s, e } = this.all([target.base, target.idx])
        const t = this.temp()
        return { s: `${s}${t}=ix(${e[0]}+${e[1]});`, e: `(SER.w?(SER.buf.push(M[${t}]),1):(M[${t}]=SER.rd(),1))` }
      }
      return { s: '', e: '0' }
    }
    if (name === 'file_mem') {
      const { s, e } = this.all(args.slice(1, 3))
      return { s, e: `fmem(${e[0] ?? 0},${e[1] ?? 0})` }
    }
    if (name === 'file_avail') return { s: '', e: '(SER.w?-1:SER.buf.length-SER.pos)' }
    // @gfx の描画（gfx_rect など）は、描画の部品 GFX を呼ぶ（音の処理の側では何もしない）。結果を変数に書き戻すものは、返った配列から入れる
    // 名前空間の付いた呼び出し（obj.gfx_x() など）と、利用者が定義した関数は除く
    const self = this.frame?.self === `${name}/${args.length}`
    if (name.startsWith('gfx_') && !name.includes('.') && (self || (!this.fns.has(name) && !this.fns.has(`${name}/${args.length}`)))) {
      const refs = GFX_REFS[name] ?? []
      const values = args.filter((_, i) => !refs.includes(i))
      const { s, e } = this.all(values)
      const call = `GFX.${name.slice(4)}(${e.join(',')})`
      const targets = refs.map((i) => args[i]).filter((a): a is { t: 'var'; n: string } => a?.t === 'var')
      if (!targets.length) return { s, e: call }
      const t = this.temp()
      return { s: `${s}${t}=${call}||[];${targets.map((a, k) => `${this.varName(a.n)}=${t}[${k}]??0;`).join('')}`, e: '1' }
    }
    const dot = name.lastIndexOf('.')
    const base = dot < 0 ? name : name.slice(dot + 1)
    const fn = self ? undefined : (this.fns.get(`${base}/${args.length}`) ?? this.fns.get(base))
    if (fn) {
      // obj.f() は obj の名前空間で、this.f() は今の名前空間で呼ぶ。* の引数は、渡した変数の名前を名前空間にする
      const ns = dot < 0 ? '' : this.resolve(name.slice(0, dot))
      const bind = new Map<string, string>()
      const values: Node[] = []
      fn.params.forEach((p, i) => {
        const a = args[i]
        if (fn.stars.has(p.toLowerCase())) bind.set(p.toLowerCase(), a?.t === 'var' ? this.resolve(a.n.toLowerCase()) : '')
        else values.push(a ?? { t: 'num', v: 0 })
      })
      const { s, e } = this.all(values)
      return { s, e: `${this.spec(fn, ns, bind)}(${e.join(',')})` }
    }
    const { s, e } = this.all(args)
    const b = BUILTIN[name]
    if (b) return { s, e: b(e) }
    // 対応しない関数（文字列や画面のもの）は 0。引数の式は実行する
    return { s: s + e.map((x) => `${x};`).join(''), e: '0' }
  }
}

export const globalName = (n: string) => `g_${safe(n)}`
