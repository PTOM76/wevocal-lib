// 標準のプラグイン wevocal.eq を、ノードを使わずに計算する processor（先を走る方式で Worker の中で動かす。Studio の stream）。
// 係数は Web Audio の仕様の peaking の式（BiquadFilterNode と同じ）。値を変えたときは、ノードと同じく 10 ms の時定数で寄せる
import { FREQS, Q } from '../effects/eq'

/** processor の名前（registerProcessor） */
export const EQ_PROCESSOR_NAME = 'wevocal-builtin-eq'

/** processor のソース（AudioWorkletGlobalScope か、Worker のシムで読み込む） */
export const EQ_PROCESSOR_SOURCE = `
const FREQS = ${JSON.stringify(FREQS)}
const Q = ${JSON.stringify(Q)}
const IDS = ['bands', 'range', ...Array.from({ length: 31 }, (_, i) => 'b' + i)]
class WevocalBuiltinEq extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return IDS.map((name) => ({ name, defaultValue: 0, automationRate: 'k-rate' }))
  }
  constructor() {
    super()
    this.bands = 0
    this.fresh = true
    this.gains = []
    this.state = []
  }
  /** 帯の数が変わったら作り直す。値は今の値から目標へ寄せる */
  setup(n, ch) {
    if (this.bands !== n) {
      this.bands = n
      this.gains = new Float64Array(n)
      this.state = []
      // 作ったばかりの帯は、ノードと同じく最初から目標の値にする
      this.fresh = true
    }
    while (this.state.length < ch) this.state.push(Array.from({ length: n }, () => new Float64Array(4)))
  }
  process(inputs, outputs, parameters) {
    const inp = inputs[0]
    const out = outputs[0]
    const n = parameters.bands[0] >= 0.5 ? 31 : 10
    const range = parameters.range[0] >= 0.5 ? 24 : 12
    this.setup(n, out.length)
    const frames = out[0].length
    // setTargetAtTime(g, t, 0.01) と同じく、1 回の process（frames サンプル）で残りの差を exp(-frames / (0.01 * sampleRate)) にする
    const keep = this.fresh ? 0 : Math.exp(-frames / (0.01 * sampleRate))
    this.fresh = false
    const coef = []
    for (let i = 0; i < n; i++) {
      const target = Math.max(-range, Math.min(range, parameters['b' + i][0] || 0))
      const g = (this.gains[i] = target + (this.gains[i] - target) * keep)
      const f = Math.min(FREQS[n][i], sampleRate / 2 - 1)
      const A = Math.pow(10, g / 40)
      const w0 = (2 * Math.PI * f) / sampleRate
      const alpha = Math.sin(w0) / (2 * Q[n])
      const cos = Math.cos(w0)
      const a0 = 1 + alpha / A
      coef.push([(1 + alpha * A) / a0, (-2 * cos) / a0, (1 - alpha * A) / a0, (-2 * cos) / a0, (1 - alpha / A) / a0])
    }
    for (let c = 0; c < out.length; c++) {
      const src = inp[c] || inp[0]
      const dst = out[c]
      if (!src) {
        dst.fill(0)
        continue
      }
      dst.set(src)
      for (let i = 0; i < n; i++) {
        const [b0, b1, b2, a1, a2] = coef[i]
        const s = this.state[c][i]
        let x1 = s[0], x2 = s[1], y1 = s[2], y2 = s[3]
        for (let k = 0; k < frames; k++) {
          const x = dst[k]
          const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
          x2 = x1; x1 = x; y2 = y1; y1 = y
          dst[k] = y
        }
        s[0] = x1; s[1] = x2; s[2] = y1; s[3] = y2
      }
    }
    return true
  }
}
registerProcessor('${EQ_PROCESSOR_NAME}', WevocalBuiltinEq)
`
