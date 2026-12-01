// JSFX のファイルを読み、つまみ（slider の行）と、各区切り（@init、@slider、@block、@sample、@serialize）を JS に変換した processor のソースを作る
import { Parser, Gen, globalName, newContext, STR_BASE, type FnDef, type Node } from './eel'

export interface JsfxSlider {
  /** slider1 なら 1 */
  index: number
  /** 名前で書いたスライダーの変数（slider1:gain=0<…> の gain） */
  variable?: string
  default: number
  min: number
  max: number
  step: number
  /** {A,B,C} の選択肢 */
  choices?: string[]
  name: string
  /** 名前が - で始まるものは画面に出さない */
  hidden: boolean
}

export interface JsfxInfo {
  desc: string
  sliders: JsfxSlider[]
  /** 区切りの名前（init、slider など）→ 中身 */
  sections: Record<string, string>
  /** 対応しないもの（@gfx など） */
  unsupported: string[]
  /** import で取り込むファイル（Effects からの相対か、このファイルからの相対） */
  imports: string[]
  /** @gfx の画面の大きさ（@gfx 620 460。書いていなければ無い） */
  gfxSize?: [number, number]
}

/** slider1:gain=0<-12,12,0.1{A,B}>-Gain (dB) */
function parseSlider(index: number, rest: string): JsfxSlider | null {
  // ファイルを選ぶスライダー（/path:default:name）は扱わない
  if (rest.trim().startsWith('/')) return null
  const m = /^\s*(?:([a-zA-Z_][\w.]*)\s*=\s*)?(-?[\d.eE+-]+)\s*(?:<([^>]*)>)?\s*(.*)$/.exec(rest)
  if (!m) return null
  const def = Number(m[2])
  let min = 0
  let max = 1
  let step = 0
  let choices: string[] | undefined
  if (m[3] !== undefined) {
    const range = m[3]
    const brace = /\{([^}]*)\}/.exec(range)
    if (brace) choices = brace[1].split(',').map((s) => s.trim())
    const nums = range.replace(/\{[^}]*\}/, '').split(',').map((s) => s.trim())
    min = Number(nums[0] ?? 0) || 0
    max = Number(nums[1] ?? 1)
    if (!Number.isFinite(max)) max = 1
    step = Number(nums[2] ?? 0) || 0
  } else {
    min = Math.min(0, def)
    max = Math.max(1, def)
  }
  let name = m[4].trim()
  const hidden = name.startsWith('-')
  if (hidden) name = name.slice(1).trim()
  return { index, variable: m[1], default: Number.isFinite(def) ? def : 0, min, max, step, choices, name: name || `slider${index}`, hidden }
}

export function parseJsfx(source: string): JsfxInfo {
  const text = preprocess(source)
  const sliders: JsfxSlider[] = []
  const sections: Record<string, string> = {}
  const unsupported: string[] = []
  const imports: string[] = []
  let gfxSize: [number, number] | undefined
  let desc = ''
  let current: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const sec = /^@(\w+)/.exec(raw)
    if (sec) {
      current = sec[1].toLowerCase()
      sections[current] ??= ''
      const size = /^@gfx\s+(\d+)\s+(\d+)/i.exec(raw)
      if (size) gfxSize = [Number(size[1]), Number(size[2])]
      if (!['init', 'slider', 'block', 'sample', 'serialize', 'gfx'].includes(current) && !unsupported.includes(`@${current}`)) unsupported.push(`@${current}`)
      continue
    }
    if (current) {
      sections[current] += `${raw}\n`
      continue
    }
    const line = raw.trim()
    const d = /^desc:\s*(.*)$/i.exec(line)
    if (d) desc ||= d[1].trim()
    const s = /^slider(\d+):(.*)$/i.exec(line)
    if (s) {
      const sl = parseSlider(Number(s[1]), s[2])
      if (sl) sliders.push(sl)
    }
    const imp = /^import\s+(.+)$/i.exec(line)
    if (imp) imports.push(imp[1].trim())
  }
  return { desc, sliders: sliders.sort((a, b) => a.index - b.index), sections, unsupported, imports, gfxSize }
}

