import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eHeading } from '@m3e/react/heading'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { api, setCsrfToken } from './api'
import { Icon } from './icons'
import { Logo } from './Logo'

export interface LoginProps {
  onLogin: () => void
}

export function Login({ onLogin }: LoginProps) {
  const { t } = useTranslation()
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const passwordRef = useRef<M3eTextFieldElement>(null)

  useEffect(() => {
    const field = passwordRef.current
    if (!field) return
    void field.updateComplete.then(() => {
      if (field.isConnected) field.focus()
    })
  }, [])

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await api.login(password)
      setCsrfToken(result.csrfToken)
      onLogin()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('login.failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="m3-center-page m3-auth-page">
      <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-auth-card">
        <div className="m3-card-body">
          <form onSubmit={submit} className="m3-stack" style={{ gap: 20 }}>
            <div className="m3-stack" style={{ alignItems: 'center', textAlign: 'center', gap: 10 }}>
              <div
                style={{
                  width: 64,
                  height: 64,
                  borderRadius: 20,
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                  display: 'grid',
                  placeItems: 'center',
                }}
              >
                <Logo size={36} />
              </div>
              <M3eHeading variant="headline" size="small" level={1} emphasized>
                {t('login.brand')}
              </M3eHeading>
            </div>

            <M3eTextField
              ref={passwordRef}
              className="m3-text-field"
              type="password"
              passwordToggle
              showPasswordLabel="显示密码"
              hidePasswordLabel="隐藏密码"
              value={password}
              label={t('login.password')}
              placeholder={t('login.passwordPlaceholder')}
              required
              onInput={event => setPassword((event.currentTarget as M3eTextFieldElement).value)}
            >
              <Icon slot="prefix" name="key" size={18} />
            </M3eTextField>

            {error && (
              <div className="m3-card m3-alert-card m3-alert-error">
                <div role="alert" className="m3-alert">
                  <span className="m3-alert-icon">
                    <Icon name="alert" size={18} />
                  </span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">{error}</div>
                  </div>
                </div>
              </div>
            )}

            <M3eButton
              variant="filled"
              size="small"
              type="submit"
              loading={busy}
              className="m3-btn m3-btn-full"
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              {busy ? t('login.submitting') : t('login.submit')}
            </M3eButton>
          </form>
        </div>
      </M3eCard>
    </main>
  )
}
