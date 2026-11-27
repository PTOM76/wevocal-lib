// VST に状態の塊（chunk）を戻し、そのときのつまみの値を読む（Worker）。ほかの DAW から読んだ塊を、Studio のつまみの値にそろえるため（DLL の読み込みは重いので、画面のスレッドから外す）
/// <reference lib="webworker" />
import { initSync, JsVst } from './vstbridge.js'

export interface ChunkRequest {
  wasm: ArrayBuffer
  dll: ArrayBuffer
  chunk: Uint8Array
}

export type ChunkMessage = { ok: true; params: number[] } | { ok: false; error: string }

self.onmessage = (e: MessageEvent<ChunkRequest>) => {
  try {
    initSync({ module: e.data.wasm })
    const vst = new JsVst(new Uint8Array(e.data.dll))
    vst.setChunk(e.data.chunk)
    const params = Array.from({ length: vst.numParams }, (_, i) => vst.getParam(i))
    vst.free()
    self.postMessage({ ok: true, params } satisfies ChunkMessage)
  } catch (err) {
    self.postMessage({ ok: false, error: String(err) } satisfies ChunkMessage)
  }
}
