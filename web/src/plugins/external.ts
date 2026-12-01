// 外から足したプラグイン（processor 方式）。AudioWorklet のモジュールを読み込み、つまみは AudioParam として渡す
import { FxBase, SMOOTH } from '../../../plugin-sdk/FxBase'
import { addLoadGuard, autoBypassEnabled, clearLoad, countProcessor, loadOf, reportLoad, setOverloaded } from './registry'
import { mountVstGui } from './vst/gui'
import { jsfxHasGfx, mountJsfxGui } from './jsfx/gui'
import { JSFX_MEMORY, jsfxShared } from './jsfx/compile'
import { createNativeVstNode, emulatedVst, NATIVE_DELAY, type NativeVstNode } from './vst/nativeRing'
import { isNativeVst } from '../native'
import { readySnapshot, vstSnapshot } from './vst/snapshot'
import { processorName, type FxPlugin, type HostInfo, type PluginManifest } from '../../../plugin-sdk'

/** 導入したプラグインの中身（マニフェストと、processor のソース、wasm） */
export interface PluginPackage {
  manifest: PluginManifest
  processor: string
  wasm?: ArrayBuffer
  /** processor が読むもう一つのファイル（VST の DLL など。processorOptions.dll で渡す。format: 'vst' のとき） */
  dll?: ArrayBuffer
  /** WebAudio Modules のとき: モジュールの URL と、params の順に対応する WAM のパラメーター id（format: 'wam'） */
  wam?: { url: string; ids: string[] }
  /** 独自の画面の HTML */
  ui?: string
  /** 取得元のマニフェストの URL（更新に使う） */
  source?: string
  /** VST の重さの目安（導入の確認の表示用。保存しない）。処理にかかる時間 ÷ 音の長さ。1 を超えると再生に間に合わない */
  load?: number
}

/**
 * processor の前に付ける測定の殻。registerProcessor を包み、process の時間を 128 サンプルの時間に対する割合として、約 1 秒ごとに port で知らせる
 * （AudioWorklet には細かい時計がないので、Date.now() の差を足し合わせて平均を取る）。
 * __wevocalDispose を受け取ったら process で false を返して止める（外しただけでは true を返す processor が動き続け、再生のたびに溜まって重くなる）。
 * __wevocalPause の間は process を呼ばない（オフの FX が処理し続けて、ほかの音が間に合わなくなるため）
 */
const MEASURE = `;(() => {
  const reg = registerProcessor
  globalThis.registerProcessor = (name, cls) => {
    const run = cls.prototype.process
    let total = 0
    let n = 0
    cls.prototype.process = function (i, o, p) {
      if (this.__wevocalGone) return false
      if (this.__wevocalPaused) return true
      const t = Date.now()
      const r = run.call(this, i, o, p)
      total += Date.now() - t
      if (++n >= 344) {
        this.port.postMessage({ __wevocalLoad: total / (n * 128 / sampleRate * 1000) })
        total = 0
        n = 0
      }
      return r
    }
    reg(name, class extends cls {
      constructor(o) {
        super(o)
        this.port.addEventListener('message', (e) => {
          if (e.data && e.data.__wevocalDispose) this.__wevocalGone = true
          if (e.data && typeof e.data.__wevocalPause === 'boolean') this.__wevocalPaused = e.data.__wevocalPause
        })
        this.port.start()
      }
    })
  }
})()
`
/** 続けてこの割合を超えた報告が OVERLOAD_COUNT 回続いたら、自動で素通しにする */
const OVERLOAD = 0.9
const OVERLOAD_COUNT = 3

/** AudioContext ごとに読み込んだモジュール（同じものを二度読まない） */
const loaded = new WeakMap<BaseAudioContext, Map<string, Promise<boolean>>>()
/** 読み込みが終わったもの（終わっていれば、ノードをその場で作れる。書き出しは作ったあとに足したノードを拾わないため） */
const ready = new WeakMap<BaseAudioContext, Set<string>>()
export const moduleKey = (pkg: PluginPackage) => `${pkg.manifest.id}@${pkg.manifest.version}`

