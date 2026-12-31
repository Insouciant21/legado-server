import { useRef, useState } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTab, M3eTabs } from '@m3e/react/tabs'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import {
  api,
  type BackupImportSummary,
  type ExternalWebDavBackup,
  type ExternalWebDavConfig,
} from './api'
import { confirmDialog } from './ConfirmDialog'
import { Icon } from './icons'

type Props = {
  onClose: () => void
  onImported: (summary: BackupImportSummary) => void
}

type Mode = 'file' | 'webdav'

const CONNECTION_STORAGE_KEY = 'legado-config-import-connection-v1'
const MAX_ZIP_BYTES = 256 * 1024 * 1024

function defaultConnection(): ExternalWebDavConfig {
  const fallback: ExternalWebDavConfig = {
    url: 'https://dav.jianguoyun.com/dav/',
    username: '',
    password: '',
    directory: 'legado',
  }
  try {
    const saved = JSON.parse(localStorage.getItem(CONNECTION_STORAGE_KEY) ?? 'null') as Partial<ExternalWebDavConfig> | null
    if (!saved) return fallback
    return {
      url: typeof saved.url === 'string' ? saved.url : fallback.url,
      username: typeof saved.username === 'string' ? saved.username : '',
      password: '',
      directory: typeof saved.directory === 'string' ? saved.directory : fallback.directory,
    }
  } catch {
    return fallback
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDate(value: number): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN')
}

export function ConfigImportModal({ onClose, onImported }: Props) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<Mode>('file')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [connection, setConnection] = useState<ExternalWebDavConfig>(defaultConnection)
  const [files, setFiles] = useState<ExternalWebDavBackup[]>([])
  const [rootUrl, setRootUrl] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [summary, setSummary] = useState<BackupImportSummary | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const updateConnection = (patch: Partial<ExternalWebDavConfig>) => {
    setConnection(previous => {
      const next = { ...previous, ...patch }
      try {
        localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify({
          url: next.url,
          username: next.username,
          directory: next.directory,
        }))
      } catch {
        // ignore
      }
      return next
    })
  }

  const finishImport = (result: BackupImportSummary) => {
    setSummary(result)
    setError('')
    onImported(result)
  }

  const importFile = async () => {
    if (!selectedFile) {
      setError('请先选择备份 ZIP')
      return
    }
    if (selectedFile.size > MAX_ZIP_BYTES) {
      setError('备份 ZIP 超过 256 MiB')
      return
    }
    const confirmed = await confirmDialog({
      title: '导入 Android 配置',
      message: `导入“${selectedFile.name}”中的 Android 配置吗？现有数据会按合并规则更新。`,
      confirmLabel: '开始导入',
    })
    if (!confirmed) return
    setBusy('file')
    setSummary(null)
    setError('')
    try {
      finishImport(await api.importBackupFile(selectedFile))
    } catch (importError) {
      setError(errorMessage(importError, '备份导入失败'))
    } finally {
      setBusy('')
    }
  }

  const loadRemoteFiles = async () => {
    if (!connection.url.trim()) {
      setError('请填写 WebDAV 地址')
      return
    }
    setBusy('list')
    setError('')
    setSummary(null)
    try {
      const result = await api.listExternalWebDavBackups(connection)
      setFiles(result.files)
      setRootUrl(result.rootUrl)
    } catch (listError) {
      setFiles([])
      setRootUrl('')
      setError(errorMessage(listError, '读取 WebDAV 失败'))
    } finally {
      setBusy('')
    }
  }

  const importRemoteFile = async (file: ExternalWebDavBackup) => {
    const confirmed = await confirmDialog({
      title: '从 WebDAV 导入配置',
      message: `从 WebDAV 导入“${file.name}”吗？现有数据会按合并规则更新。`,
      confirmLabel: '开始导入',
    })
    if (!confirmed) return
    setBusy(file.href)
    setSummary(null)
    setError('')
    try {
      finishImport(await api.importExternalWebDavBackup(connection, file.href))
    } catch (importError) {
      setError(errorMessage(importError, '备份导入失败'))
    } finally {
      setBusy('')
    }
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {t('header.webdavTitle', 'Android 备份导入')}
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack m3-gap-3-5">
          <div className="m3-tabs-wrap">
            <M3eTabs className="m3-tabs" variant="primary" stretch={false}>
              {(
                [
                  { value: 'file', label: '本地 ZIP', icon: <Icon name="importFile" size={15} /> },
                  { value: 'webdav', label: '外部 WebDAV', icon: <Icon name="cloudDownload" size={15} /> },
                ] as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
              ).map(tabItem => (
                <M3eTab
                  key={tabItem.value}
                  selected={tabItem.value === mode}
                  onClick={() => {
                    if (tabItem.value !== mode) {
                      setMode((tabItem.value as Mode) || 'file')
                      setError('')
                      setSummary(null)
                    }
                  }}
                >
                  {tabItem.icon ? (
                    <span slot="icon" className="m3-tab-icon">
                      {tabItem.icon}
                    </span>
                  ) : null}
                  {tabItem.label}
                  {typeof tabItem.badge === 'number' && tabItem.badge > 0 ? (
                    <span className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</span>
                  ) : null}
                </M3eTab>
              ))}
            </M3eTabs>
          </div>

          {mode === 'file' ? (
            <div className="m3-stack">
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip,application/x-zip-compressed"
                style={{ display: 'none' }}
                onChange={e => {
                  const file = e.target.files?.[0] ?? null
                  setSelectedFile(file)
                  setError('')
                  setSummary(null)
                }}
              />
              <div className="m3-surface-box m3-between m3-wrap">
                <div className="m3-row m3-flex-1 m3-gap-2-5">
                  <Icon name="file" size={20} />
                  <div className="m3-stack m3-gap-0-5">
                    <span className="m3-title-sm m3-truncate">
                      {selectedFile?.name ?? '选择 Android 备份 ZIP'}
                    </span>
                    {selectedFile && (
                      <span className="m3-body-xs m3-muted">{formatBytes(selectedFile.size)}</span>
                    )}
                  </div>
                </div>
                <M3eButton
                  variant="outlined"
                  size="small"
                  type="button"
                  disabled={Boolean(busy)}
                  data-tone="neutral"
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || Boolean(busy)) return
                    fileInputRef.current?.click()
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="upload" size={15} />}
                  </span>
                  选择文件
                </M3eButton>
              </div>

              <M3eButton
                variant="filled"
                size="small"
                type="button"
                loading={busy === 'file'}
                disabled={!selectedFile || Boolean(busy)}
                className="m3-btn m3-btn-full"
                style={{ width: '100%' }}
                onClick={e => {
                  if (e.defaultPrevented || !selectedFile || Boolean(busy) || busy === 'file') return
                  void importFile()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="importFile" size={16} />}
                </span>
                {busy === 'file' ? '导入中…' : '开始导入'}
              </M3eButton>
            </div>
          ) : (
            <div className="m3-stack">
              <M3eTextField
                type="url"
                value={connection.url}
                label="WebDAV 地址"
                placeholder="https://dav.jianguoyun.com/dav/"
                onInput={event => {
                  const url = (event.currentTarget as M3eTextFieldElement).value
                  updateConnection({ url })
                }}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextField>
              <div className="m3-grid-2">
                <M3eTextField
                  type="text"
                  value={connection.username}
                  label="用户名"
                  autocomplete="username"
                  onInput={event => {
                    const username = (event.currentTarget as M3eTextFieldElement).value
                    updateConnection({ username })
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="password"
                  passwordToggle
                  showPasswordLabel="显示密码"
                  hidePasswordLabel="隐藏密码"
                  value={connection.password}
                  label="密码"
                  autocomplete="current-password"
                  onInput={event => {
                    const password = (event.currentTarget as M3eTextFieldElement).value
                    updateConnection({ password })
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
              </div>
              <M3eTextField
                type="text"
                value={connection.directory}
                label="子目录"
                placeholder="legado"
                onInput={event => {
                  const directory = (event.currentTarget as M3eTextFieldElement).value
                  updateConnection({ directory })
                }}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextField>

              <M3eButton
                variant="filled"
                size="small"
                type="button"
                loading={busy === 'list'}
                disabled={Boolean(busy)}
                className="m3-btn m3-btn-full"
                style={{ width: '100%' }}
                onClick={e => {
                  if (e.defaultPrevented || Boolean(busy) || busy === 'list') return
                  void loadRemoteFiles()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="refresh" size={15} />}
                </span>
                {busy === 'list' ? '读取中…' : '读取备份列表'}
              </M3eButton>

              {rootUrl && (
                <div className="m3-row m3-gap-1-5">
                  <span className="m3-body-xs m3-muted">目录：</span>
                  <span className="m3-body-xs m3-mono m3-truncate">{rootUrl}</span>
                </div>
              )}

              {(files.length > 0 || rootUrl) && (
                <div className="m3-stack" style={{ gap: 8, maxHeight: 220, overflowY: 'auto' }}>
                  {files.map(file => (
                    <M3eCard
                      key={file.href}
                      variant="outlined"
                      className="m3-card m3-card-outlined"
                      style={{ '--legado-card-padding': '10px 12px' } as CSSProperties}
                    >
                      <div className="m3-card-body">
                        <div className="m3-between">
                          <div className="m3-stack m3-flex-1 m3-gap-0-5">
                            <span className="m3-title-sm m3-truncate">{file.name}</span>
                            <span className="m3-body-xs m3-muted">
                              {formatBytes(file.size)}
                              {file.modifiedAt ? ` · ${formatDate(file.modifiedAt)}` : ''}
                            </span>
                          </div>
                          <M3eButton
                            variant="tonal"
                            size="extra-small"
                            type="button"
                            loading={busy === file.href}
                            disabled={Boolean(busy)}
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented || Boolean(busy) || busy === file.href) return
                              void importRemoteFile(file)
                            }}
                          >
                            <M3eLoadingIndicator slot="loading-indicator" />
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name="importFile" size={14} />}
                            </span>
                            {busy === file.href ? '导入中…' : '导入'}
                          </M3eButton>
                        </div>
                      </div>
                    </M3eCard>
                  ))}
                  {rootUrl && files.length === 0 && (
                    <div className="m3-body-sm m3-muted" style={{ textAlign: 'center', padding: '16px 0' }}>
                      该目录下没有 backup 开头的 ZIP 备份
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{error}</div>
                </div>
              </div>
            </div>
          )}

          {summary && (
            <div className="m3-card m3-alert-card m3-alert-success">
              <div role="status" className="m3-alert">
                <span className="m3-alert-icon">{<Icon name="checkCircle" size={18} />}</span>
                <div className="m3-alert-body">
                  <div className="m3-alert-title">{'导入完成'}</div>
                  <div className="m3-alert-content">
                    <div className="m3-row-wrap" style={{ marginTop: 6, gap: 6 }}>
                      <span className="m3-tag m3-tag-tonal m3-tag-primary">
                        <span className="m3-tag-label">书源 {summary.sources + summary.sourcesUpdated}</span>
                      </span>
                      {(summary.rssSources ?? 0) + (summary.rssSourcesUpdated ?? 0) > 0 && (
                        <span className="m3-tag m3-tag-tonal m3-tag-primary">
                          <span className="m3-tag-label">
                            订阅源 {(summary.rssSources ?? 0) + (summary.rssSourcesUpdated ?? 0)}
                          </span>
                        </span>
                      )}
                      {(summary.rssStars ?? 0) > 0 && (
                        <span className="m3-tag m3-tag-tonal m3-tag-success">
                          <span className="m3-tag-label">订阅收藏 {summary.rssStars}</span>
                        </span>
                      )}
                      <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                        <span className="m3-tag-label">替换规则 {summary.rules + summary.rulesUpdated}</span>
                      </span>
                      <span className="m3-tag m3-tag-tonal m3-tag-success">
                        <span className="m3-tag-label">书籍 {summary.books + summary.booksUpdated}</span>
                      </span>
                      <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                        <span className="m3-tag-label">进度 {summary.progress}</span>
                      </span>
                      <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                        <span className="m3-tag-label">书签 {summary.bookmarks}</span>
                      </span>
                      {summary.skippedLocal > 0 && (
                        <span className="m3-tag m3-tag-tonal m3-tag-warning">
                          <span className="m3-tag-label">跳过本地 {summary.skippedLocal}</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <M3eButton
            variant="outlined"
            size="small"
            type="button"
            data-tone="neutral"
            className="m3-btn"
            onClick={e => {
              if (e.defaultPrevented) return
              onClose?.()
            }}
          >
            关闭
          </M3eButton>
        }
      </div>
    </M3eDialog>
  )
}
