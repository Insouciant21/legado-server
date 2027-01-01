import { M3eIcon } from '@m3e/react/icon'
import { M3eBadge } from '@m3e/react/badge'
import { M3eCallout } from '@m3e/react/callout'
import { useId, useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eExpansionPanel } from '@m3e/react/expansion-panel'
import { M3eFormField } from '@m3e/react/form-field'
import { M3eTextarea, type M3eTextareaElement } from '@m3e/react/textarea'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import { M3eSwitch } from '@m3e/react/switch'
import { M3eTab, M3eTabs } from '@m3e/react/tabs'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { api, SourceRecord, SourceSummary } from '../../api'
import { confirmDialog, isConfirmDialogOpen } from '../../ConfirmDialog'
import '../../icons'
import { toast } from '../../Toast'

import { SourceDebugModal } from './SourceDebugModal'
import { SourceVariableModal } from './SourceVariableModal'
import {
  countTabFilled,
  createNewSourceTemplate,
  formatSourceJson,
  hasLoginConfig,
  parseSourceObject,
  patchFieldValue,
  patchTopLevelValue,
  prettyPrintRawJson,
  readBoolFlag,
  readFieldValue,
  readSourceType,
  SOURCE_TABS,
  SOURCE_TYPE_OPTIONS,
  SourceFieldSpec,
  SourceJsonObject,
  SourceTabId,
} from './sourceSchema'
import { openMenuOnArrowDown } from '../../ui/menuKeyboard'
import { StatusPill } from '../../ui/EntityPrimitives'

type EditorMode = 'form' | 'json'

function CodeModal({
  field,
  value,
  readonly,
  onChange,
  onClose,
}: {
  field: SourceFieldSpec | null
  value: string
  readonly?: boolean
  onChange: (next: string) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState(value)
  const [wrap, setWrap] = useState(true)

  useEffect(() => {
    setDraft(value)
  }, [value, field?.key, field?.section])

  if (!field) return null

  return (
    <M3eDialog
      open={Boolean(field)}
      className="m3-dialog m3-dialog-xl  "
      onClosed={() => {
        if (Boolean(field)) onClose()
      }}
    >
      <div
        slot="header"
        className="m3-dialog-header-slot"
      >{`${field.label}${field.section ? ` (${field.section}.${field.key})` : ` (${field.key})`}`}</div>
      <div className="m3-dialog-body">
        <M3eFormField variant="outlined" hideSubscript="always" className="m3-code-field">
          <textarea
            aria-label={field.label}
            className="m3-code-area m3-code-area-lg"
            value={draft}
            readOnly={readonly}
            spellCheck={false}
            style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre' }}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Tab' && !readonly) {
                e.preventDefault()
                const el = e.currentTarget
                const start = el.selectionStart
                const end = el.selectionEnd
                const next = draft.slice(0, start) + '  ' + draft.slice(end)
                setDraft(next)
                window.requestAnimationFrame(() => {
                  el.selectionStart = el.selectionEnd = start + 2
                })
              }
            }}
          />
        </M3eFormField>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <M3eButton
              variant="text"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                setWrap(v => !v)
              }}
            >
              {wrap ? '关闭换行' : '自动换行'}
            </M3eButton>
            <span className="m3-body-xs m3-muted m3-mono">{draft.length} 字符</span>
            <div style={{ flex: 1 }} />
            <M3eButton
              variant="text"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              取消
            </M3eButton>
            {!readonly && (
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                className="m3-btn m3-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onChange(draft)
                  onClose()
                }}
              >
                应用
              </M3eButton>
            )}
          </>
        }
      </div>
    </M3eDialog>
  )
}

