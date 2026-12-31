import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextarea, type M3eTextareaElement } from '@m3e/react/textarea'
import { api } from '../../api'
import { toast } from '../../Toast'

export function SourceVariableModal({
  open,
  sourceId,
  sourceName,
  fallbackComment,
  onClose,
}: {
  open: boolean
  sourceId: string | null
  sourceName: string
  fallbackComment?: string
  onClose: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [variable, setVariable] = useState('')
  const [comment, setComment] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !sourceId) return
    let cancelled = false
    setLoading(true)
    setError('')
    void api.getSourceVariable(sourceId).then(resp => {
      if (cancelled) return
      setVariable(resp.variable ?? '')
      setComment(resp.comment ?? fallbackComment ?? '')
    }).catch(err => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : '读取源变量失败')
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [open, sourceId, fallbackComment])

  const handleSave = async (nextValue: string | null) => {
    if (!sourceId) return
    setSaving(true)
    setError('')
    try {
      await api.saveSourceVariable(sourceId, nextValue)
      toast.success(nextValue ? '源变量已保存' : '源变量已清空')
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <M3eDialog
      open={open}
      className="m3-dialog m3-dialog-md  "
      onClosed={() => {
        if (open) onClose()
      }}
    >
      <div slot="header" className="m3-dialog-header-slot">{`源变量 · ${sourceName}`}</div>
      <div className="m3-dialog-body">
        <div className="m3-stack">
          {comment && (
            <div className="m3-card m3-alert-card m3-alert-info">
              <div role="status" className="m3-alert">
                <div className="m3-alert-body">
                  <div className="m3-alert-content">
                    <div style={{ whiteSpace: 'pre-wrap' }}>{comment}</div>
                  </div>
                </div>
              </div>
            </div>
          )}
          {error && (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{error}</div>
                </div>
              </div>
            </div>
          )}
          <M3eTextarea
            rows={6}
            minRows={6}
            value={variable}
            label="sourceVariable"
            placeholder="输入源变量内容（如 token、JSON 配置等）"
            disabled={loading}
            onInput={e => {
              const value = (e.currentTarget as M3eTextareaElement).value
              setVariable(value)
            }}
            className="m3-text-field m3-text-field-multiline m3-mono"
            style={{ width: '100%', fontFamily: 'var(--font-mono)' } as CSSProperties}
            {...({ spellcheck: String(false) } as Record<string, string | undefined>)}
          ></M3eTextarea>
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <M3eButton
              variant="text"
              size="small"
              type="button"
              disabled={loading || saving || !variable}
              data-tone="danger"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || loading || saving || !variable) return
                void handleSave(null)
              }}
            >
              清空
            </M3eButton>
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
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              loading={saving}
              disabled={loading}
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || loading || saving) return
                void handleSave(variable || null)
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              保存
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
