// VST の DLL を、WeVocal の FX プラグインのパッケージにする（試験的機能。実行環境は wevocal-vstbridge の wasm エミュレーター）。
// DLL を一度読み込んでつまみの数と名前を調べ、manifest と processor を作る。processor は AudioWorklet の中でエミュレーターを動かす。
// 再生でも掛ける（realtime は既定の true）。エミュレーターは軽いプラグインで 1 台あたり処理時間の約半分なので間に合うが、重いプラグインは自動で素通しになる（負荷の監視）。Studio の「先に計算する」でも使える（anticipative は既定の true のまま）
import { PluginError } from '../validate'
import type { PluginPackage } from '../external'
import { processorName, type PluginManifest } from '../../../../plugin-sdk'
import { inspectVst, type VstInspection } from './inspect'
import { loadBridge } from './bridge'
import { vstProcessorSource } from './processor'
import { isNativeVst, NATIVE_BASE } from '../../native'

/** id に使える形にする */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'vst'

async function sha(bytes: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** processor のソース（名前は WeVocal の FX と同じ決まり。置き場はプラグインごと） */
const makeProcessor = (id: string, ids: string[], defaults: number[]) => vstProcessorSource(processorName(id), id, ids, defaults)

/** 導入済みの VST の processor と wasm を今のものにする（導入したときの古いエミュレーターのままにしない） */
export async function refreshVstPackage(pkg: PluginPackage): Promise<PluginPackage> {
  const params = pkg.manifest.params
  return { ...pkg, wasm: await loadBridge(), processor: makeProcessor(pkg.manifest.id, params.map((p) => p.id), params.map((p) => p.default)) }
}

/**
 * DLL からパッケージを作る。DLL でなかった、読み込めなかったときは PluginError('manifest')。
 * 導入するとき 1 回だけ呼ぶ（つまみの数と名前は DLL ごとに違うので、ここで調べて manifest に固定する）
 */
export async function vstPackage(dll: ArrayBuffer, fileName: string): Promise<PluginPackage> {
  return vstPackageWith(await loadBridge(), dll, fileName)
}

/** 読み込み済みのエミュレーターの wasm（バイト列）を使って作る（vstPackage の中身。テストや Worker から wasm を自分で読むとき） */
export async function vstPackageWith(wasm: ArrayBuffer, dll: ArrayBuffer, fileName: string): Promise<PluginPackage> {
  // DLL を読み込んで調べるのは Worker（重い DLL で画面を止めない。inspect.ts）
  let info: VstInspection
  try {
    // ネイティブ版は、ネイティブ側で開いて調べる（エミュレーターで動かない VST も導入できる）。開けないときはネイティブ側の理由を出す
    info = isNativeVst() ? await inspectNative(dll, fileName) : await inspectVst(wasm, dll)
  } catch (e) {
    // DLL でない、エミュレーターが対応していない命令や API を使っている、など。理由をそのまま添える
    console.error('Failed to initialize VST plugin', { fileName, error: e })
    throw new PluginError('vst', e instanceof Error ? e.message : String(e))
  }
  const name = info.name || fileName.replace(/\.(dll|vst3)$/i, '')
  const id = `vst.${slug(name)}-${await sha(dll)}`
  const params: PluginManifest['params'] = []
  const lang: Record<string, Record<string, string>> = { ja_jp: { name }, en_us: { name } }
  info.params.forEach((p, i) => {
    const pid = `p${i}`
    params.push({ id: pid, name: `param.${pid}`, min: 0, max: 1, default: p.value, step: 0.001 })
    lang.ja_jp[`param.${pid}`] = p.name
    lang.en_us[`param.${pid}`] = p.name
  })
  const manifest: PluginManifest = {
    id,
    api: 1,
    kind: 'fx',
    format: 'vst',
    version: '1.0.0',
    author: 'VST',
    name: 'name',
    // リバーブなどの余韻を書き出しで切らないための長さ（秒）。DLL からは分からないので固定
    tail: 4,
    // プラグインが知らせる遅れ（ほかのトラックとそろえるため）
    ...(info.latency ? { latency: info.latency } : {}),
    permissions: [],
    params,
    processor: 'processor.js',
    lang,
    vst: { file: fileName.split(/[\\/]/).pop() || fileName, uniqueId: info.uniqueId, ...(info.cid ? { cid: info.cid } : {}) },
  }
  return { manifest, processor: makeProcessor(id, params.map((p) => p.id), params.map((p) => p.default)), wasm, dll, load: info.load }
}

/** ファイル（File）から */
export async function vstPackageFromFile(file: File): Promise<PluginPackage> {
  return vstPackage(await file.arrayBuffer(), file.name)
}

/** URL（DLL そのもの）から */
export async function vstPackageFromUrl(url: string): Promise<PluginPackage> {
  const res = await fetch(new URL(url, location.href)).catch(() => null)
  if (!res?.ok) throw new PluginError('fetch')
  return vstPackage(await res.arrayBuffer(), decodeURIComponent(url.split('/').pop()?.split('?')[0] ?? 'vst.dll'))
}

/** ネイティブ側で DLL を開いて、名前とつまみを調べる（開いたものはすぐ閉じる） */
async function inspectNative(dll: ArrayBuffer, fileName: string): Promise<VstInspection> {
  const r = await fetch(`${NATIVE_BASE}/vst/open?sr=48000&block=1024&name=${encodeURIComponent(fileName)}`, { method: 'POST', body: dll.slice(0) })
  if (!r.ok) throw new Error(await r.text())
  const v = (await r.json()) as { id: number; name: string; params: string[]; values: number[]; latency?: number }
  void fetch(`${NATIVE_BASE}/vst/close?id=${v.id}`, { method: 'POST' }).catch(() => {})
  return { name: v.name, uniqueId: 0, vst3: /\.vst3$/i.test(fileName), params: v.params.map((name, i) => ({ name, value: v.values[i] ?? 0 })), latency: v.latency }
}
