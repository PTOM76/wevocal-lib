// プラグインの導入と管理の画面（設定の「プラグイン」の中身。WeVocalSynth と WeVocal Studio で共通。訳文はアプリの t を渡す）
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Box, Button, IconButton, Tab, Tabs, TextField, Typography } from '@mui/material'
import { pevenFont } from 'pevenmui'
import { fetchPackage, fxText, installPackage, installedInstruments, installedPlugins, installedTools, pluginSource, pluginsVersion, removePlugin, subscribePlugins, updatePlugin, vstPackage, vstPackageFromFile, vstPackageFromUrl, wamPackageFromUrl, jsfxPackage, jsfxPackageFromUrl, type PluginPackage } from '../plugins'
import PluginConfirmDialog, { pluginErrorText as errorText } from './PluginConfirmDialog'
import NativeJsfxList from './NativeJsfxList'
import { isNative, isNativeVst, readReaperJsfx, pickVstFolder, readNativeVst, scanNativeVst, setVstFolders, vstFolders, type NativeVst } from '../native'
import { canInstall as installable, catalogPackage, useCatalog, type CatalogPlugin } from './pluginCatalog'

/** この画面が使う訳文のキー（アプリの訳文に同じキーを置く） */
export type PluginManagerKey =
  | 'plugins.intro' | 'plugins.url' | 'plugins.add' | 'plugins.empty' | 'plugins.remove' | 'plugins.confirmTitle' | 'plugins.author' | 'plugins.version' | 'plugins.permissions'
  | 'plugins.permissionsNone' | 'plugins.notice' | 'plugins.install' | 'plugins.cancel' | 'plugins.replace' | 'plugins.update' | 'plugins.updated' | 'plugins.upToDate' | 'plugins.noSource'
  | 'plugins.vst.pick' | 'plugins.vst.notice' | 'plugins.vst.warning' | 'plugins.vst.load' | 'plugins.vst.loadHeavy' | 'plugins.error.fetch' | 'plugins.error.vst' | 'plugins.error.wam' | 'plugins.error.manifest' | 'plugins.error.api' | 'plugins.error.kind' | 'plugins.error.format' | 'plugins.error.id' | 'plugins.error.processor' | 'plugins.error.reserved'
  | 'plugins.warning.folderOnly' | 'plugins.vst.scan' | 'plugins.vst.scanEmpty' | 'plugins.vst.addFolder' | 'plugins.vst.warningNative' | 'plugins.jsfx.pick' | 'plugins.error.jsfx' | 'plugins.jsfx.scan' | 'plugins.jsfx.scanEmpty'

export type PluginManagerCatalogKey =
  | 'plugins.catalog' | 'plugins.catalog.search' | 'plugins.catalog.loading' | 'plugins.catalog.error' | 'plugins.catalog.empty' | 'plugins.catalog.unsupported' | 'plugins.catalog.installed' | 'plugins.catalog.source'

function httpsUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}

type PluginManagerProps = {
  t: (key: PluginManagerKey, vars?: Record<string, string | number>) => string
  lang: string
  /** 試験的機能の VST（DLL をエミュレーターで動かす）の入口を出すか */
  vst?: boolean
} & (
  | { registryUrl: string; catalogText: (key: PluginManagerCatalogKey) => string }
  | { registryUrl?: undefined; catalogText?: undefined }
)

