// 標準のプラグイン wevocal.filter を、ノードを使わずに計算する processor（先を走る方式で Worker の中で動かす。Studio の stream）。
// 係数は Web Audio の仕様の式（BiquadFilterNode と同じ。ハイパスとローパスの Q は dB）。値を変えたときは、ノードと同じく 10 ms の時定数で寄せる

/** processor の名前（registerProcessor） */
export const FILTER_PROCESSOR_NAME = 'wevocal-builtin-filter'

/** processor のソース（AudioWorkletGlobalScope か、Worker のシムで読み込む） */
export const FILTER_PROCESSOR_SOURCE = `
class WevocalBuiltinFilter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'type', defaultValue: 0, automationRate: 'k-rate' },
      { name: 'freq', defaultValue: 1000, automationRate: 'k-rate' },
      { name: 'q', defaultValue: 0.71, automationRate: 'k-rate' },
      { name: 'slope', defaultValue: 0, automationRate: 'k-rate' },
    ]
  }
  constructor() {
    super()
    this.fresh = true
    this.freq = 1000
    this.q = 0.71
    this.steep = 0
    this.state = []
  }
  /** 種類 type の係数 [b0, b1, b2, a1, a2] */
  coef(type, f, q) {
    const w0 = (2 * Math.PI * f) / sampleRate
    const cos = Math.cos(w0)
    const sin = Math.sin(w0)
    // ハイパスとローパスの Q は dB、バンドパスとノッチはそのまま
    const alpha = type <= 1 ? sin / (2 * Math.pow(10, q / 20)) : sin / (2 * q)
    let b
    if (type === 0) b = [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2]
    else if (type === 1) b = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2]
    else if (type === 2) b = [alpha, 0, -alpha]
    else b = [1, -2 * cos, 1]
    const a0 = 1 + alpha
    return [b[0] / a0, b[1] / a0, b[2] / a0, (-2 * cos) / a0, (1 - alpha) / a0]
  }
  /** 1 段を s（[x1, x2, y1, y2]）の状態で buf に掛ける */
  run(buf, c, s) {
    const [b0, b1, b2, a1, a2] = c
    let x1 = s[0], x2 = s[1], y1 = s[2], y2 = s[3]
    for (let k = 0; k < buf.length; k++) {
      const x = buf[k]
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
      x2 = x1; x1 = x; y2 = y1; y1 = y
      buf[k] = y
    }
    s[0] = x1; s[1] = x2; s[2] = y1; s[3] = y2
  }
  process(inputs, outputs, parameters) {
    const inp = inputs[0]
    const out = outputs[0]
    const frames = out[0].length
    const type = Math.max(0, Math.min(3, Math.round(parameters.type[0])))
    // setTargetAtTime(v, t, 0.01) と同じく、1 回の process（frames サンプル）で残りの差を exp(-frames / (0.01 * sampleRate)) にする
    const keep = this.fresh ? 0 : Math.exp(-frames / (0.01 * sampleRate))
    this.fresh = false
    const ease = (now, target) => target + (now - target) * keep
    this.freq = ease(this.freq, Math.min(parameters.freq[0], sampleRate / 2 - 1))
    this.q = ease(this.q, parameters.q[0])
    this.steep = ease(this.steep, Math.round(parameters.slope[0]) === 1 ? 1 : 0)
    const c = this.coef(type, this.freq, this.q)
    while (this.state.length < out.length) this.state.push([new Float64Array(4), new Float64Array(4)])
    const second = new Float32Array(frames)
    for (let ch = 0; ch < out.length; ch++) {
      const src = inp[ch] || inp[0]
      const dst = out[ch]
      if (!src) {
        dst.fill(0)
        continue
      }
      // 1 段目の出力と、それにもう 1 段掛けた出力を、傾きの値で混ぜる（ノードの direct と second のゲインと同じ）
      dst.set(src)
      this.run(dst, c, this.state[ch][0])
      second.set(dst)
      this.run(second, c, this.state[ch][1])
      const s = this.steep
      for (let k = 0; k < frames; k++) dst[k] = dst[k] * (1 - s) + second[k] * s
    }
    return true
  }
}
registerProcessor('${FILTER_PROCESSOR_NAME}', WevocalBuiltinFilter)
`