export function SourceEditor({
  selected,
  isCreating,
  onSaved,
  onCreated,
  onDeleted,
  onOpenLogin,
  onBack,
  onDirtyChange,
  inDialog,
  onCloseDialog,
  onRequestLogin,
}: {
  selected: SourceSummary | null
  isCreating: boolean
  onSaved: () => void
  onCreated: (created: SourceRecord) => void
  onDeleted: () => void
  onOpenLogin?: (source: SourceSummary) => void
  onBack?: () => void
  onDirtyChange?: (dirty: boolean) => void
  inDialog?: boolean
  onCloseDialog?: () => void
  onRequestLogin?: (source: SourceSummary) => void
}) {
  const menuId = useId()
  const { t } = useTranslation()
  const [record, setRecord] = useState<SourceRecord | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [rawText, setRawText] = useState('')
  const [savedText, setSavedText] = useState('')
  const [mode, setMode] = useState<EditorMode>('form')
  const [activeTab, setActiveTab] = useState<SourceTabId>('base')
  const [advancedOpen, setAdvancedOpen] = useState<Record<string, boolean>>({})
  const [jsonWrap, setJsonWrap] = useState(true)
  const [status, setStatus] = useState<{ message: string; isError: boolean } | null>(null)
  const [expandedField, setExpandedField] = useState<SourceFieldSpec | null>(null)
  const [showDebugModal, setShowDebugModal] = useState(false)
  const [showVariableModal, setShowVariableModal] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(true)
  const isDirtyCheckingRef = useRef(false)
  const savingRef = useRef(saving)
  savingRef.current = saving

  const isDirty = rawText !== savedText
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty

  useEffect(() => {
    onDirtyChange?.(isDirty)
  }, [isDirty, onDirtyChange])

  useEffect(() => {
    if (isCreating) {
      const initial = formatSourceJson(createNewSourceTemplate())
      setRecord(null)
      setRawText(initial)
      setSavedText(initial)
      setStatus(null)
      setActiveTab('base')
      setMode('form')
      setLoading(false)
      return
    }
    if (!selected) {
      setRecord(null)
      setRawText('')
      setSavedText('')
      setStatus(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setStatus(null)
    void api.source(selected.id).then(value => {
      if (cancelled) return
      const pretty = prettyPrintRawJson(value.json) ?? value.json
      setRecord(value)
      setRawText(pretty)
      setSavedText(pretty)
      setStatus(null)
    }).catch(error => {
      if (cancelled) return
      setStatus({ message: error instanceof Error ? error.message : '加载书源失败', isError: true })
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [selected?.id, selected?.version, selected?.enabled, isCreating])

  const parsed = useMemo(() => parseSourceObject(rawText), [rawText])
  const sourceObj = parsed.obj

  const currentName = useMemo(() => {
    const fromObj = sourceObj && typeof sourceObj.bookSourceName === 'string' ? sourceObj.bookSourceName.trim() : ''
    return fromObj || selected?.name || (isCreating ? '新建书源' : '')
  }, [sourceObj, selected?.name, isCreating])

  const currentUrl = useMemo(() => {
    const fromObj = sourceObj && typeof sourceObj.bookSourceUrl === 'string' ? sourceObj.bookSourceUrl.trim() : ''
    return fromObj || selected?.url || ''
  }, [sourceObj, selected?.url])

  const updateObject = useCallback((nextObj: SourceJsonObject) => {
    setRawText(formatSourceJson(nextObj))
    setStatus(null)
  }, [])

  const save = useCallback(async (): Promise<SourceRecord | null> => {
    if (saving) return null
    const check = parseSourceObject(rawText)
    if (!check.obj) {
      setStatus({ message: check.error || 'JSON 格式错误', isError: true })
      toast.error(check.error || 'JSON 格式错误')
      return null
    }
    const urlVal = typeof check.obj.bookSourceUrl === 'string' ? check.obj.bookSourceUrl.trim() : ''
    if (!urlVal) {
      setStatus({ message: '请填写源地址 (bookSourceUrl)', isError: true })
      toast.error('请填写源地址 (bookSourceUrl)')
      setActiveTab('base')
      return null
    }

    setSaving(true)
    try {
      if (isCreating) {
        const created = await api.createSource(rawText)
        const pretty = prettyPrintRawJson(created.json) ?? created.json
        setRecord(created)
        setRawText(pretty)
        setSavedText(pretty)
        setStatus({ message: '已创建书源', isError: false })
        toast.success('已创建书源')
        onCreated(created)
        return created
      }
      if (!record || !selected || record.id !== selected.id) return null
      const next = await api.save(selected.id, rawText, record.version)
      const pretty = prettyPrintRawJson(next.json) ?? next.json
      setRecord(next)
      setRawText(pretty)
      setSavedText(pretty)
      setStatus({ message: t('source.saved', '已保存'), isError: false })
      toast.success(t('source.saved', '已保存'))
      onSaved()
      return next
    } catch (error) {
      const msg = error instanceof Error ? error.message : t('source.saveFailed', '保存失败')
      setStatus({ message: msg, isError: true })
      toast.error(msg)
      return null
    } finally {
      setSaving(false)
    }
  }, [isCreating, onCreated, onSaved, rawText, record, saving, selected, t])

  // Ctrl+S / Cmd+S 保存快捷键（模态弹窗或确认框打开时暂停，防止穿透触发保存）
  useEffect(() => {
    if (!selected && !isCreating) return
    const hasOpenModalDialog = () => {
      if (isConfirmDialogOpen()) return true
      const openDialogs = Array.from(document.querySelectorAll('m3e-dialog')).filter(dlg =>
        dlg.shadowRoot?.querySelector('dialog[open]'),
      )
      if (inDialog) {
        return openDialogs.some(dlg => !dlg.hasAttribute('data-source-editor-dialog'))
      }
      return openDialogs.length > 0
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (hasOpenModalDialog()) return
        e.preventDefault()
        void save()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selected, isCreating, save, inDialog])

  // 对齐 Android：调试 / 登录 / 设置源变量前若有改动先自动保存
  const ensureSavedThen = async (action: (id: string) => void) => {
    if (isCreating || isDirtyRef.current) {
      const saved = await save()
      if (!saved) return
      action(saved.id)
      return
    }
    if (selected) action(selected.id)
  }

  const handleModeChange = (nextMode: EditorMode) => {
    if (nextMode === mode) return
    if (nextMode === 'form' && !parsed.obj) {
      toast.error(`JSON 语法错误，无法切换到表单：${parsed.error}`)
      setStatus({ message: `JSON 语法错误：${parsed.error}`, isError: true })
      return
    }
    if (nextMode === 'json' && parsed.obj) {
      setRawText(formatSourceJson(parsed.obj))
    }
    setMode(nextMode)
  }

  const handleValidate = async () => {
    await ensureSavedThen(id => {
      void api.validate(id).then(result => {
        const msg = result.valid
          ? (result.warnings.join('；') || t('source.validatePass', '结构校验通过'))
          : result.errors.join('；')
        setStatus({ message: msg, isError: !result.valid })
        if (result.valid) toast.success(msg)
        else toast.error(msg)
      }).catch(error => {
        const msg = error instanceof Error ? error.message : t('source.validateFailed', '校验失败')
        setStatus({ message: msg, isError: true })
      })
    })
  }

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(rawText)
      toast.success('已复制书源 JSON')
    } catch {
      toast.error('复制失败')
    }
  }

  const handlePasteJson = async () => {
    try {
      const clip = await navigator.clipboard.readText()
      const check = parseSourceObject(clip)
      if (!check.obj) {
        toast.error(`剪贴板不是有效书源 JSON：${check.error}`)
        return
      }
      const confirmed = await confirmDialog({
        title: '覆盖当前编辑内容',
        message: '确认用剪贴板中的书源 JSON 覆盖当前编辑内容？',
        confirmLabel: '覆盖',
        tone: 'danger',
      })
      if (!confirmed) return
      const nextObj = { ...check.obj }
      if (!isCreating && selected) {
        nextObj.bookSourceUrl = selected.id
      }
      setRawText(formatSourceJson(nextObj))
      setStatus({ message: '已粘贴覆盖，请检查后保存', isError: false })
    } catch {
      toast.error('无法读取剪贴板')
    }
  }

  const handleClearCookie = async () => {
    if (!selected) return
    try {
      await Promise.all([
        api.clearSourceLoginHeader(selected.id),
        api.clearSourceLoginInfo(selected.id),
      ])
      toast.success('已清空登录信息与 Cookie')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '清空失败')
    }
  }

  const handleDelete = async () => {
    if (!selected) return
    const confirmed = await confirmDialog({
      title: '删除书源',
      message: `确定删除“${selected.name}”？`,
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.remove(selected.id)
      toast.success(`已删除“${selected.name}”`)
      if (inDialog) {
        pendingClosedActionRef.current = 'deleted'
        closeEditorDialogNow()
      } else {
        onDeleted()
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败')
    }
  }

  const dialogClosingRef = useRef(false)
  const dialogElRef = useRef<HTMLElement | null>(null)
  const pendingClosedActionRef = useRef<'saved' | 'deleted' | null>(null)

  const closeEditorDialogNow = () => {
    dialogClosingRef.current = true
    setDialogOpen(false)
    const host = dialogElRef.current as unknown as { hide?: () => Promise<void> } | null
    if (host && typeof host.hide === 'function') void host.hide()
  }

  const handleDialogSave = async () => {
    if (dialogClosingRef.current) return
    const saved = await save()
    if (saved) {
      pendingClosedActionRef.current = 'saved'
      closeEditorDialogNow()
    }
  }

  const requestDialogClose = async () => {
    if (dialogClosingRef.current || isDirtyCheckingRef.current || savingRef.current) return
    if (isDirtyRef.current) {
      isDirtyCheckingRef.current = true
      let confirmed = false
      try {
        confirmed = await confirmDialog({
          title: '放弃未保存修改',
          message: '当前书源有未保存的修改，确定放弃吗？',
          confirmLabel: '放弃',
          tone: 'danger',
        })
      } finally {
        isDirtyCheckingRef.current = false
      }
      if (!confirmed) return
    }
    closeEditorDialogNow()
  }

  if (!selected && !isCreating) {
    return (
      <M3eCard variant="filled" className="m3-card m3-empty-card m3-sources-empty">
        <div slot="content" className="m3-card-body m3-empty-card-body">
          <div className="m3-empty">
            <div className="m3-empty-icon">{<M3eIcon variant="rounded" name="menu_book" />}</div>
            <div className="m3-empty-title">{t('source.selectOneSource', '选择书源以编辑')}</div>
          </div>
        </div>
      </M3eCard>
    )
  }

  const currentTabSpec = SOURCE_TABS.find(tab => tab.id === activeTab) ?? SOURCE_TABS[0]
  const primaryFields = currentTabSpec.fields.filter(f => !f.advanced)
  const advancedFields = currentTabSpec.fields.filter(f => f.advanced)
  const advancedFilledCount = advancedFields.filter(f => readFieldValue(sourceObj, f).trim() !== '').length
  const isAdvancedOpen = Boolean(advancedOpen[currentTabSpec.id])

  const enabledFlag = readBoolFlag(sourceObj, 'enabled', true)
  const exploreFlag = readBoolFlag(sourceObj, 'enabledExplore', false)
  const cookieJarFlag = readBoolFlag(sourceObj, 'enabledCookieJar', true)
  const sourceTypeVal = readSourceType(sourceObj)
  const loginCapable = Boolean(selected?.hasLogin || hasLoginConfig(sourceObj))

  const checkKeyWordVal = sourceObj
    ? readFieldValue(sourceObj, { section: 'ruleSearch', key: 'checkKeyWord', label: '' })
    : ''
  const hasExploreRule = Boolean(
    sourceObj && typeof sourceObj.exploreUrl === 'string' && sourceObj.exploreUrl.trim() !== '',
  )
  const variableCommentVal = sourceObj && typeof sourceObj.variableComment === 'string'
    ? sourceObj.variableComment
    : ''

  const renderField = (field: SourceFieldSpec) => {
    const val = readFieldValue(sourceObj, field)
    const isReadonly = Boolean(field.readonlyOnEdit && !isCreating)
    const isCodeOrMulti = field.kind === 'code' || field.kind === 'multiline'
    const fieldKey = `${field.section ?? 'root'}.${field.key}`

    return (
      <div key={fieldKey} className={`m3-source-field${field.fullWidth ? ' m3-source-field-full' : ''}`}>
        {isCodeOrMulti ? (
          <div className="m3-stack m3-gap-1">
            <div className="m3-between m3-gap-1-5">
              <label className="m3-label-sm m3-muted">
                {field.label}
                <span className="m3-mono" style={{ marginLeft: 6, opacity: 0.7 }}>
                  {field.key}
                </span>
              </label>
              <M3eIconButton
                variant="standard"
                size="extra-small"
                title="全屏编辑"
                aria-label="全屏编辑"
                className="m3-icon-btn m3-icon-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setExpandedField(field)
                }}
              >
                <M3eIcon variant="rounded" name="fullscreen" />
              </M3eIconButton>
            </div>
            <M3eTextarea
              label={`${field.label} (${field.key})`}
              hideLabel
              className={field.kind === 'code' ? 'm3-text-field m3-mono' : 'm3-text-field'}
              rows={field.rows ?? 3}
              value={val}
              readonly={isReadonly}
              placeholder={field.placeholder}
              spellCheck={false}
              onInput={e => {
                if (!sourceObj) return
                updateObject(patchFieldValue(sourceObj, field, (e.currentTarget as M3eTextareaElement).value))
              }}
            />
          </div>
        ) : (
          <M3eTextField
            type={
              (field.kind === 'number' ? 'number' : 'text') === 'number'
                ? 'text'
                : ((field.kind === 'number' ? 'number' : 'text') as
                    'text' | 'password' | 'email' | 'search' | 'tel' | 'url')
            }
            value={val}
            label={`${field.label} (${field.key})`}
            placeholder={field.placeholder}
            required={field.required}
            readonly={isReadonly}
            onInput={event => {
              const next = (event.currentTarget as M3eTextFieldElement).value
              if (!sourceObj || isReadonly) return
              updateObject(patchFieldValue(sourceObj, field, next))
            }}
            className="m3-text-field"
            style={{ width: '100%' } as CSSProperties}
            {...({
              spellcheck: String(false),
              inputmode: (field.kind === 'number' ? 'number' : 'text') === 'number' ? 'decimal' : undefined,
            } as Record<string, string | undefined>)}
          >
            <span slot="suffix" className="m3-field-suffix-slot">
              {isReadonly && val ? (
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  title="复制地址"
                  aria-label="复制地址"
                  className="m3-icon-btn m3-icon-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    e.stopPropagation()
                    void navigator.clipboard.writeText(val).then(() => toast.success('已复制源地址'))
                  }}
                >
                  <M3eIcon variant="rounded" name="content_copy" />
                </M3eIconButton>
              ) : undefined}
            </span>
          </M3eTextField>
        )}
      </div>
    )
  }

  const modeSegmented = (
    <M3eSegmentedButton className="m3-connected-group" aria-label="编辑模式">
      {(
        [
          { value: 'form', label: '表单' },
          { value: 'json', label: 'JSON' },
        ] as ReadonlyArray<{ value: EditorMode; label: string }>
      ).map(option => (
        <M3eButtonSegment
          key={option.value}
          value={option.value}
          checked={option.value === mode}
          onBeforeInput={e => e.preventDefault()}
          onClick={() => {
            if (option.value !== mode) handleModeChange(option.value)
          }}
        >
          {option.label}
        </M3eButtonSegment>
      ))}
    </M3eSegmentedButton>
  )

  const moreMenu = (
    <>
      <M3eIconButton type="button" aria-label="更多操作" title="更多操作" onKeyDown={openMenuOnArrowDown}>
        <M3eIcon variant="rounded" name="more_vert" />
        <M3eMenuTrigger htmlFor={menuId} />
      </M3eIconButton>
      <M3eMenu id={menuId} positionX="before" positionY="below">
        {(
          [
            {
              key: 'variable',
              label: '设置源变量',
              icon: <M3eIcon variant="rounded" name="data_object" />,
              onClick: () => void ensureSavedThen(() => setShowVariableModal(true)),
            },
            {
              key: 'validate',
              label: '结构校验',
              icon: <M3eIcon variant="rounded" name="check_circle" />,
              onClick: () => void handleValidate(),
            },
            {
              key: 'copy',
              label: '复制 JSON',
              icon: <M3eIcon variant="rounded" name="content_copy" />,
              onClick: () => void handleCopyJson(),
            },
            {
              key: 'paste',
              label: '粘贴覆盖',
              icon: <M3eIcon variant="rounded" name="content_paste" />,
              onClick: () => void handlePasteJson(),
            },
            ...(!isCreating && selected
              ? [
                  {
                    key: 'clear-cookie',
                    label: '清空登录与 Cookie',
                    icon: <M3eIcon variant="rounded" name="cookie" />,
                    onClick: () => void handleClearCookie(),
                  },
                  {
                    key: 'delete',
                    label: '删除书源',
                    icon: <M3eIcon variant="rounded" name="delete" />,
                    danger: true,
                    dividerBefore: true,
                    onClick: () => void handleDelete(),
                  },
                ]
              : []),
          ] as Array<{
            key: string
            label: string
            icon?: ReactNode
            danger?: boolean
            dividerBefore?: boolean
            onClick: () => void
          }>
        ).map(item => (
          <Fragment key={item.key}>
            {item.dividerBefore ? <M3eMenuGap /> : null}
            <M3eMenuItem className={item.danger ? 'm3-menu-item-danger' : undefined} onClick={item.onClick}>
              <span slot="icon" className="m3-menu-item-icon">{item.icon}</span>
              {item.label}
            </M3eMenuItem>
          </Fragment>
        ))}
      </M3eMenu>
    </>
  )

  const secondaryModals = (
    <>
      <CodeModal
        field={expandedField}
        value={expandedField ? readFieldValue(sourceObj, expandedField) : ''}
        readonly={Boolean(expandedField?.readonlyOnEdit && !isCreating)}
        onChange={nextVal => {
          if (!sourceObj || !expandedField) return
          updateObject(patchFieldValue(sourceObj, expandedField, nextVal))
        }}
        onClose={() => setExpandedField(null)}
      />

      <SourceDebugModal
        open={showDebugModal}
        sourceId={selected?.id ?? record?.id ?? null}
        sourceName={currentName}
        defaultKeyword={checkKeyWordVal}
        hasExplore={hasExploreRule}
        onClose={() => setShowDebugModal(false)}
        onApplied={onSaved}
      />

      <SourceVariableModal
        open={showVariableModal}
        sourceId={selected?.id ?? record?.id ?? null}
        sourceName={currentName}
        fallbackComment={variableCommentVal}
        onClose={() => setShowVariableModal(false)}
      />
    </>
  )

  if (inDialog) {
    return (
      <>
        <M3eDialog
          open={dialogOpen}
          dismissible
          closeLabel="关闭"
          className="lgw-dialog lgw-dialog-xl"
          data-source-editor-dialog="true"
          ref={el => { dialogElRef.current = el as unknown as HTMLElement | null }}
          onClosing={event => {
            if (dialogClosingRef.current) return
            event.preventDefault()
            void requestDialogClose()
          }}
          onClosed={() => {
            const action = pendingClosedActionRef.current
            pendingClosedActionRef.current = null
            if (action === 'saved') onSaved()
            else if (action === 'deleted') onDeleted()
            onCloseDialog?.()
          }}
        >
          <span slot="header">
            <span className="lgw-dialog-title-row">
              <span>{isCreating ? '新建书源' : currentName || '编辑书源'}</span>
              {isDirty ? <StatusPill tone="warn">未保存</StatusPill> : null}
              {!enabledFlag ? <StatusPill tone="off">停用</StatusPill> : null}
            </span>
          </span>
          <div className="lgw-dialog-body">
            <div className="lgw-toolbar-row" style={{ justifyContent: 'space-between' }}>
              <span className="m3-body-xs m3-muted m3-mono m3-truncate" style={{ flex: '1 1 220px' }}>
                {currentUrl || '填写 bookSourceUrl 作为唯一标识'}
              </span>
              {modeSegmented}
            </div>

            {status && (
  <M3eCallout variant={status.isError ? 'error' : 'secondary'} role={status.isError ? 'alert' : 'status'}>
    {status.message}
  </M3eCallout>
)}

{loading ? (
  <div className="m3-muted m3-body-sm" style={{ padding: '40px 0', textAlign: 'center' }}>
    加载书源中…
  </div>
) : mode === 'form' && sourceObj ? (
  <div className="m3-stack m3-gap-3-5">
    {/* 元开关条（对齐 Android BookSourceEditActivity 顶部） */}
    <M3eCard variant="outlined" className="m3-card">
      <div slot="content" className="m3-source-meta-bar">
        <div className="lgw-editor-switch-grid">
          <div className="lgw-switch-row lgw-editor-switch-row"><div className="lgw-switch-text"><strong>{'启用'}</strong></div><M3eSwitch
              checked={enabledFlag}
              onBeforeInput={e => e.preventDefault()}
              aria-label="启用"
              onClick={e => {
                if (e.defaultPrevented) return
                updateObject(patchTopLevelValue(sourceObj, 'enabled', !enabledFlag))
              }}
            /></div>
          <div className="lgw-switch-row lgw-editor-switch-row"><div className="lgw-switch-text"><strong>{'发现'}</strong></div><M3eSwitch
              checked={exploreFlag}
              onBeforeInput={e => e.preventDefault()}
              aria-label="发现"
              onClick={e => {
                if (e.defaultPrevented) return
                updateObject(patchTopLevelValue(sourceObj, 'enabledExplore', !exploreFlag))
              }}
            /></div>
          <div className="lgw-switch-row lgw-editor-switch-row"><div className="lgw-switch-text"><strong>{'CookieJar'}</strong></div><M3eSwitch
              checked={cookieJarFlag}
              onBeforeInput={e => e.preventDefault()}
              aria-label="CookieJar"
              onClick={e => {
                if (e.defaultPrevented) return
                updateObject(patchTopLevelValue(sourceObj, 'enabledCookieJar', !cookieJarFlag))
              }}
            /></div>
        </div>
        <div className="m3-source-type-select">
          <M3eDropdown floatLabel="always"
            label="书源类型"
            value={sourceTypeVal}
            aria-label="书源类型"
            hideSubscript="always"
            className="m3-filter-field"
            onChange={e => {
              const value = (e.currentTarget as M3eDropdownElement).value
              const nextValue = typeof value === 'string' ? value : ''
              if (nextValue !== sourceTypeVal) {
                const num = Number.parseInt(nextValue, 10)
                updateObject(
                  patchTopLevelValue(sourceObj, 'bookSourceType', Number.isFinite(num) ? num : 0),
                )
              }
            }}
          >
            {(
              SOURCE_TYPE_OPTIONS as Array<{ value: string; label: string; disabled?: boolean }>
            ).map(opt => (
              <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </M3eOption>
            ))}
          </M3eDropdown>
        </div>
      </div>
    </M3eCard>

    {/* 6 个规则分栏（对齐 Android） */}
    <div className="m3-tabs-wrap">
      <M3eTabs className="m3-tabs" variant="secondary" stretch={false}>
        {(
          SOURCE_TABS.map(tab => {
            const filled = countTabFilled(sourceObj, tab)
            return {
              value: tab.id,
              label: filled > 0 ? `${tab.label} (${filled})` : tab.label,
            }
          }) as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
        ).map(tabItem => (
          <M3eTab
            key={tabItem.value}
            selected={tabItem.value === activeTab}
            onClick={() => {
              if (tabItem.value !== activeTab) {
                setActiveTab(tabItem.value as SourceTabId)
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
              <M3eBadge className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</M3eBadge>
            ) : null}
          </M3eTab>
        ))}
      </M3eTabs>
    </div>

    {/* 当前分栏：常用字段 */}
    <div className="m3-source-field-grid">{primaryFields.map(renderField)}</div>

    {/* 当前分栏：高级字段折叠区 */}
    {advancedFields.length > 0 && (
      <M3eExpansionPanel
        key={currentTabSpec.id}
        open={isAdvancedOpen}
        onOpening={() => setAdvancedOpen(prev => ({ ...prev, [currentTabSpec.id]: true }))}
        onClosing={() => setAdvancedOpen(prev => ({ ...prev, [currentTabSpec.id]: false }))}
      >
        <span slot="header">高级字段 ({advancedFilledCount}/{advancedFields.length})</span>
        <div className="m3-source-field-grid">{advancedFields.map(renderField)}</div>
      </M3eExpansionPanel>
    )}
  </div>
) : (
  /* 原始 JSON 源码模式 */
  <div className="m3-stack m3-gap-2">
    <div className="m3-between m3-wrap m3-gap-2">
      <div className="m3-row-wrap m3-gap-1-5">
        {parsed.error ? (
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-error">JSON 语法错误</M3eBadge>
        ) : (
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-success">JSON 有效</M3eBadge>
        )}
        <span className="m3-body-xs m3-muted m3-mono">{rawText.length} 字符</span>
      </div>
      <div className="m3-row m3-gap-1-5">
        <M3eButton
          variant="text"
          size="extra-small"
          type="button"
          data-tone="neutral"
          className="m3-btn m3-btn-xs"
          onClick={e => {
            if (e.defaultPrevented) return
            setJsonWrap(v => !v)
          }}
        >
          {jsonWrap ? '关闭换行' : '自动换行'}
        </M3eButton>
        <M3eButton
          variant="outlined"
          size="extra-small"
          type="button"
          data-tone="neutral"
          className="m3-btn m3-btn-xs"
          onClick={e => {
            if (e.defaultPrevented) return
            const pretty = prettyPrintRawJson(rawText)
            if (!pretty) {
              toast.error(parsed.error || 'JSON 语法错误')
              return
            }
            setRawText(pretty)
            toast.success('已格式化')
          }}
        >
          格式化
        </M3eButton>
      </div>
    </div>

    {parsed.error && (
      <M3eCallout variant="error" role="alert">
        {parsed.error}
      </M3eCallout>
    )}

    <M3eFormField variant="outlined" hideSubscript="always" className="m3-code-field">
      <textarea
        aria-label={t('source.editorAria', '书源 JSON 编辑器')}
        className="m3-code-area m3-code-area-json"
        value={rawText}
        spellCheck={false}
        style={{ whiteSpace: jsonWrap ? 'pre-wrap' : 'pre' }}
        onChange={e => {
          setRawText(e.target.value)
          setStatus(null)
        }}
        onKeyDown={e => {
          if (e.key === 'Tab') {
            e.preventDefault()
            const el = e.currentTarget
            const start = el.selectionStart
            const end = el.selectionEnd
            const next = rawText.slice(0, start) + '  ' + rawText.slice(end)
            setRawText(next)
            window.requestAnimationFrame(() => {
              el.selectionStart = el.selectionEnd = start + 2
            })
          }
        }}
      />
    </M3eFormField>
  </div>
)}
          </div>
          <div slot="actions" className="lgw-dialog-actions">
            <div className="lgw-action-row">
              <M3eButton
                variant="tonal"
                type="button"
                disabled={loading || saving}
                onClick={() => void ensureSavedThen(() => setShowDebugModal(true))}
              >
                <M3eIcon slot="icon" variant="rounded" name="bug_report" />
                调试
              </M3eButton>
              {loginCapable ? (
                <M3eButton
                  variant="tonal"
                  type="button"
                  disabled={loading || saving}
                  onClick={() => {
                    void ensureSavedThen(() => {
                      const target = selected
                      if (!target) return
                      if (onRequestLogin) onRequestLogin(target)
                      else onOpenLogin?.(target)
                    })
                  }}
                >
                  <M3eIcon slot="icon" variant="rounded" name="key" />
                  登录
                </M3eButton>
              ) : null}
              {moreMenu}
            </div>
            <div className="lgw-dialog-actions-end">
              <M3eButton variant="text" type="button" disabled={saving} onClick={() => void requestDialogClose()}>
                取消
              </M3eButton>
              <M3eButton
                variant="filled"
                type="button"
                loading={saving}
                disabled={loading || saving}
                onClick={() => void handleDialogSave()}
              >
                保存
              </M3eButton>
            </div>
          </div>
        </M3eDialog>
        {secondaryModals}
      </>
    )
  }

  return (
    <>
      <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-source-editor-card">
        <div slot="content" className="m3-card-body">
          <div className="m3-stack">
            <div className="m3-source-editor-header">
              <div className="m3-source-header-top">
                {onBack && (
                  <div className="m3-mobile-only">
                    <M3eIconButton variant="standard" size="extra-small" aria-label="返回列表" onClick={() => onBack?.()}>
                      <M3eIcon variant="rounded" name="arrow_back" />
                    </M3eIconButton>
                  </div>
                )}
                <div className="m3-stack m3-flex-1 m3-gap-0-5">
                  <div className="m3-row-wrap m3-gap-1-5">
                    <span className="m3-title-md m3-truncate">{currentName || '未命名书源'}</span>
                    {isDirty && <M3eBadge className="m3-tag m3-tag-tonal m3-tag-warning">未保存</M3eBadge>}
                  </div>
                  {currentUrl && <span className="m3-body-xs m3-muted m3-mono m3-truncate">{currentUrl}</span>}
                </div>
                <div className="m3-source-header-more">{moreMenu}</div>
              </div>
              <div className="m3-source-header-actions">
                {modeSegmented}
                <M3eButton
                  variant="tonal"
                  size="small"
                  type="button"
                  disabled={loading || saving}
                  onClick={() => void ensureSavedThen(() => setShowDebugModal(true))}
                >
                  <span slot="icon" className="m3-slot-icon"><M3eIcon variant="rounded" name="bug_report" /></span>
                  调试
                </M3eButton>
                <M3eButton variant="filled" size="small" type="button" loading={saving} disabled={loading} onClick={() => void save()}>
                  保存
                </M3eButton>
              </div>
            </div>

            {status && (
  <M3eCallout variant={status.isError ? 'error' : 'secondary'} role={status.isError ? 'alert' : 'status'}>
    {status.message}
  </M3eCallout>
)}

{loading ? (
  <div className="m3-muted m3-body-sm" style={{ padding: '40px 0', textAlign: 'center' }}>
    加载书源中…
  </div>
) : mode === 'form' && sourceObj ? (
  <div className="m3-stack m3-gap-3-5">
    {/* 元开关条（对齐 Android BookSourceEditActivity 顶部） */}
    <M3eCard variant="outlined" className="m3-card">
      <div slot="content" className="m3-source-meta-bar">
        <div className="lgw-editor-switch-grid">
          <div className="lgw-switch-row lgw-editor-switch-row"><div className="lgw-switch-text"><strong>{'启用'}</strong></div><M3eSwitch
              checked={enabledFlag}
              onBeforeInput={e => e.preventDefault()}
              aria-label="启用"
              onClick={e => {
                if (e.defaultPrevented) return
                updateObject(patchTopLevelValue(sourceObj, 'enabled', !enabledFlag))
              }}
            /></div>
          <div className="lgw-switch-row lgw-editor-switch-row"><div className="lgw-switch-text"><strong>{'发现'}</strong></div><M3eSwitch
              checked={exploreFlag}
              onBeforeInput={e => e.preventDefault()}
              aria-label="发现"
              onClick={e => {
                if (e.defaultPrevented) return
                updateObject(patchTopLevelValue(sourceObj, 'enabledExplore', !exploreFlag))
              }}
            /></div>
          <div className="lgw-switch-row lgw-editor-switch-row"><div className="lgw-switch-text"><strong>{'CookieJar'}</strong></div><M3eSwitch
              checked={cookieJarFlag}
              onBeforeInput={e => e.preventDefault()}
              aria-label="CookieJar"
              onClick={e => {
                if (e.defaultPrevented) return
                updateObject(patchTopLevelValue(sourceObj, 'enabledCookieJar', !cookieJarFlag))
              }}
            /></div>
        </div>
        <div className="m3-source-type-select">
          <M3eDropdown floatLabel="always"
            label="书源类型"
            value={sourceTypeVal}
            aria-label="书源类型"
            hideSubscript="always"
            className="m3-filter-field"
            onChange={e => {
              const value = (e.currentTarget as M3eDropdownElement).value
              const nextValue = typeof value === 'string' ? value : ''
              if (nextValue !== sourceTypeVal) {
                const num = Number.parseInt(nextValue, 10)
                updateObject(
                  patchTopLevelValue(sourceObj, 'bookSourceType', Number.isFinite(num) ? num : 0),
                )
              }
            }}
          >
            {(
              SOURCE_TYPE_OPTIONS as Array<{ value: string; label: string; disabled?: boolean }>
            ).map(opt => (
              <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </M3eOption>
            ))}
          </M3eDropdown>
        </div>
      </div>
    </M3eCard>

    {/* 6 个规则分栏（对齐 Android） */}
    <div className="m3-tabs-wrap">
      <M3eTabs className="m3-tabs" variant="secondary" stretch={false}>
        {(
          SOURCE_TABS.map(tab => {
            const filled = countTabFilled(sourceObj, tab)
            return {
              value: tab.id,
              label: filled > 0 ? `${tab.label} (${filled})` : tab.label,
            }
          }) as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
        ).map(tabItem => (
          <M3eTab
            key={tabItem.value}
            selected={tabItem.value === activeTab}
            onClick={() => {
              if (tabItem.value !== activeTab) {
                setActiveTab(tabItem.value as SourceTabId)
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
              <M3eBadge className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</M3eBadge>
            ) : null}
          </M3eTab>
        ))}
      </M3eTabs>
    </div>

    {/* 当前分栏：常用字段 */}
    <div className="m3-source-field-grid">{primaryFields.map(renderField)}</div>

    {/* 当前分栏：高级字段折叠区 */}
    {advancedFields.length > 0 && (
      <M3eExpansionPanel
        key={currentTabSpec.id}
        open={isAdvancedOpen}
        onOpening={() => setAdvancedOpen(prev => ({ ...prev, [currentTabSpec.id]: true }))}
        onClosing={() => setAdvancedOpen(prev => ({ ...prev, [currentTabSpec.id]: false }))}
      >
        <span slot="header">高级字段 ({advancedFilledCount}/{advancedFields.length})</span>
        <div className="m3-source-field-grid">{advancedFields.map(renderField)}</div>
      </M3eExpansionPanel>
    )}
  </div>
) : (
  /* 原始 JSON 源码模式 */
  <div className="m3-stack m3-gap-2">
    <div className="m3-between m3-wrap m3-gap-2">
      <div className="m3-row-wrap m3-gap-1-5">
        {parsed.error ? (
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-error">JSON 语法错误</M3eBadge>
        ) : (
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-success">JSON 有效</M3eBadge>
        )}
        <span className="m3-body-xs m3-muted m3-mono">{rawText.length} 字符</span>
      </div>
      <div className="m3-row m3-gap-1-5">
        <M3eButton
          variant="text"
          size="extra-small"
          type="button"
          data-tone="neutral"
          className="m3-btn m3-btn-xs"
          onClick={e => {
            if (e.defaultPrevented) return
            setJsonWrap(v => !v)
          }}
        >
          {jsonWrap ? '关闭换行' : '自动换行'}
        </M3eButton>
        <M3eButton
          variant="outlined"
          size="extra-small"
          type="button"
          data-tone="neutral"
          className="m3-btn m3-btn-xs"
          onClick={e => {
            if (e.defaultPrevented) return
            const pretty = prettyPrintRawJson(rawText)
            if (!pretty) {
              toast.error(parsed.error || 'JSON 语法错误')
              return
            }
            setRawText(pretty)
            toast.success('已格式化')
          }}
        >
          格式化
        </M3eButton>
      </div>
    </div>

    {parsed.error && (
      <M3eCallout variant="error" role="alert">
        {parsed.error}
      </M3eCallout>
    )}

    <M3eFormField variant="outlined" hideSubscript="always" className="m3-code-field">
      <textarea
        aria-label={t('source.editorAria', '书源 JSON 编辑器')}
        className="m3-code-area m3-code-area-json"
        value={rawText}
        spellCheck={false}
        style={{ whiteSpace: jsonWrap ? 'pre-wrap' : 'pre' }}
        onChange={e => {
          setRawText(e.target.value)
          setStatus(null)
        }}
        onKeyDown={e => {
          if (e.key === 'Tab') {
            e.preventDefault()
            const el = e.currentTarget
            const start = el.selectionStart
            const end = el.selectionEnd
            const next = rawText.slice(0, start) + '  ' + rawText.slice(end)
            setRawText(next)
            window.requestAnimationFrame(() => {
              el.selectionStart = el.selectionEnd = start + 2
            })
          }
        }}
      />
    </M3eFormField>
  </div>
)}
          </div>
        </div>
      </M3eCard>

      {secondaryModals}
    </>
  )
}