export default function PluginManager(p: PluginManagerProps) {
  const t = p.t
  const ct = (key: PluginManagerCatalogKey) => p.catalogText?.(key) ?? key
  const pluginVersion = useSyncExternalStore(subscribePlugins, pluginsVersion)
  // 導入したもの（エフェクトと音源）
  const list = [...installedPlugins(), ...installedInstruments(), ...installedTools()]
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [warning, setWarning] = useState('')
  const [tab, setTab] = useState<'catalog' | 'installed'>(p.registryUrl ? 'catalog' : 'installed')
  const { catalog, status: catalogStatus, error: catalogError } = useCatalog(p.registryUrl)
  const [catalogQuery, setCatalogQuery] = useState('')
  const [installedSources, setInstalledSources] = useState<Set<string>>(() => new Set())
  // 確かめている途中のもの（導入を押すまで保存しない）
  // 更新の結果の表示（id ごと）
  const [updated, setUpdated] = useState<Record<string, string>>({})
  const update = async (id: string) => {
    setUpdated((u) => ({ ...u, [id]: '…' }))
    try {
      const r = await updatePlugin(id)
      setUpdated((u) => ({ ...u, [id]: t(r === 'updated' ? 'plugins.updated' : r === 'same' ? 'plugins.upToDate' : 'plugins.noSource') }))
    } catch (e) {
      setUpdated((u) => ({ ...u, [id]: errorText(t, e) }))
    }
  }
  const [pending, setPending] = useState<PluginPackage | null>(null)

  const fileInput = useRef<HTMLInputElement>(null)
  const jsfxInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    let active = true
    void Promise.all(list.map((plugin) => pluginSource(plugin.manifest.id))).then((sources) => {
      if (active) setInstalledSources(new Set(sources.filter((source): source is string => source !== null)))
    }).catch((e: unknown) => {
      if (active) console.error('Failed to read installed plugin sources', e)
    })
    return () => {
      active = false
    }
  }, [pluginVersion])

  const fetchIt = async () => {
    setBusy(true)
    setError('')
    setWarning('')
    try {
      const u = url.trim()
      // .dll、.vst3 で終わる URL は VST として取り込む（試験的機能がオンのとき）
      // .js で終わる URL は WebAudio Modules、.jsfx で終わる URL は JSFX として取り込む
      await offer(/\.jsfx(\?.*)?$/i.test(u) ? await jsfxPackageFromUrl(u) : p.vst && /\.(dll|vst3)(\?.*)?$/i.test(u) ? await vstPackageFromUrl(u) : /\.m?js(\?.*)?$/i.test(u) ? await wamPackageFromUrl(u) : await fetchPackage(u))
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  /** DLL のファイルを選んだとき */
  const pickDll = async (file: File | undefined) => {
    if (!file) return
    setBusy(true)
    setError('')
    setWarning('')
    try {
      await offer(await vstPackageFromFile(file))
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }
  /** JSFX のファイルを選んだとき（import で取り込むファイル（.jsfx-inc）も一緒に選べる） */
  const pickJsfx = async (picked: FileList | null | undefined) => {
    const files = [...(picked ?? [])]
    const file = files.find((f) => !/\.jsfx-inc$/i.test(f.name)) ?? files[0]
    if (!file) return
    setBusy(true)
    setError('')
    setWarning('')
    try {
      // import は、一緒に選んだファイルから名前で探し、無ければ REAPER の Effects（ネイティブ版）から探す
      const byName = new Map(files.map((f) => [f.name.toLowerCase(), f]))
      const resolve = async (path: string) => {
        const f = byName.get(path.split('/').pop()!.toLowerCase())
        return f ? f.text() : readReaperJsfx(path)
      }
      await offer(await jsfxPackage(await file.text(), file.name, resolve))
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
      if (jsfxInput.current) jsfxInput.current.value = ''
    }
  }
  /** 処理の間は押せなくし、失敗は欄の下に出す（NativeJsfxList から使う） */
  const run = async (job: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setWarning('')
    try {
      await job()
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  const installFromCatalog = async (entry: CatalogPlugin) => {
    setBusy(true)
    setError('')
    setWarning('')
    try {
      await offer(await catalogPackage(entry, p.vst))
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  // VST と JSFX（手元のファイル）は確認せずにそのまま入れる。ほかは確認のダイアログを出す
  const offer = (pkg: PluginPackage) => (pkg.manifest.format === 'vst' || pkg.manifest.id.startsWith('jsfx.') ? install(pkg) : setPending(pkg))
  async function install(pkg = pending) {
    if (!pkg) return
    setBusy(true)
    setError('')
    setWarning('')
    try {
      const cached = await installPackage(pkg)
      if (!cached) setWarning(t('plugins.warning.folderOnly'))
      setPending(null)
      setUrl('')
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  // ネイティブ版: このパソコンの VST（決まったフォルダーを探す）
  const [found, setFound] = useState<NativeVst[] | null>(null)
  const scan = async () => {
    setBusy(true)
    setError('')
    try {
      setFound(await scanNativeVst())
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  // VST を探すフォルダーを足す（足したら探し直す）
  const [folders, setFolders] = useState(vstFolders)
  const saveFolders = (dirs: string[]) => {
    setVstFolders(dirs)
    setFolders(dirs)
    if (found) void scan()
  }
  const addFolder = async () => {
    try {
      const dir = await pickVstFolder()
      if (dir && !folders.includes(dir)) {
        setVstFolders([...folders, dir])
        setFolders([...folders, dir])
        await scan()
      }
    } catch (e) {
      setError(errorText(t, e))
    }
  }
  const pickNative = async (v: NativeVst) => {
    setBusy(true)
    setError('')
    setWarning('')
    try {
      await offer(await vstPackage(await readNativeVst(v.path), v.name))
    } catch (e) {
      setError(errorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  const native = isNativeVst()
  const filteredCatalog = catalog.filter((entry) => `${entry.name} ${entry.author} ${entry.description} ${entry.categories.join(' ')} ${entry.keywords.join(' ')}`.toLocaleLowerCase().includes(catalogQuery.trim().toLocaleLowerCase()))

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t('plugins.intro')}</Typography>
      {p.registryUrl && (
        <Tabs value={tab} onChange={(_, value: 'catalog' | 'installed') => setTab(value)} variant="fullWidth">
          <Tab value="catalog" label={`${ct('plugins.catalog')} (${catalog.length})`} />
          <Tab value="installed" label={`${ct('plugins.catalog.installed')} (${list.length})`} />
        </Tabs>
      )}
      <Box sx={{ display: 'flex', gap: 1 }}>
        <TextField size="small" fullWidth value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t('plugins.url')} error={!!error} helperText={error || undefined} />
        <Button size="small" disabled={busy || !url.trim()} onClick={() => void fetchIt()} sx={{ flexShrink: 0, alignSelf: 'flex-start', height: 40 }}>
          {t('plugins.add')}
        </Button>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <input ref={jsfxInput} type="file" accept=".jsfx,.jsfx-inc,.txt,.eel,text/plain" hidden multiple onChange={(e) => void pickJsfx(e.target.files)} />
        <Button size="small" disabled={busy} onClick={() => jsfxInput.current?.click()}>
          {t('plugins.jsfx.pick')}
        </Button>
      </Box>
      {isNative() && <NativeJsfxList t={t} busy={busy} run={run} offer={offer} />}
      {p.vst && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <input ref={fileInput} type="file" accept=".dll,.vst3" hidden onChange={(e) => void pickDll(e.target.files?.[0])} />
          <Button size="small" disabled={busy} onClick={() => fileInput.current?.click()}>
            {t('plugins.vst.pick')}
          </Button>
          {native && (
            <>
              <Button size="small" disabled={busy} onClick={() => void scan()}>
                {t('plugins.vst.scan')}
              </Button>
              <Button size="small" disabled={busy} onClick={() => void addFolder()}>
                {t('plugins.vst.addFolder')}
              </Button>
            </>
          )}
          {!native && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t('plugins.vst.notice')}</Typography>}
        </Box>
      )}
      {p.vst && native && folders.map((dir) => (
        <Box key={dir} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: pevenFont('sm'), color: 'text.secondary' }}>
            {dir}
          </Typography>
          <IconButton size="small" aria-label={t('plugins.remove')} title={t('plugins.remove')} disabled={busy} onClick={() => saveFolders(folders.filter((d) => d !== dir))}>
            ×
          </IconButton>
        </Box>
      ))}
      {p.vst && found && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, maxHeight: 240, overflow: 'auto' }}>
          {!found.length && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t('plugins.vst.scanEmpty')}</Typography>}
          {found.map((v) => (
            <Box key={v.path} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography noWrap sx={{ fontSize: pevenFont('base') }}>
                  {v.name}
                </Typography>
                <Typography noWrap sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>
                  {v.vst3 ? 'VST3' : 'VST2'} · {v.bits} bit · {v.path}
                </Typography>
              </Box>
              <Button size="small" disabled={busy} onClick={() => void pickNative(v)} sx={{ flexShrink: 0 }}>
                {t('plugins.install')}
              </Button>
            </Box>
          ))}
        </Box>
      )}
      {warning && <Typography sx={{ fontSize: pevenFont('sm'), color: 'warning.main' }}>{warning}</Typography>}
      {(!p.registryUrl || tab === 'installed') && (
        <>
          {!list.length && <Typography sx={{ fontSize: pevenFont('base'), color: 'text.secondary' }}>{t('plugins.empty')}</Typography>}
          {list.map((pl) => (
            <Box key={pl.manifest.id} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography noWrap sx={{ fontSize: pevenFont('base') }}>
                  {fxText(pl, 'name', p.lang)}
                </Typography>
                <Typography noWrap sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>
                  {pl.manifest.id} · {pl.manifest.version} · {pl.manifest.author}
                </Typography>
              </Box>
              {updated[pl.manifest.id] && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{updated[pl.manifest.id]}</Typography>}
              <Button size="small" disabled={busy} onClick={() => void update(pl.manifest.id)}>
                {t('plugins.update')}
              </Button>
              <IconButton size="small" aria-label={t('plugins.remove')} title={t('plugins.remove')} disabled={busy} onClick={() => void removePlugin(pl.manifest.id)}>
                ×
              </IconButton>
            </Box>
          ))}
        </>
      )}
      {p.registryUrl && tab === 'catalog' && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <TextField size="small" value={catalogQuery} onChange={(e) => setCatalogQuery(e.target.value)} placeholder={ct('plugins.catalog.search')} />
          {catalogStatus === 'loading' && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{ct('plugins.catalog.loading')}</Typography>}
          {catalogStatus === 'error' && <Typography role="alert" sx={{ fontSize: pevenFont('sm'), color: 'error.main' }}>{ct('plugins.catalog.error')}: {catalogError}</Typography>}
          {catalogStatus === 'ready' && filteredCatalog.map((entry) => {
            const installed = installedSources.has(entry.url)
            const canInstall = installable(entry, p.vst)
            const websiteUrl = httpsUrl(entry.website)
            return (
              <Box key={entry.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, borderBottom: 1, borderColor: 'divider', py: 1 }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography sx={{ fontSize: pevenFont('base') }}>{entry.name}</Typography>
                  <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }} noWrap>
                    {entry.author}{entry.version ? ` · ${entry.version}` : ''} · {entry.categories.join(', ') || entry.type.toUpperCase()}
                  </Typography>
                  {entry.description && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{entry.description}</Typography>}
                </Box>
                {websiteUrl && <Button size="small" component="a" href={websiteUrl} target="_blank" rel="noopener noreferrer">{ct('plugins.catalog.source')}</Button>}
                {installed
                  ? <Typography sx={{ fontSize: pevenFont('sm'), color: 'success.main' }}>{ct('plugins.catalog.installed')}</Typography>
                  : canInstall
                    ? <Button size="small" disabled={busy} onClick={() => void installFromCatalog(entry)}>{t('plugins.install')}</Button>
                    : <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{ct('plugins.catalog.unsupported')}</Typography>}
              </Box>
            )
          })}
          {catalogStatus === 'ready' && !filteredCatalog.length && (
            <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{ct('plugins.catalog.empty')}</Typography>
          )}
        </Box>
      )}
      <PluginConfirmDialog t={t} lang={p.lang} pending={pending} busy={busy} onCancel={() => setPending(null)} onInstall={() => void install()} />
    </Box>
  )
}