/** 読み込みが終わっているか */
export const isReady = (ctx: BaseAudioContext, key: string) => !!ready.get(ctx)?.has(key)

/** processor を ctx に読み込む。失敗したら false（素通しのまま動く） */
export function loadModule(ctx: BaseAudioContext, pkg: PluginPackage): Promise<boolean> {
  let map = loaded.get(ctx)
  if (!map) loaded.set(ctx, (map = new Map()))
  const key = moduleKey(pkg)
  let p = map.get(key)
  if (!p) {
    const url = URL.createObjectURL(new Blob([MEASURE, pkg.processor], { type: 'text/javascript' }))
    p = ctx.audioWorklet
      .addModule(url)
      .then(() => {
        let set = ready.get(ctx)
        if (!set) ready.set(ctx, (set = new Set()))
        set.add(key)
        return true
      })
      .catch((e) => {
        console.warn(`plugin ${pkg.manifest.id}: failed to load`, e)
        return false
      })
      .finally(() => URL.revokeObjectURL(url))
    map.set(key, p)
  }
  return p
}

class WorkletFx extends FxBase {
  /** 二つ目の入力（サイドチェーン）。processor の 2 番目の入力につなぐ */
  sidechainIn?: GainNode
  private state?: string
  private node: AudioWorkletNode | null = null
  private disposed = false
  private latest: Record<string, number> = {}
  private wanted = true
  private overloaded = false
  private streak = 0
  /** つまみの値を一度入れたか（最初は、ならさずにそのまま入れる） */
  private applied = false
  /** この processor の最後に測った負荷（全体の負荷で止めるものを選ぶ） */
  private lastLoad: number | undefined
  private dropGuard: (() => void) | null = null

  private readonly pkg: PluginPackage

  constructor(ctx: BaseAudioContext, pkg: PluginPackage, host: HostInfo, state?: string) {
    super(ctx, pkg.manifest, host)
    this.pkg = pkg
    this.state = state
    if (pkg.manifest.sidechain) this.sidechainIn = this.track(ctx.createGain())
  }

  /** ネイティブ版の再生で、ネイティブ側で動かしている VST */
  private native: NativeVstNode | null = null

  protected build() {
    // ネイティブ版の再生（リアルタイム）では、VST をネイティブ側で動かす。作れなければ（VST3、32 ビットなど）エミュレーターで動かす
    if (this.pkg.manifest.format === 'vst' && this.ctx instanceof AudioContext && isNativeVst()) {
      this.waiting = true
      this.turn(false)
      void createNativeVstNode(this.ctx, this.pkg, this.state, this.sidechainIn ? 2 : 1).then((n) => {
        if (this.disposed) return n?.dispose()
        if (!n) {
          this.waiting = false
          this.buildEmulated()
          if (!this.waiting) this.turn(this.wanted && !this.overloaded)
          return
        }
        this.waiting = false
        this.native = n
        this.node = n.node
        if (this.sidechainIn) this.sidechainIn.connect(n.node, 0, 1)
        this.src.connect(n.node).connect(this.dst)
        this.apply(this.latest, this.ctx.currentTime)
        this.turn(this.wanted && !this.overloaded)
      })
      return
    }
    this.buildEmulated()
  }

  private buildEmulated() {
    // 読み込み済みならその場でつなぐ。まだなら、読み込みが終わるまで素通しにしておく
    if (ready.get(this.ctx)?.has(moduleKey(this.pkg))) this.attach()
    else {
      this.waiting = true
      this.turn(false)
      void loadModule(this.ctx, this.pkg).then((ok) => {
        this.waiting = false
        if (ok && !this.disposed) this.attach()
        this.turn(this.wanted && !this.overloaded)
      })
    }
  }

  private waiting = false

