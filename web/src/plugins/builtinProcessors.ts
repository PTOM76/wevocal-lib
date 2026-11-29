// 組み込みの FX のうち、ノードを使わずに計算する processor があるもの（先を走る方式で Worker の中で動かす。Studio の stream）
import { EQ_ID } from './eq'
import { EQ_PROCESSOR_NAME, EQ_PROCESSOR_SOURCE } from './eqProcessor'
import { FILTER_PROCESSOR_NAME, FILTER_PROCESSOR_SOURCE } from './filterProcessor'

/** プラグインの id → processor の名前とソース */
export const BUILTIN_PROCESSORS: Record<string, { name: string; source: string }> = {
  [EQ_ID]: { name: EQ_PROCESSOR_NAME, source: EQ_PROCESSOR_SOURCE },
  'wevocal.filter': { name: FILTER_PROCESSOR_NAME, source: FILTER_PROCESSOR_SOURCE },
}
