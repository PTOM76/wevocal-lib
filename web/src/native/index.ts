// ネイティブ版（Tauri）の判定と、ネイティブ側の窓口（wevocal-lib/native の protocol.rs、server.rs）の場所。PWA 版では isNative() が false で、ほかは使わない
/** ネイティブ側の窓口（独自のスキーム wevocal://。Windows の WebView2 では http://wevocal.localhost）。画面の操作などに使う */
export const NATIVE_BASE = 'http://wevocal.localhost'

/** ネイティブ版の画面か（Tauri が置く印。Worker の中では分からないので、画面側で調べて Worker に渡す） */
export const isNative = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** ネイティブ側で VST を動かせるか（ネイティブ版。Windows、macOS、Linux） */
export const isNativeVst = (): boolean => isNative()

/** ネイティブ側で VST の画面（プラグイン自身の画面）を出せるか（今は Windows だけ。ほかの OS はつまみの自動の画面） */
export const isNativeVstGui = (): boolean => isNative() && typeof navigator !== 'undefined' && /Windows/.test(navigator.userAgent)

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

const FOLDERS_KEY = 'wevocal.vstFolders'

/** 利用者が足した、VST を探すフォルダー */
export function vstFolders(): string[] {
  try {
    return JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? '[]') as string[]
  } catch {
    return []
  }
}

export function setVstFolders(dirs: string[]) {
  try {
    localStorage.setItem(FOLDERS_KEY, JSON.stringify(dirs))
  } catch {}
  scanned = null
}

/** フォルダーを選ぶ画面を出す（選ばなければ null） */
export async function pickVstFolder(): Promise<string | null> {
  const r = await fetch(`${NATIVE_BASE}/vst/pickdir`)
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}

export async function scanNativeVst(): Promise<NativeVst[]> {
  const r = await fetch(`${NATIVE_BASE}/vst/scan`, { method: 'POST', body: JSON.stringify(pluginFolders()) })
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}

/** 見つけた VST のファイルの中身（導入のため） */
export async function readNativeVst(path: string): Promise<ArrayBuffer> {
  const r = await fetch(`${NATIVE_BASE}/vst/file?path=${encodeURIComponent(path)}`)
  if (!r.ok) throw new Error(await r.text())
  return r.arrayBuffer()
}

let scanned: Promise<NativeVst[]> | null = null

/**
 * 入っていない VST のプラグイン（id は vst.名前-DLL の中身のハッシュ）を、このパソコンの VST から探す。名前で候補を絞り、中身のハッシュが同じものだけを返す
 * （同じ id で導入できる。違う版の DLL は返さない）
 */
export async function findLocalVst(id: string): Promise<{ vst: NativeVst; data: ArrayBuffer } | null> {
  const m = /^vst\.(.+)-([0-9a-f]{12})$/.exec(id)
  if (!m || !isNativeVst()) return null
  scanned ??= scanNativeVst().catch(() => [])
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  for (const v of await scanned) {
    const base = slug(v.name.replace(/\.(dll|vst3)$/i, ''))
    if (!m[1].includes(base) && !base.includes(m[1])) continue
    const data = await readNativeVst(v.path).catch(() => null)
    if (!data) continue
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
    const hash = [...d.slice(0, 6)].map((b) => b.toString(16).padStart(2, '0')).join('')
    if (hash === m[2]) return { vst: v, data }
  }
  return null
}

/** 音声ファイルを場所から読む（ネイティブ版。無ければ null） */
export async function readNativeAudio(path: string): Promise<ArrayBuffer | null> {
  if (!isNative()) return null
  const r = await fetch(`${NATIVE_BASE}/file/audio?path=${encodeURIComponent(path)}`).catch(() => null)
  return r?.ok ? r.arrayBuffer() : null
}

/** 起動のときに渡されたファイルの場所（nativeLaunchFiles が返した File → 場所） */
export const nativePaths = new WeakMap<File, string>()

