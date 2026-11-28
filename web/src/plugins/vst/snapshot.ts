// 読み込みの済んだ VST の、wasm のメモリの写し（プラグインごとに 1 つ、Worker で作る）。先に作る描画や書き出しの processor は、DLL を読み込み直さずにこれから戻す
import type { PluginPackage } from '../external'
import type { SnapshotMessage, SnapshotRequest, VstSnapshot } from './snapshotWorker'
import type { ChunkMessage, ChunkRequest } from './chunkWorker'

export type { VstSnapshot }

/**
 * 写しの中身を SharedArrayBuffer に移す（使えるときだけ。crossOriginIsolated のページ）。
 * processor の作成（processorOptions）や Worker へ渡すたびに中身が複製されず、同じメモリを指すだけになる（先に作る描画のかたまりごとに数 MB〜数十 MB を写していた）
 */
function share(s: VstSnapshot): VstSnapshot {
  if (typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated) return s
  const data = new SharedArrayBuffer(s.data.byteLength)
  new Uint8Array(data).set(new Uint8Array(s.data))
  const pages = new Uint32Array(new SharedArrayBuffer(s.pages.byteLength))
  pages.set(s.pages)
  return { ...s, data, pages }
}

const made = new Map<string, Promise<VstSnapshot | null>>()
const done = new Map<string, VstSnapshot | null>()

/** 写しを作る（初回だけ。作れなかったら null で、processor は今までどおり DLL を読み込む） */
export function vstSnapshot(pkg: PluginPackage): Promise<VstSnapshot | null> {
  const key = `${pkg.manifest.id}@${pkg.manifest.version}`
  let p = made.get(key)
  if (!p) {
    p = new Promise<VstSnapshot | null>((resolve) => {
      if (!pkg.wasm || !pkg.dll || typeof Worker === 'undefined') return resolve(null)
      const worker = new Worker(new URL('./snapshotWorker.ts', import.meta.url), { type: 'module' })
      const finish = (s: VstSnapshot | null) => {
        worker.terminate()
        done.set(key, s)
        resolve(s)
      }
      worker.onmessage = (e: MessageEvent<SnapshotMessage>) => {
        if (!e.data.ok) console.warn(`plugin ${pkg.manifest.id}: snapshot failed`, e.data.error)
        finish(e.data.ok ? share(e.data.snap) : null)
      }
      worker.onerror = (e) => {
        console.warn(`plugin ${pkg.manifest.id}: snapshot failed`, e.message)
        finish(null)
      }
      // 元のバイト列は processor にも渡すので、写して送る
      worker.postMessage({ wasm: pkg.wasm.slice(0), dll: pkg.dll.slice(0) } satisfies SnapshotRequest)
    })
    made.set(key, p)
  }
  return p
}

/** できていれば写しを返す（待たない） */
export const readySnapshot = (pkg: PluginPackage): VstSnapshot | null => done.get(`${pkg.manifest.id}@${pkg.manifest.version}`) ?? null

/** Worker で DLL を読み込み、塊を戻すかつまみを渡したあとの結果を受け取る */
function askChunk(pkg: PluginPackage, req: Omit<ChunkRequest, 'wasm' | 'dll'>, what: string): Promise<Extract<ChunkMessage, { ok: true }> | null> {
  return new Promise((resolve) => {
    if (!pkg.wasm || !pkg.dll || typeof Worker === 'undefined') return resolve(null)
    const worker = new Worker(new URL('./chunkWorker.ts', import.meta.url), { type: 'module' })
    const finish = (v: Extract<ChunkMessage, { ok: true }> | null) => {
      worker.terminate()
      resolve(v)
    }
    worker.onmessage = (e: MessageEvent<ChunkMessage>) => {
      if (!e.data.ok) console.warn(`plugin ${pkg.manifest.id}: ${what} failed`, e.data.error)
      finish(e.data.ok ? e.data : null)
    }
    worker.onerror = () => finish(null)
    worker.postMessage({ wasm: pkg.wasm.slice(0), dll: pkg.dll.slice(0), ...req } satisfies ChunkRequest)
  })
}

/** 状態の塊（chunk）を戻したときのつまみの値（Worker で DLL を読み込む）。読めなければ null */
export const vstParamsFromChunk = (pkg: PluginPackage, chunk: Uint8Array): Promise<number[] | null> => askChunk(pkg, { chunk }, 'chunk params').then((r) => r?.params ?? null)

/** つまみの値を渡したときの状態の塊（VST3 の状態、塊を使う VST2）。塊を使わない VST や読めないときは null */
export const vstChunkFromParams = (pkg: PluginPackage, params: number[]): Promise<Uint8Array | null> => askChunk(pkg, { params }, 'params chunk').then((r) => r?.chunk ?? null)