  private attach() {
    const vst = this.pkg.manifest.format === 'vst'
    const realtime = this.ctx instanceof AudioContext
    const snap = vst ? readySnapshot(this.pkg) : null
    const waitSnap = vst && realtime && !snap && /\.vst3$/i.test(this.pkg.manifest.vst?.file ?? '')
    const node = new AudioWorkletNode(this.ctx, processorName(this.pkg.manifest.id), {
      numberOfInputs: this.sidechainIn ? 2 : 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      // offline: 書き出しや先に作る描画（OfflineAudioContext）か。VST はそのとき読み込みを少しずつにせず、最初に済ませる（途中が素通しにならないように）
      // snap: VST の読み込みの済んだ写し（できていれば。DLL を読み込み直さずに戻す）
      // waitSnap: 写しを待つ（VST3 は読み込みを少しずつ進められず、再生中に読み込むと音のスレッドを長く止めるため。待つ間は素通し）
      processorOptions: { wasm: this.pkg.wasm, dll: this.pkg.dll, snap, waitSnap, sampleRate: this.ctx.sampleRate, state: this.state, offline: !realtime, jsfxShared: realtime ? this.jsfxShare() : undefined },
    })
    if (waitSnap) void vstSnapshot(this.pkg).then((s) => node.port.postMessage({ __wevocalSnap: s }))
    this.node = node
    if (this.ctx instanceof AudioContext) {
      countProcessor(1)
      this.dropGuard = addLoadGuard({ load: () => this.lastLoad, active: () => this.flowing && !this.overloaded, bypass: () => this.overload() })
    }
    if (this.sidechainIn) this.sidechainIn.connect(node, 0, 1)
    node.port.onmessage = (e) => {
      // 処理時間の報告は再生中の AudioContext だけ見る（書き出しは速く進むので、時間の割合に意味がない）
      if (this.ctx instanceof AudioContext) this.onLoad(e.data?.__wevocalLoad)
      if (typeof e.data?.__wevocalState === 'string') this.host.onState?.(e.data.__wevocalState)
      // processor の中で止まった理由（VST の対応していない命令など）。素通しになっている
      if (e.data?.__wevocalWantSnap) void vstSnapshot(this.pkg).then((s) => node.port.postMessage({ __wevocalSnap: s }))
      if (e.data?.__wevocalError) console.warn(`plugin ${this.pkg.manifest.id}:`, e.data.__wevocalError)
    }
    this.src.connect(node).connect(this.dst)
    // 読み込みを待つ間にオフのままになっていれば、作った processor も止めておく
    if (!this.flowing) this.attached(false)
    this.apply(this.latest, this.ctx.currentTime)
  }

  protected attached(on: boolean) {
    this.node?.port.postMessage({ __wevocalPause: !on })
    // オンに戻すときは、止まって素通しになっていた VST に読み込み直させる（VST の processor だけが受ける）
    if (on) this.node?.port.postMessage({ __wevocalRetry: true })
    // 止めている間は測らないので、前の値を消す
    if (!on) {
      this.lastLoad = undefined
      clearLoad(this.pkg.manifest.id)
    }
  }

  setState(state: string | undefined) {
    if (state === this.state) return
    this.state = state
    this.node?.port.postMessage({ __wevocalSetState: state })
  }

  status(): string {
    if (this.waiting) return 'loading'
    if (this.overloaded) return 'overloaded'
    const load = loadOf(this.pkg.manifest.id)
    return super.status() + (load !== undefined ? ` ${Math.round(load * 100)}%` : '')
  }

  private onLoad(ratio: unknown) {
    if (typeof ratio !== 'number' || !this.flowing) return
    this.lastLoad = ratio
    reportLoad(this.pkg.manifest.id, ratio)
    // 全体の負荷を測れないブラウザでは、このプラグインだけで間に合わないときに素通しにする
    this.streak = ratio > OVERLOAD ? this.streak + 1 : 0
    if (this.streak >= OVERLOAD_COUNT && autoBypassEnabled()) this.overload()
  }

  /** 音が途切れ続けるのを避けるため、自動で素通しにする。オフにしてからオンにし直すと、また試す */
  private overload() {
    if (this.overloaded) return
    this.overloaded = true
    setOverloaded(this.pkg.manifest.id, true)
    this.turn(false)
  }

