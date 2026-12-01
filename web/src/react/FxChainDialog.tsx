// FX の列のダイアログ（WeVocalSynth と WeVocal Studio で共通）。左に列（オンオフ、並び替え、削除）、右に選んだエフェクトの画面。訳文はアプリの t を渡す
import { useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faAngleLeft, faAngleRight } from '@fortawesome/free-solid-svg-icons'
import { Box, Button, DialogActions, DialogContent, IconButton, Switch, Tooltip, Typography } from '@mui/material'
import { ContextMenu, PresetMenu, WindowDialog, pevenFont, useMobileLayout, usePanelWidth, type Preset } from 'pevenmui'
import type { FxPlugin, FxSlot } from '../../../plugin-sdk'
import { DEV_PLUGINS, availablePlugins, defaultValues, findPlugin, fxDescription, fxText, isNeutralChain, migrateValues, newSlot } from '../plugins/host'
import { EQ_ID, eqToSlot, slotToEq } from '../plugins/eq'
import { presetsFromJson, presetsToJson } from '../plugins/presets'
import { downloadBlob } from '../wav'
import { EqPanel, type EqDialogKey } from './EqDialog'
import { isOverloaded, loadOf, loadVersion, pluginsVersion, subscribeLoad, subscribePlugins } from '../plugins/registry'
import { Choice } from './ExportDialog'
import FxAddPicker from './FxAddPicker'
import FxParams from './FxParams'
import PluginUi from './PluginUi'
import PluginGui from './PluginGui'

/** このダイアログが使う訳文のキー（EQ の画面のキーも使う） */
export type FxChainDialogKey =
  | EqDialogKey
  | 'fx.title' | 'fx.listFold' | 'fx.listUnfold' | 'fx.add' | 'fx.empty' | 'fx.remove' | 'fx.copy' | 'fx.paste' | 'fx.duplicate' | 'fx.up' | 'fx.down' | 'fx.missing' | 'fx.on'
  | 'fx.applyHelp' | 'fx.load' | 'fx.overloaded' | 'fx.search' | 'fx.noMatch' | 'fx.addCancel' | 'fx.autoLane' | 'fx.sidechainSource' | 'fx.sidechainSelf' | 'fx.offlineOnly' | 'fx.offlineOnlyHelp' | 'fx.overloadedHelp' | 'fx.preset' | 'fx.presetEmpty' | 'fx.presetSave' | 'fx.presetRemove' | 'fx.presetName' | 'fx.presetExport' | 'fx.presetImport' | 'fx.presetImportError' | 'fx.guiNative' | 'fx.guiStandard' | 'fx.guiZoomAuto' | 'fx.guiZoomIn' | 'fx.guiZoomOut'

type Values = Record<string, number>

// 文字のボタンが縦長にならないよう、幅と高さをそろえて正円にする
const round = { width: 28, height: 28, lineHeight: 1 }

// コピーしたエフェクト（トラックをまたいで貼り付けられるよう、ダイアログの外に持つ）
let copied: FxSlot | null = null

