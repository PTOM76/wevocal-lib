// JSFX のファイルを読み、つまみ（slider の行）と、各区切り（@init、@slider、@block、@sample、@serialize）を JS に変換した processor のソースを作る
import { Parser, Gen, genFunction, globalName, type FnDef, type Node } from './eel'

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

export function parseJsfx(text: string): JsfxInfo {
  // EEL2 の前処理（<? … ?>。読み込むときにコードを作る）には対応しない
  if (/<\?/.test(text.replace(/^\s*\/\/.*$/gm, ''))) throw new Error('JSFX の前処理（<? ?>）には対応していません')
  const sliders: JsfxSlider[] = []
  const sections: Record<string, string> = {}
  const unsupported: string[] = []
  const imports: string[] = []
  let desc = ''
  let current: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const sec = /^@(\w+)/.exec(raw)
    if (sec) {
      current = sec[1].toLowerCase()
      sections[current] ??= ''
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
  if (sections.gfx !== undefined) unsupported.push('@gfx')
  return { desc, sliders: sliders.sort((a, b) => a.index - b.index), sections, unsupported, imports }
}

/** EEL2 の区切りを読み、関数の定義をまとめる（関数はどの区切りで定義してもよい。先に読んだ区切りの関数を、後の区切りで使える） */
function parseSections(info: JsfxInfo) {
  let fns = new Map<string, FnDef>()
  const bodies: Record<string, Node> = {}
  for (const name of ['init', 'slider', 'block', 'sample', 'serialize']) {
    const src = info.sections[name]
    if (src === undefined) continue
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
export function compileJsfx(info: JsfxInfo, memory = 1 << 20): string {
  const { fns, bodies } = parseSections(info)
  const alias = new Map<string, string>()
  for (const s of info.sliders) if (s.variable) alias.set(`slider${s.index}`, s.variable.toLowerCase())
  const globals = new Set<string>(['g_spl0', 'g_spl1', 'g_srate', 'g_samplesblock', 'g_num_ch', 'g_tempo', 'g_play_state', 'g_play_position', 'g_beat_position', 'g_pdc_delay'])
  const sliderVar = (i: number) => globalName(alias.get(`slider${i}`) ?? `slider${i}`)
  for (let i = 1; i <= 64; i++) globals.add(sliderVar(i))
  const functions = [...fns.values()].map((f) => genFunction(f, fns, alias, globals))
  const section = (name: string) => {
    const body = bodies[name]
    if (!body) return `function s_${name}(){}`
    const g = new Gen(fns, alias)
    const { code, result } = g.body(body)
    for (const x of g.globals) globals.add(x)
    return `function s_${name}(){${code}${result};}`
  }
  const sections = ['init', 'slider', 'block', 'sample', 'serialize'].map(section)
  const sliderCases = Array.from({ length: 64 }, (_, k) => `case ${k + 1}:return ${sliderVar(k + 1)};`).join('')
  const setAny = Array.from({ length: 64 }, (_, k) => `case ${k + 1}:${sliderVar(k + 1)}=v;break;`).join('')
  const setCases = info.sliders.map((s) => `case ${s.index}:${sliderVar(s.index)}=v;break;`).join('')
  return `(function(){
const N=${memory};const M=new Float64Array(N+1);const G=new Float64Array(65537);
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
let ${[...globals].map((g) => `${g}=0`).join(',')};
const getspl=(i)=>{i=Math.floor(i);return i==0?g_spl0:i==1?g_spl1:0};
const setspl=(i,v)=>{i=Math.floor(i);if(i==0)g_spl0=v;else if(i==1)g_spl1=v;return v};
function setslider(i,v){switch(Math.floor(i)){${setAny}}return v}
function getslider(i){switch(Math.floor(i)){${sliderCases}}return 0}
${functions.join('\n')}
${sections.join('\n')}
return{
  init:s_init,slider:s_slider,block:s_block,serialize:s_serialize,
  sample(L,R,i){g_spl0=L[i];g_spl1=R[i];s_sample();L[i]=g_spl0;R[i]=g_spl1;},
  setSlider(i,v){switch(i){${setCases}}},
  env(sr,bs){g_srate=sr;g_samplesblock=bs;g_num_ch=2;},
  latency(){return g_pdc_delay},
  hasSerialize:${bodies.serialize ? 'true' : 'false'},
  save(){SER.w=true;SER.buf=[];SER.pos=0;s_serialize();return Float64Array.from(SER.buf)},
  load(a){SER.w=false;SER.buf=Array.from(a);SER.pos=0;s_serialize();SER.w=true;SER.buf=[]},
  memory:M,
};
})`
}
