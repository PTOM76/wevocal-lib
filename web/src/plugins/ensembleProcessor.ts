// 標準のプラグイン wevocal.chorus と wevocal.ensemble を、ノードを使わずに計算する processor（先を走る方式で Worker の中で動かす。Studio の stream）。
// ensemble.ts と同じく、声ごとに正弦波で揺らした遅れの線（直線で補間）→ 音量 → StereoPannerNode の式で左右に置く。揺れの位相は作った時点から数える

/** processor の名前（registerProcessor） */
export const CHORUS_PROCESSOR_NAME = 'wevocal-builtin-chorus'
export const ENSEMBLE_PROCESSOR_NAME = 'wevocal-builtin-ensemble'

/** 声の数が fixed（コーラスは 2）か、つまみ voices で決まる（null）processor のソース */
const source = (name: string, fixed: number | null) => `
class ${fixed ? 'WevocalBuiltinChorus' : 'WevocalBuiltinEnsemble'} extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'voices', defaultValue: 4, automationRate: 'k-rate' },
      { name: 'rate', defaultValue: 0.8, automationRate: 'k-rate' },
      { name: 'depth', defaultValue: 0.5, automationRate: 'k-rate' },
      { name: 'delay', defaultValue: 18, automationRate: 'k-rate' },
      { name: 'spread', defaultValue: 0.8, automationRate: 'k-rate' },
      { name: 'mix', defaultValue: ${fixed ? 0.5 : 0.6}, automationRate: 'k-rate' },
    ]
  }
  constructor() {
    super()
    this.n = ${fixed ?? 8}
    this.fresh = true
    // 声ごとの値（遅れの基準、揺れの速さ、揺れの幅、音量、左右）と揺れの位相
    this.vo = Array.from({ length: this.n }, () => ({ delay: 0, rate: 0, depth: 0, level: 0, pan: 0, phase: 0 }))
    this.wet = 0
    this.dry = 1
    // 0.1 秒の遅れの線（左右）と書く位置
    this.size = Math.ceil(sampleRate * 0.1) + 2
    this.lines = [new Float32Array(this.size), new Float32Array(this.size)]
    this.at = 0
  }
  process(inputs, outputs, parameters) {
    const inp = inputs[0]
    const out = outputs[0]
    const frames = out[0].length
    const p = (k) => parameters[k][0]
    // setTargetAtTime(v, t, 0.01) と同じく、1 回の process（frames サンプル）で残りの差を exp(-frames / (0.01 * sampleRate)) にする
    const keep = this.fresh ? 0 : Math.exp(-frames / (0.01 * sampleRate))
    this.fresh = false
    const ease = (now, target) => target + (now - target) * keep
    const active = ${fixed ?? 'Math.round(p("voices")) + 2'}
    const spread = ${fixed ? 1 : 'p("spread")'}
    const base = p('delay') / 1000
    for (let i = 0; i < this.n; i++) {
      const vo = this.vo[i]
      const k = active > 1 ? i / (active - 1) : 0.5
      vo.delay = ease(vo.delay, base * (0.7 + 0.6 * ((i * 0.618) % 1)))
      vo.rate = ease(vo.rate, p('rate') * (0.85 + 0.3 * ((i * 0.37) % 1)))
      vo.depth = ease(vo.depth, base * 0.6 * p('depth'))
      vo.level = ease(vo.level, i < active ? 1 / Math.sqrt(active) : 0)
      vo.pan = ease(vo.pan, (k * 2 - 1) * spread)
    }
    this.wet = ease(this.wet, p('mix'))
    this.dry = ease(this.dry, 1 - p('mix') * 0.5)
    const inL = inp[0], inR = inp[1] || inp[0]
    const stereo = !!inp[1]
    const size = this.size
    const [lineL, lineR] = this.lines
    const outL = out[0], outR = out[1] || out[0]
    for (let s = 0; s < frames; s++) {
      const xl = inL ? inL[s] : 0, xr = inR ? inR[s] : 0
      lineL[this.at] = xl
      lineR[this.at] = xr
      let wl = 0, wr = 0
      for (let i = 0; i < this.n; i++) {
        const vo = this.vo[i]
        if (vo.level < 1e-6) {
          vo.phase = (vo.phase + vo.rate / sampleRate) % 1
          continue
        }
        // 遅れ（秒）= 基準 + 幅 × sin。0〜0.1 秒に収める（DelayNode の上限）
        const d = Math.max(0, Math.min(0.1, vo.delay + vo.depth * Math.sin(2 * Math.PI * vo.phase))) * sampleRate
        vo.phase = (vo.phase + vo.rate / sampleRate) % 1
        const di = Math.floor(d), frac = d - di
        const r0 = (this.at - di + size) % size, r1 = (r0 - 1 + size) % size
        const l = (lineL[r0] * (1 - frac) + lineL[r1] * frac) * vo.level
        const r = (lineR[r0] * (1 - frac) + lineR[r1] * frac) * vo.level
        // StereoPannerNode の式（入力が 1 チャンネルか 2 チャンネルかで違う）
        if (!stereo) {
          const x = ((vo.pan + 1) / 2) * Math.PI / 2
          wl += l * Math.cos(x)
          wr += l * Math.sin(x)
        } else if (vo.pan <= 0) {
          const x = (vo.pan + 1) * Math.PI / 2
          wl += l + r * Math.cos(x)
          wr += r * Math.sin(x)
        } else {
          const x = vo.pan * Math.PI / 2
          wl += l * Math.cos(x)
          wr += r + l * Math.sin(x)
        }
      }
      outL[s] = xl * this.dry + wl * this.wet
      if (out[1]) outR[s] = xr * this.dry + wr * this.wet
      this.at = (this.at + 1) % size
    }
    return true
  }
}
registerProcessor('${name}', ${fixed ? 'WevocalBuiltinChorus' : 'WevocalBuiltinEnsemble'})
`

export const CHORUS_PROCESSOR_SOURCE = source(CHORUS_PROCESSOR_NAME, 2)
export const ENSEMBLE_PROCESSOR_SOURCE = source(ENSEMBLE_PROCESSOR_NAME, null)
