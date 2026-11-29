// 標準のプラグイン wevocal.delay を、ノードを使わずに計算する processor（先を走る方式で Worker の中で動かす。Studio の stream）。
// ノードと同じく、遅れの線（直線で補間）→ ローパス（BiquadFilterNode の既定の Q 1 dB）→ フィードバック、の形。テンポに合わせる設定は扱わない（テンポを知らないため、その場合はノードで掛ける）

/** processor の名前（registerProcessor） */
export const DELAY_PROCESSOR_NAME = 'wevocal-builtin-delay'

/** processor のソース（AudioWorkletGlobalScope か、Worker のシムで読み込む） */
export const DELAY_PROCESSOR_SOURCE = `
class WevocalBuiltinDelay extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'sync', defaultValue: 0, automationRate: 'k-rate' },
      { name: 'time', defaultValue: 300, automationRate: 'k-rate' },
      { name: 'feedback', defaultValue: 0.35, automationRate: 'k-rate' },
      { name: 'tone', defaultValue: 8000, automationRate: 'k-rate' },
      { name: 'mix', defaultValue: 0.25, automationRate: 'k-rate' },
    ]
  }
  constructor() {
    super()
    this.fresh = true
    this.v = { time: 0.3, feedback: 0.35, tone: 8000, mix: 0.25 }
    // 2 秒と 1 サンプル分の遅れの線（チャンネルごと）、書く位置、ローパスの状態
    this.size = Math.ceil(sampleRate * 2) + 2
    this.lines = []
    this.lp = []
    this.at = 0
  }
  process(inputs, outputs, parameters) {
    const inp = inputs[0]
    const out = outputs[0]
    const frames = out[0].length
    // setTargetAtTime(v, t, 0.01) と同じく、1 回の process（frames サンプル）で残りの差を exp(-frames / (0.01 * sampleRate)) にする
    const keep = this.fresh ? 0 : Math.exp(-frames / (0.01 * sampleRate))
    this.fresh = false
    const v = this.v
    const ease = (now, target) => target + (now - target) * keep
    v.time = ease(v.time, Math.max(0.01, Math.min(2, parameters.time[0] / 1000)))
    v.feedback = ease(v.feedback, parameters.feedback[0])
    v.tone = ease(v.tone, Math.min(parameters.tone[0], sampleRate / 2 - 1))
    v.mix = ease(v.mix, parameters.mix[0])
    // ローパス（Q は dB。既定の 1）
    const w0 = (2 * Math.PI * v.tone) / sampleRate
    const cos = Math.cos(w0)
    const alpha = Math.sin(w0) / (2 * Math.pow(10, 1 / 20))
    const a0 = 1 + alpha
    const b0 = (1 - cos) / 2 / a0, b1 = (1 - cos) / a0, b2 = b0, a1 = (-2 * cos) / a0, a2 = (1 - alpha) / a0
    const d = v.time * sampleRate
    const di = Math.floor(d)
    const frac = d - di
    while (this.lines.length < out.length) {
      this.lines.push(new Float32Array(this.size))
      this.lp.push(new Float64Array(4))
    }
    const size = this.size
    for (let ch = 0; ch < out.length; ch++) {
      const src = inp[ch] || inp[0]
      const dst = out[ch]
      const line = this.lines[ch]
      const s = this.lp[ch]
      let x1 = s[0], x2 = s[1], y1 = s[2], y2 = s[3]
      let w = this.at
      for (let k = 0; k < frames; k++) {
        const x = src ? src[k] : 0
        // d サンプル前の値（直線で補間）
        const r0 = (w - di + size) % size
        const r1 = (r0 - 1 + size) % size
        const delayed = line[r0] * (1 - frac) + line[r1] * frac
        const y = b0 * delayed + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        x2 = x1; x1 = delayed; y2 = y1; y1 = y
        line[w] = x + v.feedback * y
        dst[k] = x * (1 - v.mix) + y * v.mix
        w = (w + 1) % size
      }
      s[0] = x1; s[1] = x2; s[2] = y1; s[3] = y2
    }
    this.at = (this.at + frames) % size
    return true
  }
}
registerProcessor('${DELAY_PROCESSOR_NAME}', WevocalBuiltinDelay)
`
