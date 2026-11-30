// ネイティブ版（Tauri）の判定と、ネイティブ側の窓口（wevocal-lib/native の protocol.rs、server.rs）の場所。PWA 版では isNative() が false で、ほかは使わない
/** ネイティブ側の窓口（独自のスキーム wevocal://。Windows の WebView2 では http://wevocal.localhost）。画面の操作などに使う */
export const NATIVE_BASE = 'http://wevocal.localhost'

/** ネイティブ版の画面か（Tauri が置く印。Worker の中では分からないので、画面側で調べて Worker に渡す） */
export const isNative = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** 音の処理を呼ぶ窓口（127.0.0.1。独自のスキームより速い）。base に path を足し、t= にトークンを付けて呼ぶ */
export interface NativeServer {
  base: string
  token: string
}

let server: Promise<NativeServer | null> | null = null

/** 音の処理を呼ぶ窓口の場所（ネイティブ版でなければ、または始まっていなければ null） */
export function nativeServer(): Promise<NativeServer | null> {
  if (!isNative()) return Promise.resolve(null)
  server ??= fetch(`${NATIVE_BASE}/server`)
    .then((r) => r.json())
    .then((v: { port: number; token: string } | null) => (v ? { base: `http://127.0.0.1:${v.port}`, token: v.token } : null))
    .catch(() => null)
  return server
}

/** 窓口の URL（path にトークンを付ける） */
export const nativeUrl = (s: NativeServer, path: string) => `${s.base}${path}${path.includes('?') ? '&' : '?'}t=${s.token}`

/** このパソコンで見つけた VST（ネイティブ版。決まったフォルダーを探す） */
export interface NativeVst {
  path: string
  name: string
  vst3: boolean
  bits: number
}

export async function scanNativeVst(): Promise<NativeVst[]> {
  const r = await fetch(`${NATIVE_BASE}/vst/scan`)
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}

/** 見つけた VST のファイルの中身（導入のため） */
export async function readNativeVst(path: string): Promise<ArrayBuffer> {
  const r = await fetch(`${NATIVE_BASE}/vst/file?path=${encodeURIComponent(path)}`)
  if (!r.ok) throw new Error(await r.text())
  return r.arrayBuffer()
}
