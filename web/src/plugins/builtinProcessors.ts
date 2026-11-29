// 組み込みの FX のうち、ノードを使わずに計算する processor があるもの（先を走る方式で Worker の中で動かす。Studio の stream）
import { DELAY_PROCESSOR_NAME, DELAY_PROCESSOR_SOURCE } from './delayProcessor'
import { EQ_ID } from './eq'
import { CHORUS_PROCESSOR_NAME, CHORUS_PROCESSOR_SOURCE, ENSEMBLE_PROCESSOR_NAME, ENSEMBLE_PROCESSOR_SOURCE } from './ensembleProcessor'
import { EQ_PROCESSOR_NAME, EQ_PROCESSOR_SOURCE } from './eqProcessor'
import { FILTER_PROCESSOR_NAME, FILTER_PROCESSOR_SOURCE } from './filterProcessor'

export interface BuiltinProcessor {
  name: string
  source: string
  /** この値のときだけ processor で計算できる（省くといつでも）。できないときはノードで掛ける */
  when?: (values: Record<string, number>) => boolean
}

/** プラグインの id → processor */
export const BUILTIN_PROCESSORS: Record<string, BuiltinProcessor> = {
  [EQ_ID]: { name: EQ_PROCESSOR_NAME, source: EQ_PROCESSOR_SOURCE },
  'wevocal.chorus': { name: CHORUS_PROCESSOR_NAME, source: CHORUS_PROCESSOR_SOURCE },
  'wevocal.ensemble': { name: ENSEMBLE_PROCESSOR_NAME, source: ENSEMBLE_PROCESSOR_SOURCE },
  'wevocal.filter': { name: FILTER_PROCESSOR_NAME, source: FILTER_PROCESSOR_SOURCE },
  // テンポに合わせる設定は、processor がテンポを知らないので扱わない
  'wevocal.delay': { name: DELAY_PROCESSOR_NAME, source: DELAY_PROCESSOR_SOURCE, when: (v) => Math.round(v.sync ?? 0) === 0 },
}
