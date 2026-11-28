// 読み込みの済んだ VST の写し（プラグインごとに 1 つ）と、状態の塊とつまみの値の変換を、WeVocal のプラグインのパッケージから使う（中身は snapshotCore.ts）
import type { PluginPackage } from '../external'
import { chunkFromParams, createVstSnapshot, paramsFromChunk, type VstSnapshot } from './snapshotCore'

export type { VstSnapshot }

const made = new Map<string, Promise<VstSnapshot | null>>()
const done = new Map<string, VstSnapshot | null>()
const keyOf = (pkg: PluginPackage) => `${pkg.manifest.id}@${pkg.manifest.version}`

/** 写しを作る（初回だけ。作れなかったら null で、processor は今までどおり DLL を読み込む） */
export function vstSnapshot(pkg: PluginPackage): Promise<VstSnapshot | null> {
  const key = keyOf(pkg)
  let p = made.get(key)
  if (!p) {
    p = !pkg.wasm || !pkg.dll ? Promise.resolve(null) : createVstSnapshot(pkg.wasm, pkg.dll, pkg.manifest.id)
    void p.then((s) => done.set(key, s))
    made.set(key, p)
  }
  return p
}

/** できていれば写しを返す（待たない） */
export const readySnapshot = (pkg: PluginPackage): VstSnapshot | null => done.get(keyOf(pkg)) ?? null

/** 状態の塊（chunk）を戻したときのつまみの値（Worker で DLL を読み込む）。読めなければ null */
export const vstParamsFromChunk = (pkg: PluginPackage, chunk: Uint8Array): Promise<number[] | null> => (pkg.wasm && pkg.dll ? paramsFromChunk(pkg.wasm, pkg.dll, chunk, pkg.manifest.id) : Promise.resolve(null))

/** つまみの値を渡したときの状態の塊。塊を使わない VST や読めないときは null */
export const vstChunkFromParams = (pkg: PluginPackage, params: number[]): Promise<Uint8Array | null> => (pkg.wasm && pkg.dll ? chunkFromParams(pkg.wasm, pkg.dll, params, pkg.manifest.id) : Promise.resolve(null))
