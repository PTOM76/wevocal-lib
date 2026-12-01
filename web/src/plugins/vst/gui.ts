// VST 自身の画面を FX のダイアログに出す（中身は editor.ts。つまみを WeVocal のプラグインの id で受け渡す）。画面を持たない DLL は null
import type { GuiHandle } from '../../../../plugin-sdk'
import type { PluginPackage } from '../external'
import { loadBridge } from './bridge'
import { releaseEditors } from './guiEngine'
import { releaseRemoteEditors } from './guiRemote'
import { mountVstEditor } from './editor'
import { mountNativeVstGui } from './nativeGui'
import { isNativeVst, isNativeVstGui } from '../../native'

/** 画面を Worker で動かすか（アプリの設定から渡す。既定は使う） */
let useWorker = true
export function setVstGuiWorker(on: boolean) {
  useWorker = on
}

/** 残してある画面をすべて閉じる（プロジェクトを閉じたときなど） */
export function releaseVstGuis() {
  releaseEditors()
  releaseRemoteEditors()
}

/** DLL を見分ける名前。入れ直した DLL は大きさが変われば別のものとして試し直す */
const keyOf = (pkg: PluginPackage) => `${pkg.manifest.id}@${pkg.manifest.version}:${pkg.dll!.byteLength}`

export async function mountVstGui(pkg: PluginPackage, el: HTMLElement, values: Record<string, number>, onChange: (id: string, value: number) => void): Promise<GuiHandle | null> {
  if (!pkg.dll) return null
  // ネイティブ版は、Windows のウィンドウにプラグイン自身の画面を出す（開けなければエミュレーターの画面）
  if (isNativeVstGui()) {
    const native = await mountNativeVstGui(pkg, el, values, onChange).catch(() => null)
    if (native) return native
  }
  // macOS と Linux のネイティブ版は、プラグイン自身の画面を出せない（エミュレーターは Windows の DLL だけ）。つまみの自動の画面にする
  if (isNativeVst() && !isNativeVstGui()) return null
  const params = pkg.manifest.params
  const byIndex = (v: Record<string, number>) => params.map((p) => v[p.id])
  const h = await mountVstEditor({ el, wasm: await loadBridge(), dll: pkg.dll, key: keyOf(pkg), values: byIndex(values), onChange: (i, v) => params[i] && onChange(params[i].id, v), worker: useWorker })
  if (!h) return null
  return { size: h.size, setScale: (scale) => h.setScale(scale), update: (v) => h.update(byIndex(v)), dispose: () => h.dispose() }
}