export default function FxChainDialog(p: {
  t: (key: FxChainDialogKey, vars?: Record<string, string | number>) => string
  /** アプリの言語（'ja_jp' など。プラグインの訳文を引く） */
  lang: string
  open: boolean
  /** 掛けている先の名前（トラック名か「マスター」） */
  /** 窓の名前（位置を覚える名前。複数の FX の列を別々の窓で開くとき、トラックごとに分ける。既定は fx） */
  windowName?: string
  name: string
  slots: FxSlot[]
  /** 変えた列。merge はつまみのドラッグ中にまとめる履歴のキー（無ければ 1 回ごとに残す） */
  onChange: (slots: FxSlot[], merge?: string) => void
  /** 開発者向けのプラグイン（雛形）を追加の一覧に出す */
  dev?: boolean
  playing?: boolean
  onTogglePlay?: () => void
  /** 列をトラックの音声に書き込む（書き込んだら列は空に戻る。元の音を書き換えないアプリでは渡さない） */
  onApply?: () => void
  busy?: boolean
  /** 音を作る処理の負荷（0〜1。無ければ出さない） */
  load?: number | null
  /** サイドチェーンで音を取れるトラック（無ければ選ぶ欄を出さない） */
  sidechainSources?: { id: string; name: string }[]
  /** 時間軸に出しているオートメーション（何番目の項目の、どのつまみか）と、出すつまみを選ぶ。渡さなければ A のボタンを出さない */
  autoLane?: { slot: number; param: string } | null
  onAutoLane?: (lane: { slot: number; param: string } | null) => void
  /** 利用者のプリセット（プラグインの id ごと）。保存はアプリが行う */
  userPresets?: Record<string, Preset<Values>[]>
  onUserPresetsChange?: (plugin: string, list: Preset<Values>[]) => void
  /** 先頭から何個を変えられなくするか（フリーズで音に含めた FX など。後ろへの追加はできる） */
  locked?: number
  /** 変えられない項目に出す説明 */
  lockedLabel?: string
  onClose: () => void
}) {
  // 画面の端の欄に置ける（スマホは欄がないので、ダイアログのまま）
  const mobile = useMobileLayout()
  const t = p.t
  // 一覧の幅（右の端の分割バーで変えられ、次回も引き継ぐ）
  const listPane = usePanelWidth('wevocal.fxListWidth', 240, 180, 480, 'left')
  // 一覧を畳む（広い画面だけ。次回も引き継ぐ）
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem('wevocal.fxListFolded') === '1'
    } catch {
      return false
    }
  })
  const toggleFold = () => {
    setFolded(!folded)
    try {
      localStorage.setItem('wevocal.fxListFolded', folded ? '0' : '1')
    } catch {
      // 保存できなくても畳むだけは動く
    }
  }
  // 導入したプラグインが増減したら描き直す
  useSyncExternalStore(subscribePlugins, pluginsVersion)
  // 導入したプラグインの負荷と、重くて素通しにしたもの
  useSyncExternalStore(subscribeLoad, loadVersion)
  const [sel, setSel] = useState(0)
  // プラグイン自身の画面か、標準の画面か（プラグインごとに覚える。画面が出せないと分かったプラグインは切り替えを出さない）
  const [standard, setStandard] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('wevocal.fxGuiStandard') ?? '{}')
    } catch {
      return {}
    }
  })
  const [noGui, setNoGui] = useState<Record<string, boolean>>({})
  const setStd = (id: string, v: boolean) =>
    setStandard((m) => {
      const next = { ...m, [id]: v }
      try {
        localStorage.setItem('wevocal.fxGuiStandard', JSON.stringify(next))
      } catch {
        // 保存できなくても動く
      }
      return next
    })
  // ドラッグで並び替えているときの、つかんでいる項目と、落とす位置（その項目の前）
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState<number | null>(null)
  // 落とす瞬間に読むための写し（state は次の描画まで変わらない）
  const dragRef = useRef<number | null>(null)
  const importInput = useRef<HTMLInputElement>(null)
  const [importError, setImportError] = useState(false)
  // 追加するエフェクトを選んでいる（右側に、探せる一覧を出す）
  const [adding, setAdding] = useState(false)
  const index = Math.min(sel, p.slots.length - 1)
  const slot = p.slots[index] as FxSlot | undefined
  const plugin = slot && findPlugin(slot.plugin)
  // 古い版のつまみの id は、プラグインの migrate で読み替えて見せる（直したときに新しい id で保存される）
  const values = slot && plugin ? migrateValues(plugin.manifest, slot.values) : {}
  // つまみの自動の画面（プラグインの画面が無いか、画面を持たない WAM のとき）
  const fxParams =
    slot && plugin ? (
      <FxParams
        plugin={plugin}
        values={values}
        lang={p.lang}
        onChange={(id, v) => patch(index, { values: { ...values, [id]: v } }, `fx:${index}:${id}`)}
        automation={
          p.onAutoLane
            ? {
                lane: p.autoLane?.slot === index ? p.autoLane.param : null,
                has: new Set(Object.entries(slot.auto ?? {}).filter(([, pts]) => pts.length).map(([k]) => k)),
                onLane: (param) => p.onAutoLane!(p.autoLane?.slot === index && p.autoLane.param === param ? null : { slot: index, param }),
                title: t('fx.autoLane'),
              }
            : undefined
        }
      />
    ) : null
  const name = (pl: FxPlugin) => fxText(pl, 'name', p.lang)
  const lockedN = Math.min(p.locked ?? 0, p.slots.length)
  const isLocked = (i: number) => i < lockedN

  const patch = (i: number, s: Partial<FxSlot>, merge?: string) => !isLocked(i) && p.onChange(p.slots.map((x, j) => (j === i ? { ...x, ...s } : x)), merge)
  const move = (i: number, d: number) => {
    if (isLocked(i) || isLocked(i + d)) return
    const list = [...p.slots]
    ;[list[i], list[i + d]] = [list[i + d], list[i]]
    p.onChange(list)
    setSel(i + d)
  }
  /** i の項目を j の位置へ動かす（ドラッグ） */
  const moveTo = (i: number, j: number) => {
    if (i === j || i + 1 === j || isLocked(i) || j < lockedN) return
    const list = [...p.slots]
    const [it] = list.splice(i, 1)
    list.splice(j > i ? j - 1 : j, 0, it)
    p.onChange(list)
    setSel(j > i ? j - 1 : j)
  }
  const add = (pl: FxPlugin) => {
    p.onChange([...p.slots, newSlot(pl)])
    setSel(p.slots.length)
    setAdding(false)
  }
  const remove = (i: number) => {
    if (isLocked(i)) return
    p.onChange(p.slots.filter((_, j) => j !== i))
    setSel(Math.max(0, i - 1))
  }
  /** s を i の位置に入れる（貼り付けと複製） */
  const insert = (at: number, s: FxSlot) => {
    // 変えられない項目より前には入れない
    const i = Math.max(at, lockedN)
    p.onChange([...p.slots.slice(0, i), structuredClone(s), ...p.slots.slice(i)])
    setSel(i)
  }
  const copy = (i: number) => {
    copied = structuredClone(p.slots[i])
  }
  // 選んだ項目の次に貼り付ける（無ければ末尾）
  const paste = () => copied && insert(p.slots.length ? index + 1 : 0, copied)
  // 右クリックで出すメニュー（i は項目。列の空いたところなら null）
  const [menu, setMenu] = useState<{ x: number; y: number; i: number | null } | null>(null)
  const mod = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'
  const onKey = (e: KeyboardEvent) => {
    if (adding || !slot || e.target !== e.currentTarget) return
    const k = e.key.toLowerCase()
    const ctrl = e.ctrlKey || e.metaKey
    if (k === 'delete' || k === 'backspace') remove(index)
    else if (ctrl && k === 'c') copy(index)
    else if (ctrl && k === 'v') paste()
    else if (ctrl && k === 'd') insert(index + 1, slot)
    else if (k === 'arrowup' && index > 0) setSel(index - 1)
    else if (k === 'arrowdown' && index < p.slots.length - 1) setSel(index + 1)
    else return
    e.preventDefault()
  }
  const stop = (e: { stopPropagation: () => void }, run: () => void) => {
    e.stopPropagation()
    run()
  }
  const plugins = [...availablePlugins(), ...(p.dev ? DEV_PLUGINS : [])]

  const builtin: Preset<Values>[] = (plugin?.manifest.presets ?? []).map((x) => ({ name: x.name, params: x.values }))
  const presets = [...builtin, ...((plugin && p.userPresets?.[plugin.manifest.id]) || [])]

  return (
    // 設定に従って、別の窓（ポップアップ）にも出せる（PevenMUI の WindowDialog）
    <WindowDialog open={p.open} onClose={p.onClose} title={t('fx.title', { name: p.name })} name={p.windowName ?? 'fx'} dockable={!mobile} width={900} height={560} fixedHeight dialogProps={{ fullWidth: true, maxWidth: 'md' }}>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <Box sx={{ display: 'flex', flex: 1, flexDirection: { xs: 'column', sm: 'row' }, gap: 2, minHeight: 0 }}>
          {/* 列にフォーカスがあるとき、Delete で削除、Ctrl+C、Ctrl+V、Ctrl+D でコピー、貼り付け、複製 */}
          <Box
            tabIndex={0}
            onKeyDown={onKey}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ x: e.clientX, y: e.clientY, i: null })
            }}
            sx={{ width: { xs: '100%', sm: listPane.width }, flexShrink: 0, display: { xs: 'flex', sm: folded ? 'none' : 'flex' }, flexDirection: 'column', gap: 0.5, outline: 'none', position: 'relative' }}
          >
            {/* 縦に並べる狭い画面では出さない */}
            <Box sx={{ display: { xs: 'none', sm: 'block' } }}>{listPane.bar}</Box>
            {!p.slots.length && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t('fx.empty')}</Typography>}
            {p.slots.map((s, i) => {
              const pl = findPlugin(s.plugin)
              return (
                <Box
                  key={i}
                  onClick={() => setSel(i)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    setSel(i)
                    setMenu({ x: e.clientX, y: e.clientY, i })
                  }}
                  draggable={!isLocked(i)}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move'
                    dragRef.current = i
                    setDragFrom(i)
                  }}
                  onDragOver={(e) => {
                    if (dragRef.current === null) return
                    e.preventDefault()
                    const r = e.currentTarget.getBoundingClientRect()
                    // 行の上半分なら前、下半分なら次の項目の前に落とす
                    setDragOver(e.clientY < r.top + r.height / 2 ? i : i + 1)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    const r = e.currentTarget.getBoundingClientRect()
                    if (dragRef.current !== null) moveTo(dragRef.current, e.clientY < r.top + r.height / 2 ? i : i + 1)
                    dragRef.current = null
                    setDragFrom(null)
                    setDragOver(null)
                  }}
                  onDragEnd={() => {
                    dragRef.current = null
                    setDragFrom(null)
                    setDragOver(null)
                  }}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.5,
                    px: 0.5,
                    borderRadius: 0.5,
                    cursor: isLocked(i) ? 'default' : 'grab',
                    bgcolor: i === index ? 'action.selected' : undefined,
                    opacity: dragFrom === i ? 0.4 : s.on ? 1 : 0.55,
                    // 落とす位置に線を出す
                    boxShadow: dragFrom !== null && dragOver === i ? (t2) => `0 -2px 0 ${t2.palette.primary.main}` : dragFrom !== null && dragOver === i + 1 && i === p.slots.length - 1 ? (t2) => `0 2px 0 ${t2.palette.primary.main}` : undefined,
                  }}
                >
                  <Switch size="small" checked={s.on} disabled={isLocked(i)} onClick={(e) => e.stopPropagation()} onChange={(e) => patch(i, { on: e.target.checked })} slotProps={{ input: { 'aria-label': t('fx.on') } }} />
                  <Tooltip title={pl ? fxDescription(pl, p.lang) : ''} placement="top" enterDelay={500}>
                    <Typography noWrap sx={{ flex: 1, fontSize: pevenFont('base') }}>
                      {pl ? name(pl) : s.plugin}
                    </Typography>
                  </Tooltip>
                  {pl?.manifest.realtime === false && (
                    <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }} title={t('fx.offlineOnlyHelp')}>
                      {t('fx.offlineOnly')}
                    </Typography>
                  )}
                  {isOverloaded(s.plugin) ? (
                    <Typography sx={{ fontSize: pevenFont('sm'), color: 'error.main' }} title={t('fx.overloadedHelp')}>
                      {t('fx.overloaded')}
                    </Typography>
                  ) : (
                    loadOf(s.plugin) !== undefined && s.on && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{Math.round(loadOf(s.plugin)! * 100)}%</Typography>
                  )}
                  {/* ドラッグが使えない画面（タッチ）では、矢印で動かす */}
                  <Box sx={{ display: 'none', '@media (pointer: coarse)': { display: 'flex' } }}>
                    <IconButton size="small" sx={round} aria-label={t('fx.up')} disabled={i <= lockedN} onClick={(e) => stop(e, () => move(i, -1))}>
                      ↑
                    </IconButton>
                    <IconButton size="small" sx={round} aria-label={t('fx.down')} disabled={isLocked(i) || i === p.slots.length - 1} onClick={(e) => stop(e, () => move(i, 1))}>
                      ↓
                    </IconButton>
                  </Box>
                  <IconButton size="small" sx={round} aria-label={t('fx.remove')} disabled={isLocked(i)} onClick={(e) => stop(e, () => remove(i))}>
                    ×
                  </IconButton>
                </Box>
              )
            })}
            <Button size="small" sx={{ alignSelf: 'flex-start' }} onClick={() => setAdding(true)}>
              {t('fx.add')}
            </Button>
            <ContextMenu
              position={menu}
              onClose={() => setMenu(null)}
              entries={
                menu?.i != null
                  ? [
                      { label: t('fx.on'), checked: p.slots[menu.i]?.on, disabled: isLocked(menu.i), onClick: () => patch(menu.i!, { on: !p.slots[menu.i!].on }) },
                      { divider: true },
                      { label: t('fx.copy'), shortcut: `${mod}C`, onClick: () => copy(menu.i!) },
                      { label: t('fx.paste'), shortcut: `${mod}V`, disabled: !copied, onClick: paste },
                      { label: t('fx.duplicate'), shortcut: `${mod}D`, onClick: () => insert(menu.i! + 1, p.slots[menu.i!]) },
                      { divider: true },
                      { label: t('fx.remove'), shortcut: 'Delete', disabled: isLocked(menu.i), onClick: () => remove(menu.i!) },
                    ]
                  : [
                      { label: t('fx.add'), onClick: () => setAdding(true) },
                      { label: t('fx.paste'), shortcut: `${mod}V`, disabled: !copied, onClick: paste },
                    ]
              }
            />
          </Box>
          {/* 一覧を畳む、開く（広い画面だけ） */}
          <Tooltip title={t(folded ? 'fx.listUnfold' : 'fx.listFold')}>
            <IconButton size="small" aria-label={t(folded ? 'fx.listUnfold' : 'fx.listFold')} onClick={toggleFold} sx={{ display: { xs: 'none', sm: 'inline-flex' }, alignSelf: 'flex-start', ml: -1.5, mr: -1, width: 20, height: 28, borderRadius: 1 }}>
              <FontAwesomeIcon icon={folded ? faAngleRight : faAngleLeft} size="sm" />
            </IconButton>
          </Tooltip>
          <Box sx={{ display: 'flex', flex: 1, flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
            {!adding && slot && isLocked(index) && p.lockedLabel && <Typography sx={{ mb: 1, fontSize: pevenFont('sm'), color: 'text.secondary' }}>{p.lockedLabel}</Typography>}
            {/* 変えられない項目は、つまみを触れないようにして薄く出す（値の変更は patch でも止める） */}
            <Box sx={{ display: 'flex', flex: 1, flexDirection: 'column', minWidth: 0, minHeight: 0, ...(!adding && isLocked(index) ? { pointerEvents: 'none', opacity: 0.6 } : {}) }}>
            {adding && <FxAddPicker plugins={plugins} lang={p.lang} onPick={add} onCancel={() => setAdding(false)} labels={{ search: t('fx.search'), none: t('fx.noMatch'), cancel: t('fx.addCancel') }} />}
            {!adding && slot && !plugin && <Typography sx={{ fontSize: pevenFont('base'), color: 'text.secondary' }}>{t('fx.missing', { id: slot.plugin })}</Typography>}
            {!adding && slot && plugin && plugin.manifest.id === EQ_ID && (
              <EqPanel t={t} eq={slotToEq(slot)} onChange={(eq) => patch(index, { values: eqToSlot(eq).values, on: eq.on }, `fx:${index}:eq`)} />
            )}
            {!adding && slot && plugin && plugin.manifest.id !== EQ_ID && (
              <>
                <Box sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
                  <PresetMenu
                    params={values}
                    presets={presets}
                    onApply={(v) => patch(index, { values: { ...defaultValues(plugin.manifest), ...migrateValues(plugin.manifest, v) } })}
                    onChange={(list) => p.onUserPresetsChange?.(plugin.manifest.id, list.filter((x) => !builtin.some((b) => b.name === x.name)))}
                    labels={{ button: t('fx.preset'), empty: t('fx.presetEmpty'), save: t('fx.presetSave'), remove: t('fx.presetRemove'), defaultName: (n) => t('fx.presetName', { n }) }}
                    disabled={!p.onUserPresetsChange && !builtin.length}
                  />
                  <Button size="small" disabled={!presets.length} onClick={() => downloadBlob(new Blob([presetsToJson(plugin.manifest.id, presets)], { type: 'application/json' }), `${plugin.manifest.id}.presets.json`)}>
                    {t('fx.presetExport')}
                  </Button>
                  <Button size="small" disabled={!p.onUserPresetsChange} onClick={() => importInput.current?.click()}>
                    {t('fx.presetImport')}
                  </Button>
                  <input
                    ref={importInput}
                    type="file"
                    accept=".json,application/json"
                    hidden
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ''
                      if (!file) return
                      void file.text().then((text) => {
                        const list = presetsFromJson(text, plugin.manifest.id)
                        setImportError(!list)
                        // 同じ名前は置き換える
                        if (list) p.onUserPresetsChange?.(plugin.manifest.id, [...(p.userPresets?.[plugin.manifest.id] ?? []).filter((x) => !list.some((y) => y.name === x.name)), ...list])
                      })
                    }}
                  />
                  {importError && <Typography sx={{ fontSize: pevenFont('sm'), color: 'error.main' }}>{t('fx.presetImportError')}</Typography>}
                </Box>
                {plugin.manifest.sidechain && p.sidechainSources && (
                  <Box sx={{ mb: 1 }}>
                    <Choice
                      label={t('fx.sidechainSource')}
                      value={slot.sidechain ?? ''}
                      options={[['', t('fx.sidechainSelf')], ...p.sidechainSources.map((x): [string, string] => [x.id, x.name])]}
                      onChange={(v) => patch(index, { sidechain: v || undefined })}
                    />
                  </Box>
                )}
                {plugin.ui ? (
                  <PluginUi
                    html={plugin.ui}
                    params={plugin.manifest.params}
                    values={values}
                    texts={Object.fromEntries(Object.keys({ ...plugin.lang.en_us, ...plugin.lang[p.lang] }).map((k) => [k, fxText(plugin, k, p.lang)]))}
                    onChange={(id, v) => patch(index, { values: { ...values, [id]: v } }, `fx:${index}:${id}`)}
                  />
                ) : plugin.mountGui ? (
                  <>
                    {!noGui[plugin.manifest.id] && (
                      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
                        {([false, true] as const).map((std) => (
                          <Button key={String(std)} size="small" onClick={() => setStd(plugin.manifest.id, std)} sx={{ fontWeight: !!standard[plugin.manifest.id] === std ? 'bold' : 'normal', color: !!standard[plugin.manifest.id] === std ? 'primary.main' : 'text.secondary' }}>
                            {t(std ? 'fx.guiStandard' : 'fx.guiNative')}
                          </Button>
                        ))}
                      </Box>
                    )}
                    <PluginGui
                      plugin={plugin}
                      values={values}
                      standard={!!standard[plugin.manifest.id]}
                      zoomLabels={{ auto: t('fx.guiZoomAuto'), zoomIn: t('fx.guiZoomIn'), zoomOut: t('fx.guiZoomOut') }}
                      state={slot.state}
                      onState={(st) => patch(index, { state: st }, `fx:${index}:state`)}
                      onAvailable={(ok) => ok || setNoGui((m) => ({ ...m, [plugin.manifest.id]: true }))}
                      onChange={(id, v) => patch(index, { values: { ...values, [id]: v } }, `fx:${index}:${id}`)}
                    >
                      {fxParams}
                    </PluginGui>
                  </>
                ) : (
                  fxParams
                )}
              </>
            )}
            </Box>
          </Box>
        </Box>
      </DialogContent>
      <DialogActions>
        {p.load != null && (
          <Typography sx={{ fontSize: pevenFont('sm'), color: p.load > 0.8 ? 'error.main' : 'text.secondary', mr: 'auto' }}>{t('fx.load', { n: Math.round(p.load * 100) })}</Typography>
        )}
        {p.onTogglePlay && (
          <Button size="small" onClick={p.onTogglePlay} sx={{ mr: 'auto' }}>
            {p.playing ? t('eq.pause') : t('eq.play')}
          </Button>
        )}
        {p.onApply && (
          <Tooltip title={t('fx.applyHelp')}>
            <span>
              <Button size="small" disabled={p.busy || isNeutralChain(p.slots)} onClick={p.onApply}>
                {t('eq.apply')}
              </Button>
            </span>
          </Tooltip>
        )}
        <Button size="small" onClick={p.onClose}>
          {t('common.close')}
        </Button>
      </DialogActions>
    </WindowDialog>
  )
}
