// ネイティブ版の再生（リアルタイム）で、VST をネイティブ側（wevocal-lib/native）で動かす。AudioWorklet は 128 サンプルずつ入力を共有メモリの輪に書き、
// 専用の Worker が BLOCK ずつまとめてネイティブを呼んで（同期の XHR。1 回に約 3 ms）出力の輪に書く。AudioWorklet は DELAY 遅れで出力を読む。
// 書き出し（OfflineAudioContext）は待てないので使わない（エミュレーターで計算する）
import type { PluginPackage } from '../external'
import { nativeServer, type NativeServer } from '../../native'

/** Worker が一度にネイティブへ送る長さ */
const BLOCK = 1024
/** 出力の遅れ（サンプル）。呼び出しの時間と、Worker が起きるまでの余裕 */
export const NATIVE_DELAY = BLOCK * 2

/** ネイティブで動かせず、エミュレーターで動かしている VST（受け渡し口の遅れが無い。chainLatency が見る） */
export const emulatedVst = new Set<string>()
/** 輪の長さ（サンプル。BLOCK と遅れより十分長く） */
const RING = 16384

/** 輪の制御（Int32）: 0 書いた入力の位置、1 書いた出力の位置、2 止める、3 つまみが変わった回数 */
const CTRL = 4

const processorSource = (name: string, ids: string[], defaults: number[]) => `
class NativeRing extends AudioWorkletProcessor {
  static get parameterDescriptors() { return ${JSON.stringify(ids.map((id, i) => ({ name: id, defaultValue: defaults[i], minValue: 0, maxValue: 1, automationRate: 'k-rate' })))} }
  constructor(o) {
    super()
    const s = o.processorOptions
    this.ctrl = new Int32Array(s.ctrl)
    this.inL = new Float32Array(s.inL); this.inR = new Float32Array(s.inR)
    this.outL = new Float32Array(s.outL); this.outR = new Float32Array(s.outR)
    this.params = new Float32Array(s.params)
    this.ids = ${JSON.stringify(ids)}
    this.pos = 0
  }
  process(inputs, outputs, parameters) {
    const inp = inputs[0], out = outputs[0]
    const n = out[0].length, R = ${RING}
    for (let i = 0; i < this.ids.length; i++) this.params[i] = parameters[this.ids[i]][0]
    const l = inp[0], r = inp[1] || inp[0]
    for (let k = 0; k < n; k++) {
      const at = (this.pos + k) % R
      this.inL[at] = l ? l[k] : 0
      this.inR[at] = r ? r[k] : 0
    }
    this.pos += n
    Atomics.store(this.ctrl, 0, this.pos)
    Atomics.notify(this.ctrl, 0)
    // DELAY 前の分を読む（まだ届いていなければ無音）
    const from = this.pos - n - ${NATIVE_DELAY}
    const ready = Atomics.load(this.ctrl, 1)
    for (let k = 0; k < n; k++) {
      const f = from + k
      const ok = f >= 0 && f < ready
      const at = ((f % R) + R) % R
      out[0][k] = ok ? this.outL[at] : 0
      if (out[1]) out[1][k] = ok ? this.outR[at] : 0
    }
    return true
  }
}
registerProcessor('${name}', NativeRing)
`

