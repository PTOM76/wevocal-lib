// ネイティブ版の書き出しで、VST の項目を音全体に掛ける（ネイティブ側にまとめて送る。待てるので受け渡し口は使わない）。つまみは項目の値（オートメーションは見ない）
import type { FxSlot } from '../../../../plugin-sdk'
import type { Clip } from '../../types'
import type { PluginPackage } from '../external'
import { nativeServer, nativeUrl } from '../../native'

/** 一度に送る長さ（サンプル） */
const CHUNK = 65536

/** 掛けた音を返す。ネイティブで開けなければ null（呼ぶ側がエミュレーターで掛ける） */
export async function renderNativeVst(pkg: PluginPackage, slot: FxSlot, clip: Clip): Promise<Clip | null> {
  const s = await nativeServer()
  if (!s || !pkg.dll) return null
  const opened = await fetch(nativeUrl(s, `/vst/open?sr=${clip.sampleRate}&block=1024&name=${encodeURIComponent(`${pkg.manifest.id.replace(/[^\w.-]/g, '_')}.dll`)}`), { method: 'POST', body: pkg.dll.slice(0) })
  if (!opened.ok) return null
  const { id } = (await opened.json()) as { id: number }
  try {
    if (slot.state) {
      const bin = atob(slot.state)
      const u = Uint8Array.from(bin, (c) => c.charCodeAt(0))
      await fetch(nativeUrl(s, `/vst/state?id=${id}`), { method: 'POST', body: u })
    }
    const values = pkg.manifest.params.map((p) => slot.values[p.id] ?? p.default)
    const L = clip.channels[0]
    const R = clip.channels[1] ?? clip.channels[0]
    const outL = new Float32Array(L.length)
    const outR = new Float32Array(L.length)
    for (let at = 0; at < L.length; at += CHUNK) {
      const n = Math.min(CHUNK, L.length - at)
      // 本文は [u32 つまみの数][f32 × つまみ][f32 左][f32 右]。つまみは最初だけ送る
      const k = at === 0 ? values.length : 0
      const body = new Float32Array(1 + k + n * 2)
      new Uint32Array(body.buffer, 0, 1)[0] = k
      if (k) body.set(values, 1)
      body.set(L.subarray(at, at + n), 1 + k)
      body.set(R.subarray(at, at + n), 1 + k + n)
      const r = await fetch(nativeUrl(s, `/vst/process?id=${id}`), { method: 'POST', body })
      if (!r.ok) return null
      const out = new Float32Array(await r.arrayBuffer())
      outL.set(out.subarray(0, n), at)
      outR.set(out.subarray(n, 2 * n), at)
    }
    return { ...clip, channels: clip.channels.length > 1 ? [outL, outR, ...clip.channels.slice(2)] : [outL] }
  } finally {
    void fetch(nativeUrl(s, `/vst/close?id=${id}`), { method: 'POST' }).catch(() => {})
  }
}
