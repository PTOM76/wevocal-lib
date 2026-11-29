// ネイティブ版で、VST をエミュレーターではなくネイティブ側（wevocal-lib/native）で動かす（先を走る方式の Worker の中から、同期の XHR で呼ぶ）。
// 呼び出しに数 ms かかるので、まとめて（1024 サンプルなど）送る
import { nativeUrl, type NativeServer } from '../../native'

/** Worker の中で、ネイティブ側で VST を動かすときの窓口（画面側が nativeServer() で調べて渡す。null なら使わない） */
let server: NativeServer | null = null
export const setNativeVst = (s: NativeServer | null) => void (server = s)
export const nativeVstEnabled = () => !!server

function post(path: string, body: XMLHttpRequestBodyInit | null, type: XMLHttpRequestResponseType = 'arraybuffer'): XMLHttpRequest {
  const x = new XMLHttpRequest()
  x.open('POST', nativeUrl(server!, path), false)
  x.responseType = type
  x.send(body)
  if (x.status !== 200) throw new Error(`native ${path}: ${x.status} ${type === 'text' ? x.response : ''}`)
  return x
}

/** base64 をバイト列に */
function fromBase64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** ネイティブ側で動かす VST 1 つ。開けない（VST3、32 ビットなど）ときは作るときに例外 */
export class NativeVst {
  readonly id: number
  readonly numParams: number
  readonly latency: number
  /** 前に送ったつまみの値（同じなら NaN を送り、変えない） */
  private readonly last: Float32Array

  constructor(dll: ArrayBuffer, name: string, sampleRate: number, block: number, state?: string) {
    const x = post(`/vst/open?sr=${sampleRate}&block=${block}&name=${encodeURIComponent(name)}`, dll.slice(0), 'text')
    const info = JSON.parse(x.response as string) as { id: number; params: string[]; latency: number }
    this.id = info.id
    this.numParams = info.params.length
    this.latency = info.latency
    this.last = new Float32Array(this.numParams).fill(NaN)
    if (state) this.setState(state)
  }

  /** 状態（base64 のチャンク）を戻す。つまみの値はそのあと全部送り直す */
  setState(state: string) {
    post(`/vst/state?id=${this.id}`, fromBase64(state).buffer as ArrayBuffer)
    this.last.fill(NaN)
  }

  /** L、R（同じ長さ）を処理して、その中に書き戻す。values はつまみの値（0〜1。足りない分は変えない） */
  process(L: Float32Array, R: Float32Array, values: ArrayLike<number>) {
    const n = L.length
    const body = new Float32Array(1 + this.numParams + n * 2)
    new Uint32Array(body.buffer, 0, 1)[0] = this.numParams
    for (let i = 0; i < this.numParams; i++) {
      const v = i < values.length ? values[i] : NaN
      body[1 + i] = v === this.last[i] ? NaN : v
      if (!Number.isNaN(v)) this.last[i] = v
    }
    body.set(L, 1 + this.numParams)
    body.set(R, 1 + this.numParams + n)
    const out = new Float32Array(post(`/vst/process?id=${this.id}`, body.buffer).response as ArrayBuffer)
    L.set(out.subarray(0, n))
    R.set(out.subarray(n, 2 * n))
  }

  close() {
    // 閉じるのは待たない
    void fetch(nativeUrl(server!, `/vst/close?id=${this.id}`), { method: 'POST' }).catch(() => {})
  }
}
