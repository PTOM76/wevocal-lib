// JSFX（REAPER のエフェクト。EEL2 のテキスト）を WeVocal の FX プラグイン（processor 方式）のパッケージにする。
// 音の処理（@init、@slider、@block、@sample）を JS に変換して AudioWorklet で動かす。つまみは slider の行から作る。@gfx の画面は使わない（つまみの自動の画面になる）
import { PluginError } from '../validate'
import type { PluginPackage } from '../external'
import { processorName, type PluginManifest } from '../../../../plugin-sdk'
import { compileJsfx, parseJsfx, type JsfxInfo, type JsfxSlider } from './compile'

export { parseJsfx, compileJsfx } from './compile'

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'jsfx'

async function sha(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 画面に出すスライダー（名前が - で始まるものは出さない） */
const visible = (info: JsfxInfo) => info.sliders.filter((s) => !s.hidden)

/** processor のソース（変換した処理を、AudioWorkletProcessor で 128 サンプルずつ回す） */
function processorSource(id: string, info: JsfxInfo, body: string): string {
  const shown = visible(info)
  const descriptors = shown.map((s) => ({ name: `s${s.index}`, defaultValue: s.default, minValue: Math.min(s.min, s.max, s.default), maxValue: Math.max(s.min, s.max, s.default), automationRate: 'k-rate' }))
  const defaults = info.sliders.map((s) => [s.index, s.default])
  return `// JSFX「${info.desc.replace(/[\r\n]/g, ' ')}」を変換したもの
const make = ${body};
class JsfxProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() { return ${JSON.stringify(descriptors)} }
  constructor(o) {
    super(o)
    this.ids = ${JSON.stringify(shown.map((s) => [s.index, `s${s.index}`]))}
    this.last = {}
    this.paused = false
    this.failed = false
    try {
      this.fx = make()
      this.fx.env(sampleRate, 128)
      for (const [i, v] of ${JSON.stringify(defaults)}) this.fx.setSlider(i, v)
      this.fx.init()
      this.fx.slider()
    } catch (e) { this.fail(e) }
    this.port.onmessage = (e) => { if (e.data && '__wevocalPause' in e.data) this.paused = !!e.data.__wevocalPause }
  }
  fail(e) {
    this.failed = true
    this.port.postMessage({ __wevocalError: 'jsfx: ' + (e && e.message || e) })
  }
  process(inputs, outputs, parameters) {
    const out = outputs[0], inp = inputs[0] || []
    const L = out[0], R = out[1] || out[0]
    if (!L) return true
    const iL = inp[0], iR = inp[1] || inp[0]
    if (iL) L.set(iL); else L.fill(0)
    if (out[1]) { if (iR) out[1].set(iR); else out[1].fill(0) }
    if (this.paused || this.failed) return true
    try {
      let changed = false
      for (const [i, id] of this.ids) {
        const p = parameters[id]
        const v = p ? p[0] : undefined
        if (v !== undefined && v !== this.last[id]) { this.last[id] = v; this.fx.setSlider(i, v); changed = true }
      }
      if (changed) this.fx.slider()
      const n = L.length
      this.fx.env(sampleRate, n)
      this.fx.block()
      for (let i = 0; i < n; i++) this.fx.sample(L, R, i)
    } catch (e) { this.fail(e) }
    return true
  }
}
registerProcessor(${JSON.stringify(processorName(id))}, JsfxProcessor)
`
}

/** スライダーをつまみにする（選択肢があれば選択肢のつまみ） */
function paramOf(s: JsfxSlider, lang: Record<string, Record<string, string>>): PluginManifest['params'][number] {
  const id = `s${s.index}`
  const key = `param.${id}`
  for (const l of Object.values(lang)) l[key] = s.name
  const choices = s.choices?.length ? s.choices.map((c, k) => {
    const ck = `${key}.c${k}`
    for (const l of Object.values(lang)) l[ck] = c
    return ck
  }) : undefined
  const min = Math.min(s.min, s.max, s.default)
  const max = Math.max(s.min, s.max, s.default)
  return {
    id,
    name: key,
    min,
    max,
    default: s.default,
    ...(s.step > 0 ? { step: s.step } : { step: (max - min) / 1000 || 0.001 }),
    ...(choices ? { choices } : {}),
    ...(!choices && s.step === 1 && min === 0 && max === 1 ? { toggle: true } : {}),
  }
}

/** JSFX のテキストからパッケージを作る。変換できないとき、動かして止まるときは PluginError('jsfx') */
export async function jsfxPackage(text: string, fileName: string): Promise<PluginPackage> {
  let info: JsfxInfo
  let body: string
  let latency = 0
  try {
    info = parseJsfx(text)
    body = compileJsfx(info)
    // 一度動かして、変換の誤りを見つける。遅れ（pdc_delay）もここで読む
    const fx = (new Function(`return ${body}`)() as () => { env(sr: number, bs: number): void; setSlider(i: number, v: number): void; init(): void; slider(): void; block(): void; sample(L: Float32Array, R: Float32Array, i: number): void; latency(): number })()
    fx.env(48000, 128)
    for (const s of info.sliders) fx.setSlider(s.index, s.default)
    fx.init()
    fx.slider()
    fx.block()
    const L = new Float32Array(128)
    const R = new Float32Array(128)
    for (let i = 0; i < 128; i++) fx.sample(L, R, i)
    latency = Math.max(0, Math.round(fx.latency()) || 0)
  } catch (e) {
    console.error('Failed to convert JSFX', { fileName, error: e })
    throw new PluginError('jsfx', e instanceof Error ? e.message : String(e))
  }
  const name = info.desc || fileName.replace(/\.(jsfx|txt|eel)$/i, '').split(/[\\/]/).pop() || 'JSFX'
  const id = `jsfx.${slug(name)}-${await sha(text)}`
  const lang: Record<string, Record<string, string>> = { ja_jp: { name }, en_us: { name } }
  const params = visible(info).map((s) => paramOf(s, lang))
  const manifest: PluginManifest = {
    id,
    api: 1,
    kind: 'fx',
    format: 'wevocal',
    version: '1.0.0',
    author: 'JSFX',
    name: 'name',
    tail: 4,
    ...(latency ? { latency } : {}),
    permissions: [],
    params,
    processor: 'processor.js',
    lang,
  }
  return { manifest, processor: processorSource(id, info, body) }
}

/** ファイル（File）から */
export async function jsfxPackageFromFile(file: File): Promise<PluginPackage> {
  return jsfxPackage(await file.text(), file.name)
}

/** URL（.jsfx のテキスト）から */
export async function jsfxPackageFromUrl(url: string): Promise<PluginPackage> {
  const res = await fetch(new URL(url, location.href)).catch(() => null)
  if (!res?.ok) throw new PluginError('fetch')
  return jsfxPackage(await res.text(), decodeURIComponent(url.split('/').pop()?.split('?')[0] ?? 'effect.jsfx'))
}