/** @gfx が読み書きする変数（描画の部品と、画面のマウス） */
export const GFX_VARS = ['gfx_r', 'gfx_g', 'gfx_b', 'gfx_a', 'gfx_a2', 'gfx_x', 'gfx_y', 'gfx_w', 'gfx_h', 'gfx_mode', 'gfx_clear', 'gfx_dest', 'gfx_texth', 'gfx_ext_retina', 'mouse_x', 'mouse_y', 'mouse_cap', 'mouse_wheel', 'mouse_hwheel']

/** EEL2 の区切りを読み、関数の定義をまとめる（関数はどの区切りで定義してもよい。先に読んだ区切りの関数を、後の区切りで使える） */
function parseSections(info: JsfxInfo) {
  let fns = new Map<string, FnDef>()
  const bodies: Record<string, Node> = {}
  for (const name of ['init', 'slider', 'block', 'sample', 'serialize', 'gfx']) {
    const src = info.sections[name]
    if (src === undefined) continue
    // @gfx は変換できなくても、画面なし（つまみの自動の画面）にして音の処理は使えるようにする
    if (name === 'gfx') {
      try {
        const r = Parser.parse(src, new Map(fns))
        fns = r.fns
        bodies[name] = r.body
      } catch (e) {
        console.warn('JSFX: @gfx is not supported', e)
      }
      continue
    }
    const r = Parser.parse(src, fns)
    fns = r.fns
    bodies[name] = r.body
  }
  return { fns, bodies }
}

/**
 * 処理の本体（関数を返す式）。返す関数を呼ぶと、区切りの関数とスライダーの出し入れをまとめたものが返る。
 * processor の中と、テストで使う
 */
/** JSFX のメモリの大きさ（64 ビットの小数の数） */
export const JSFX_MEMORY = 1 << 20

/** 再生している JSFX の、共有のメモリ（プラグインの id → メモリと変数。画面が音の処理の状態を描くのに使う。最後に作ったもの） */
export const jsfxShared = new Map<string, { M: SharedArrayBuffer; V: SharedArrayBuffer }>()