  /** 中のノードを通すか素通しにするか。読み込み中と重くて止めたときの素通しは、オンのときと同じだけ遅らせる（FxBase の setBypassDelay） */
  private turn(on: boolean, immediate = false) {
    super.setOn(on, immediate)
    const native = this.pkg.manifest.format === 'vst' && this.ctx instanceof AudioContext && isNativeVst() && !emulatedVst.has(this.pkg.manifest.id)
    const late = (native ? NATIVE_DELAY : 0) + (this.pkg.manifest.latency ?? 0)
    this.setBypassDelay(!on && this.wanted ? late / this.ctx.sampleRate : 0)
  }
  setOn(on: boolean, immediate = false) {
    if (on && !this.wanted) {
      this.overloaded = false
      this.streak = 0
      setOverloaded(this.pkg.manifest.id, false)
    }
    this.wanted = on
    this.turn(on && !this.overloaded && !this.waiting, immediate)
  }

  protected apply(v: Record<string, number>, now: number) {
    this.latest = v
    if (!this.node) return
    const first = !this.applied
    this.applied = Object.keys(v).length > 0
    for (const [id, x] of Object.entries(v)) {
      const param = this.node.parameters.get(id)
      if (first) param?.setValueAtTime(x, now)
      else param?.setTargetAtTime(x, now, SMOOTH)
    }
  }

  /** 再生の JSFX が画面と共有するメモリと変数（作って jsfxShared に覚える。共有のメモリを使えない環境や、JSFX でなければ undefined） */
  private shared: { M: SharedArrayBuffer; V: SharedArrayBuffer } | undefined
  private jsfxShare() {
    const nv = /const NV=(\d+)/.exec(this.pkg.processor)?.[1]
    if (!this.pkg.manifest.id.startsWith('jsfx.') || !nv || typeof SharedArrayBuffer === 'undefined') return undefined
    this.shared = { M: new SharedArrayBuffer((JSFX_MEMORY + 1) * 8), V: new SharedArrayBuffer(Math.max(1, Number(nv)) * 8) }
    jsfxShared.set(this.pkg.manifest.id, this.shared)
    return this.shared
  }

  dispose() {
    this.disposed = true
    if (this.shared && jsfxShared.get(this.pkg.manifest.id) === this.shared) jsfxShared.delete(this.pkg.manifest.id)
    if (this.node && this.ctx instanceof AudioContext) countProcessor(-1)
    this.dropGuard?.()
    this.native?.dispose()
    this.node?.port.postMessage({ __wevocalDispose: true })
    this.node?.disconnect()
    super.dispose()
  }
}

/** 作ったプラグインのパッケージ（先を走る Worker に processor のソースを渡すため） */
const packages = new WeakMap<FxPlugin, PluginPackage>()
/** 外から足したプラグインなら、そのパッケージ（組み込みのものは undefined） */
export const externalPackage = (plugin: FxPlugin | undefined) => (plugin ? packages.get(plugin) : undefined)

/** パッケージから FX プラグインを作る */
export function makeExternalPlugin(pkg: PluginPackage): FxPlugin {
  const plugin: FxPlugin = {
    manifest: pkg.manifest,
    lang: pkg.manifest.lang ?? {},
    ui: pkg.ui,
    // VST は読み込みの済んだ写しも作る。書き出しや先に作る描画（offline）は、できるまで待つ（待たないと、描画のたびに DLL を読み込む）
    preload: async (ctx) => {
      const snap = pkg.manifest.format === 'vst' ? vstSnapshot(pkg) : null
      await Promise.all([loadModule(ctx, pkg), ctx instanceof AudioContext ? null : snap])
    },
    // VST は DLL 自身の画面を出す（画面が無ければ null で、自動の画面になる）
    // VST はプラグイン自身の画面、JSFX は @gfx の画面（あれば）
    mountGui: pkg.manifest.format === 'vst' ? (el, values, onChange) => mountVstGui(pkg, el, values, onChange) : jsfxHasGfx(pkg) ? async (el, values, onChange) => mountJsfxGui(pkg, el, values, onChange) : undefined,
    create: (ctx, values, host, on = true, state) => new WorkletFx(ctx, pkg, host, state).init(values, on),
  }
  packages.set(plugin, pkg)
  return plugin
}
