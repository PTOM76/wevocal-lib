// プロジェクトを開いたとき、入っていないプラグインを一覧にして、カタログから導入できるようにするダイアログ（閉じれば素通しのまま開く）
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Box, Button, DialogActions, DialogContent, Typography } from '@mui/material'
import { WindowDialog, pevenFont } from 'pevenmui'
import { findPlugin, installPackage, pluginsVersion, subscribePlugins, vstPackage, type PluginPackage } from '../plugins'
import { findLocalVst, isNativeVst, type NativeVst } from '../native'
import PluginConfirmDialog, { pluginErrorText } from './PluginConfirmDialog'
import { canInstall, catalogPackage, findCatalogEntry, useCatalog, type CatalogPlugin } from './pluginCatalog'
import type { PluginManagerCatalogKey, PluginManagerKey } from './PluginManager'

/** このダイアログが使う訳文のキー（アプリの訳文に同じキーを置く） */
export type MissingPluginsKey = 'plugins.missing.title' | 'plugins.missing.intro' | 'plugins.missing.notFound' | 'plugins.missing.close' | 'plugins.missing.local'

export default function MissingPluginsDialog(p: {
  t: (key: PluginManagerKey | PluginManagerCatalogKey | MissingPluginsKey, vars?: Record<string, string | number>) => string
  lang: string
  open: boolean
  /** 入っていないプラグインの id */
  ids: string[]
  registryUrl: string
  /** 試験的機能の VST を導入できるか */
  vst?: boolean
  onClose: () => void
}) {
  const t = p.t
  useSyncExternalStore(subscribePlugins, pluginsVersion)
  const { catalog, status, error: catalogError } = useCatalog(p.open ? p.registryUrl : undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<PluginPackage | null>(null)
  // ネイティブ版: このパソコンの VST から、同じ DLL を探す（id → 見つけたもの）
  const [local, setLocal] = useState<Record<string, { vst: NativeVst; data: ArrayBuffer }>>({})
  useEffect(() => {
    if (!p.open || !p.vst || !isNativeVst()) return
    let alive = true
    void (async () => {
      for (const id of p.ids.filter((x) => x.startsWith('vst.'))) {
        const hit = await findLocalVst(id)
        if (alive && hit) setLocal((l) => ({ ...l, [id]: hit }))
      }
    })()
    return () => {
      alive = false
    }
  }, [p.open, p.vst, p.ids.join(',')])
  const pickLocal = async (hit: { vst: NativeVst; data: ArrayBuffer }) => {
    setBusy(true)
    setError('')
    try {
      await offer(await vstPackage(hit.data, hit.vst.name))
    } catch (e) {
      setError(pluginErrorText(t, e))
    } finally {
      setBusy(false)
    }
  }

  const pick = async (entry: CatalogPlugin) => {
    setBusy(true)
    setError('')
    try {
      await offer(await catalogPackage(entry, p.vst))
    } catch (e) {
      setError(pluginErrorText(t, e))
    } finally {
      setBusy(false)
    }
  }
  // VST は確認せずにそのまま入れる。ほかは確認のダイアログを出す
  const offer = (pkg: PluginPackage) => (pkg.manifest.format === 'vst' ? install(pkg) : setPending(pkg))
  async function install(pkg = pending) {
    if (!pkg) return
    setBusy(true)
    setError('')
    try {
      await installPackage(pkg)
      setPending(null)
    } catch (e) {
      setError(pluginErrorText(t, e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <WindowDialog open={p.open} onClose={p.onClose} title={t('plugins.missing.title')} name="missingPlugins" width={520} height={420} dialogProps={{ fullWidth: true, maxWidth: 'sm' }}>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t('plugins.missing.intro')}</Typography>
          {status === 'loading' && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t('plugins.catalog.loading')}</Typography>}
          {status === 'error' && <Typography role="alert" sx={{ fontSize: pevenFont('sm'), color: 'error.main' }}>{t('plugins.catalog.error')}: {catalogError}</Typography>}
          {error && <Typography role="alert" sx={{ fontSize: pevenFont('sm'), color: 'error.main' }}>{error}</Typography>}
          {p.ids.map((id) => {
            const entry = findCatalogEntry(catalog, id)
            const installed = !!findPlugin(id)
            return (
              <Box key={id} sx={{ display: 'flex', alignItems: 'center', gap: 1, borderBottom: 1, borderColor: 'divider', py: 1 }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography noWrap sx={{ fontSize: pevenFont('base') }}>{entry?.name ?? id}</Typography>
                  <Typography noWrap sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>
                    {entry ? `${id} · ${entry.author}` : id}
                  </Typography>
                </Box>
                {installed
                  ? <Typography sx={{ fontSize: pevenFont('sm'), color: 'success.main' }}>{t('plugins.catalog.installed')}</Typography>
                  : local[id]
                    ? <Button size="small" disabled={busy} onClick={() => void pickLocal(local[id])} title={local[id].vst.path}>{t('plugins.missing.local')}</Button>
                  : entry && canInstall(entry, p.vst)
                    ? <Button size="small" disabled={busy} onClick={() => void pick(entry)}>{t('plugins.install')}</Button>
                    : status === 'ready' && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{t(entry ? 'plugins.catalog.unsupported' : 'plugins.missing.notFound')}</Typography>}
              </Box>
            )
          })}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button size="small" onClick={p.onClose}>
          {t(p.ids.every((id) => findPlugin(id)) ? 'plugins.missing.close' : 'plugins.cancel')}
        </Button>
      </DialogActions>
      <PluginConfirmDialog t={t} lang={p.lang} pending={pending} busy={busy} onCancel={() => setPending(null)} onInstall={() => void install()} />
    </WindowDialog>
  )
}