export function compileJsfx(info: JsfxInfo, memory = JSFX_MEMORY): string {
  const { fns, bodies } = parseSections(info)
  const alias = new Map<string, string>()
  for (const s of info.sliders) if (s.variable) alias.set(`slider${s.index}`, s.variable.toLowerCase())
  const ctx = newContext(fns, alias)
  const globals = ctx.globals
  for (const g of ['g_spl0', 'g_spl1', 'g_srate', 'g_samplesblock', 'g_num_ch', 'g_tempo', 'g_play_state', 'g_play_position', 'g_beat_position', 'g_pdc_delay']) globals.add(g)
  const sliderVar = (i: number) => globalName(alias.get(`slider${i}`) ?? `slider${i}`)
  for (let i = 1; i <= 64; i++) globals.add(sliderVar(i))
  const section = (name: string) => {
    const body = bodies[name]
    if (!body) return `function s_${name}(){}`
    const { code, result } = new Gen(ctx).body(body)
    return `function s_${name}(){${code}${result};}`
  }
  for (const v of GFX_VARS) globals.add(globalName(v))
  const sections = ['init', 'slider', 'block', 'sample', 'serialize', 'gfx'].map(section)
  const sliderCases = Array.from({ length: 64 }, (_, k) => `case ${k + 1}:return ${sliderVar(k + 1)};`).join('')
  const setAny = Array.from({ length: 64 }, (_, k) => `case ${k + 1}:${sliderVar(k + 1)}=v;break;`).join('')
  const setCases = info.sliders.map((s) => `case ${s.index}:${sliderVar(s.index)}=v;break;`).join('')
  // 大域の変数は V の要素にする（共有のメモリに置けるように。音の処理と画面で同じ値を見る）
  const index = new Map([...globals].map((g, i) => [g, i]))
  const toV = (code: string) => code.replace(/\bg_[a-z0-9_$]+/g, (m) => (index.has(m) ? `V[${index.get(m)}]` : m))
  const rest = `const getspl=(i)=>{i=Math.floor(i);return i==0?g_spl0:i==1?g_spl1:0};
const setspl=(i,v)=>{i=Math.floor(i);if(i==0)g_spl0=v;else if(i==1)g_spl1=v;return v};
function setslider(i,v){switch(Math.floor(i)){${setAny}}return v}
let GFX=new Proxy({},{get:()=>()=>0});
function getslider(i){switch(Math.floor(i)){${sliderCases}}return 0}
${ctx.code.join('\n')}
${sections.join('\n')}
return{
  init:s_init,slider:s_slider,block:s_block,serialize:s_serialize,
  sample(L,R,i){g_spl0=L[i];g_spl1=R[i];s_sample();L[i]=g_spl0;R[i]=g_spl1;},
  setSlider(i,v){switch(i){${setCases}}},
  env(sr,bs){g_srate=sr;g_samplesblock=bs;g_num_ch=2;},
  latency(){return g_pdc_delay},
  // @gfx（画面用のインスタンスだけが使う。音の処理の側では GFX は何もしない）
  gfx:s_gfx,hasGfx:${bodies.gfx ? 'true' : 'false'},gfxSize:${JSON.stringify(info.gfxSize ?? null)},
  bindGfx(g){GFX=g},sget,fmt,sliderValue(i){return getslider(i)},
  gfxVars:{${GFX_VARS.map((v) => `get ${v}(){return ${globalName(v)}},set ${v}(x){${globalName(v)}=x}`).join(',')}},
  hasSerialize:${bodies.serialize ? 'true' : 'false'},
  save(){SER.w=true;SER.buf=[];SER.pos=0;s_serialize();return Float64Array.from(SER.buf)},
  load(a){SER.w=false;SER.buf=Array.from(a);SER.pos=0;s_serialize();SER.w=true;SER.buf=[]},
  memory:M,
  // 共有のメモリ（音の処理の側が作り、画面の側に渡す）
  shared:{M:M.buffer,V:V.buffer},
};`
  return `(function(shared){
${runtime(memory, ctx.strings)}
const NV=${index.size};const V=shared&&shared.V?new Float64Array(shared.V):new Float64Array(NV);
${toV(rest)}
})`
}