/** Worker のソース。輪の入力が BLOCK たまるのを待ち、ネイティブで処理して出力の輪に書く */
const WORKER = `
let s
onmessage = (e) => {
  s = e.data
  const ctrl = new Int32Array(s.ctrl), inL = new Float32Array(s.inL), inR = new Float32Array(s.inR), outL = new Float32Array(s.outL), outR = new Float32Array(s.outR), params = new Float32Array(s.params)
  const R = ${RING}, B = ${BLOCK}
  const post = (path, body, type) => { const x = new XMLHttpRequest(); x.open('POST', s.base + path + (path.includes('?') ? '&' : '?') + 't=' + s.token, false); x.responseType = type || 'arraybuffer'; x.send(body); if (x.status !== 200) throw new Error(path + ' ' + x.status); return x.response }
  let id
  try {
    id = JSON.parse(post('/vst/open?sr=' + s.sampleRate + '&block=' + B + '&name=' + encodeURIComponent(s.name), s.dll, 'text')).id
    if (s.state) { const bin = atob(s.state); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); post('/vst/state?id=' + id, u) }
  } catch (err) { postMessage({ error: String(err) }); return }
  postMessage({ ready: true })
  let done = 0
  const body = new Float32Array(1 + params.length + B * 2)
  new Uint32Array(body.buffer, 0, 1)[0] = params.length
  while (Atomics.load(ctrl, 2) === 0) {
    const w = Atomics.load(ctrl, 0)
    if (w - done < B) { Atomics.wait(ctrl, 0, w, 50); continue }
    // 遅れすぎたら（止めていた間など）今の位置から作り直す
    if (w - done > R - B) done = w - B
    body.set(params, 1)
    for (let k = 0; k < B; k++) { const at = (done + k) % R; body[1 + params.length + k] = inL[at]; body[1 + params.length + B + k] = inR[at] }
    let res
    try { res = new Float32Array(post('/vst/process?id=' + id, body)) } catch (err) { postMessage({ error: String(err) }); break }
    for (let k = 0; k < B; k++) { const at = (done + k) % R; outL[at] = res[k]; outR[at] = res[B + k] }
    done += B
    Atomics.store(ctrl, 1, done)
  }
  try { post('/vst/close?id=' + id, null) } catch {}
}
`

const loaded = new WeakMap<BaseAudioContext, Map<string, Promise<void>>>()

/** ネイティブで動かす VST のノード（作れなければ null。エミュレーターに任せる） */
export interface NativeVstNode {
  node: AudioWorkletNode
  dispose(): void
}

/** realtime の AudioContext で、ネイティブ版のときだけ作る */
export async function createNativeVstNode(ctx: BaseAudioContext, pkg: PluginPackage, state: string | undefined, inputs: number): Promise<NativeVstNode | null> {
  if (!(ctx instanceof AudioContext) || !pkg.dll || typeof SharedArrayBuffer === 'undefined') return null
  const server: NativeServer | null = await nativeServer()
  if (!server) return null
  const ids = pkg.manifest.params.map((p) => p.id)
  const name = `wevocal-native-${pkg.manifest.id.replace(/[^\w-]/g, '_')}`
  let map = loaded.get(ctx)
  if (!map) loaded.set(ctx, (map = new Map()))
  let p = map.get(name)
  if (!p) {
    const url = URL.createObjectURL(new Blob([processorSource(name, ids, pkg.manifest.params.map((x) => x.default))], { type: 'text/javascript' }))
    map.set(name, (p = ctx.audioWorklet.addModule(url)))
  }
  await p
  const sab = (n: number) => new SharedArrayBuffer(n)
  const shared = { ctrl: sab(CTRL * 4), inL: sab(RING * 4), inR: sab(RING * 4), outL: sab(RING * 4), outR: sab(RING * 4), params: sab(Math.max(1, ids.length) * 4) }
  const worker = new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })))
  const ok = await new Promise<boolean>((resolve) => {
    worker.onmessage = (e) => {
      if (e.data?.error) console.warn(`plugin ${pkg.manifest.id}: native`, e.data.error)
      resolve(!!e.data?.ready)
    }
    worker.postMessage({ ...shared, base: server.base, token: server.token, sampleRate: ctx.sampleRate, name: `${pkg.manifest.id.replace(/[^\w.-]/g, '_')}.dll`, dll: pkg.dll!.slice(0), state })
  })
  if (!ok) {
    emulatedVst.add(pkg.manifest.id)
    worker.terminate()
    return null
  }
  const node = new AudioWorkletNode(ctx, name, { numberOfInputs: inputs, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: shared })
  return {
    node,
    dispose: () => {
      // Worker に止めさせ（ネイティブ側を閉じる）、少し待ってから消す
      Atomics.store(new Int32Array(shared.ctrl), 2, 1)
      Atomics.notify(new Int32Array(shared.ctrl), 0)
      setTimeout(() => worker.terminate(), 1000)
    },
  }
}