/** 起動のときに渡されたプロジェクトファイル（関連付けたファイルをダブルクリックしたとき。ネイティブ版だけ。1 回だけ受け取れる） */
export async function nativeLaunchFiles(): Promise<File[]> {
  if (!isNative()) return []
  const paths = (await fetch(`${NATIVE_BASE}/launch`).then((r) => r.json()).catch(() => [])) as string[]
  const files: File[] = []
  for (const path of paths) {
    const r = await fetch(`${NATIVE_BASE}/file/project?path=${encodeURIComponent(path)}`).catch(() => null)
    if (!r?.ok) continue
    const file = new File([await r.arrayBuffer()], path.split(/[\\/]/).pop() ?? path)
    // 場所を付けておく（アプリが pevenmui の rememberNativeFile で覚え、上書き保存で許可を求めない）
    nativePaths.set(file, path)
    files.push(file)
  }
  return files
}

/** REAPER の JSFX のテキスト（ネイティブ版。REAPER の Effects からの相対のパス）。無ければ null */
export async function readReaperJsfx(path: string): Promise<string | null> {
  if (!isNative()) return null
  const r = await fetch(`${NATIVE_BASE}/jsfx/file?path=${encodeURIComponent(path)}`).catch(() => null)
  return r?.ok ? r.text() : null
}
/** フォルダーを選ぶ画面を出す（ネイティブ版。選ばなければ null） */
export const pickNativeFolder = () => pickVstFolder()

/** フォルダーの中（サブフォルダーも）から、ファイルを名前で探す（ネイティブ版。名前（小文字）→ 場所） */
export async function findNativeFiles(dir: string, names: string[]): Promise<Record<string, string>> {
  if (!isNative()) return {}
  const r = await fetch(`${NATIVE_BASE}/file/find`, { method: 'POST', body: JSON.stringify({ dir, names }) }).catch(() => null)
  return r?.ok ? r.json() : {}
}
/** このパソコンの JSFX（場所、REAPER の Effects からの相対のパス、desc の名前） */
export interface NativeJsfx {
  path: string
  rel: string
  name: string
}

const JSFX_FOLDERS_KEY = 'wevocal.jsfxFolders'

/** 利用者が足した、JSFX を探すフォルダー */
export function jsfxFolders(): string[] {
  try {
    return JSON.parse(localStorage.getItem(JSFX_FOLDERS_KEY) ?? '[]') as string[]
  } catch {
    return []
  }
}

export function setJsfxFolders(dirs: string[]) {
  try {
    localStorage.setItem(JSFX_FOLDERS_KEY, JSON.stringify(dirs))
  } catch {}
}

/** REAPER の Effects と足したフォルダーから JSFX を探す（ネイティブ版） */
export async function scanNativeJsfx(): Promise<NativeJsfx[]> {
  const r = await fetch(`${NATIVE_BASE}/jsfx/scan`, { method: 'POST', body: JSON.stringify(pluginFolders()) })
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}

/** ファイルをテキストで読む（ネイティブ版。無ければ null） */
export async function readNativeText(path: string): Promise<string | null> {
  if (!isNative()) return null
  const r = await fetch(`${NATIVE_BASE}/fs/read?path=${encodeURIComponent(path)}`).catch(() => null)
  return r?.ok ? r.text() : null
}

/** 利用者が足した、プラグイン（VST と JSFX）を探すフォルダー（前に VST と JSFX に別々に足したものも合わせる） */
export function pluginFolders(): string[] {
  return [...new Set([...readFolders(FOLDERS_KEY), ...readFolders(JSFX_FOLDERS_KEY)])]
}

export function setPluginFolders(dirs: string[]) {
  try {
    localStorage.setItem(FOLDERS_KEY, JSON.stringify(dirs))
    localStorage.setItem(JSFX_FOLDERS_KEY, JSON.stringify(dirs))
  } catch {}
  scanned = null
}

function readFolders(key: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]') as string[]
  } catch {
    return []
  }
}