/** 実行時の部品（メモリ、真偽、余り、メモリの操作、@serialize の出し入れ、文字列と printf） */
function runtime(memory: number, strings: string[]): string {
  return `const N=${memory};const M=shared&&shared.M?new Float64Array(shared.M):new Float64Array(N+1);const G=new Float64Array(65537);
const ix=(i)=>{i=Math.floor(i+1e-5);return i>=0&&i<N?i:N};
const gix=(i)=>{i=Math.floor(i+1e-5);return i>=0&&i<65536?i:65536};
const T=(x)=>Math.abs(x)>1e-5;
const sqr=(x)=>x*x;
const mod=(a,b)=>{a=Math.trunc(a);b=Math.trunc(b);return b?a%b:0};
const memset=(d,v,n)=>{d=ix(d);n=Math.max(0,Math.min(Math.floor(n),N-d));M.fill(v,d,d+n);return d};
const memcpy=(d,s,n)=>{d=ix(d);s=ix(s);n=Math.max(0,Math.min(Math.floor(n),N-d,N-s));M.copyWithin(d,s,s+n);return d};
const memsetv=(d,vs)=>{d=Math.floor(d);vs.forEach((v,k)=>{M[ix(d+k)]=v});return 0};
const memgetv=(d,n)=>0;
const SER={w:true,buf:[],pos:0,rd(){return this.pos<this.buf.length?this.buf[this.pos++]:0}};
const fmem=(d,n)=>{d=Math.floor(d);n=Math.max(0,Math.floor(n));for(let k=0;k<n;k++){const a=ix(d+k);if(SER.w)SER.buf.push(M[a]);else M[a]=SER.rd()}return n};
const STR=${JSON.stringify(strings)};const STRM=new Map();const OUT=[];
const sget=(i)=>{i=Math.floor(i);if(STRM.has(i))return STRM.get(i);const k=i-${STR_BASE};return k>=0&&k<STR.length?STR[k]:''};
const fmt=(a)=>{let n=1;return sget(a[0]).replace(/%([-+ 0#]*)(\\d*)(?:\\.(\\d+))?([diuxXfFgGeEsc%])/g,(m,fl,w,p,c)=>{if(c==='%')return '%';const v=a[n++]??0;let s;const pr=p===undefined?undefined:Number(p);
switch(c){case 'd':case 'i':case 'u':s=String(Math.trunc(v));break;case 'x':s=(Math.trunc(v)>>>0).toString(16);break;case 'X':s=(Math.trunc(v)>>>0).toString(16).toUpperCase();break;
case 'f':case 'F':s=v.toFixed(pr??6);break;case 'e':case 'E':s=v.toExponential(pr??6).replace(/e([+-])(\\d)$/,'e$10$2');if(c==='E')s=s.toUpperCase();break;
case 'g':case 'G':s=String(Number(v.toPrecision(pr||6)));break;case 's':s=sget(v);if(pr!==undefined)s=s.slice(0,pr);break;case 'c':s=String.fromCharCode(Math.trunc(v));break}
if(fl.includes('+')&&c!=='s'&&v>=0)s='+'+s;const width=Number(w||0);if(s.length<width){if(fl.includes('-'))s=s.padEnd(width);else if(fl.includes('0')&&c!=='s'){const neg=/^[-+]/.test(s)?s[0]:'';s=neg+s.slice(neg.length).padStart(width-neg.length,'0')}else s=s.padStart(width)}return s})};
const prf=(a)=>{OUT.push(fmt(a));return 0};
const sprf=(a)=>{STRM.set(Math.floor(a[0]),fmt(a.slice(1)));return a[0]};
const strl=(i)=>sget(i).length;`
}

/** 前処理（<? … ?>）を動かし、printf で出した文字で置き換える（かたまりの間で変数と関数は共有する） */
export function preprocess(text: string): string {
  if (!text.includes('<?')) return text
  const parts = text.split(/<\?([\s\S]*?)\?>/)
  if (parts.some((p, i) => i % 2 === 0 && p.includes('<?'))) throw new Error('JSFX の前処理（<? ?>）が閉じていません')
  let fns = new Map<string, FnDef>()
  const bodies: Node[] = []
  for (let i = 1; i < parts.length; i += 2) {
    const r = Parser.parse(parts[i], fns)
    fns = r.fns
    bodies.push(r.body)
  }
  const ctx = newContext(fns, new Map())
  const blocks = bodies.map((b, k) => {
    const { code, result } = new Gen(ctx).body(b)
    return `function b${k}(){OUT.length=0;${code}${result};return OUT.join('')}`
  })
  for (const g of ['g_spl0', 'g_spl1', 'g_srate']) ctx.globals.add(g)
  const src = `(function(){const shared=null;${runtime(1 << 16, ctx.strings)}
let ${[...ctx.globals].map((g) => `${g}=0`).join(',')};g_srate=48000;
const getspl=()=>0,setspl=(i,v)=>v,getslider=()=>0,setslider=(i,v)=>v;
${ctx.code.join('\n')}
${blocks.join('\n')}
return [${blocks.map((_, k) => `b${k}()`).join(',')}];
})`
  const out = (new Function(`return ${src}`)() as () => string[])()
  return parts.map((p, i) => (i % 2 === 0 ? p : out[(i - 1) / 2])).join('')
}