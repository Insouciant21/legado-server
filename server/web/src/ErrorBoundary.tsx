import { M3eIcon } from '@m3e/react/icon'
import { M3eCallout } from '@m3e/react/callout'
import React from 'react'
import { Component, ErrorInfo, type ReactNode } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { i18n } from './i18n'
import './icons'

interface Props {
  children: ReactNode
  fallback?: ReactNode
}

interface State {
  hasError: boolean
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  }

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error }
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught React error:', error, errorInfo)
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null })
    if (typeof window !== 'undefined') {
      location.replace('/library/')
    }
  }

  private handleBackToShelf = () => {
    this.setState({ hasError: false, error: null })
    if (typeof window !== 'undefined') {
      location.assign('/library/')
    }
  }

  public render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback
      }
      return (
        <div className="m3-center-page">
          <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-error-card">
            <div slot="content" className="m3-card-body">
              <div className="m3-stack m3-gap-4">
                <M3eCallout variant="error" role="alert">
                  <span slot="icon">{<M3eIcon variant="rounded" name="warning" />}</span>
                  <span slot="label">{i18n.t('errorBoundary.title')}</span>
                  {this.state.error?.message || i18n.t('errorBoundary.desc')}
                </M3eCallout>
                <div className="m3-row" style={{ justifyContent: 'center', gap: 10 }}>
                  <M3eButton
                    variant="filled"
                    size="small"
                    type="button"
                    className="m3-btn"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      this.handleReset?.()
                    }}
                  >
                    {i18n.t('errorBoundary.retry')}
                  </M3eButton>
                  <M3eButton
                    variant="outlined"
                    size="small"
                    type="button"
                    className="m3-btn"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      this.handleBackToShelf?.()
                    }}
                  >
                    {i18n.t('errorBoundary.backHome')}
                  </M3eButton>
                </div>
              </div>
            </div>
          </M3eCard>
        </div>
      )
    }

    return this.props.children
  }
}
