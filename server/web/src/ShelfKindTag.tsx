import { M3eBadge } from '@m3e/react/badge'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

export function ShelfKindTag({ bookKind, local }: { bookKind?: string; local?: boolean }) {
  const { t } = useTranslation()
  const overlayStyle = { position: 'absolute' as const, top: 6, right: 6, zIndex: 2 }
  if (local || bookKind === 'local') {
    return (
      <M3eBadge className="m3-tag m3-tag-filled m3-tag-warning" style={{ ...overlayStyle } as CSSProperties}>{t('shelf.localTag', '本地')}</M3eBadge>
    )
  }
  if (bookKind === 'comic') {
    return (
      <M3eBadge className="m3-tag m3-tag-filled m3-tag-comic" style={{ ...overlayStyle } as CSSProperties}>{t('shelf.comicTag', '漫画')}</M3eBadge>
    )
  }
  if (bookKind === 'audio') {
    return (
      <M3eBadge className="m3-tag m3-tag-filled m3-tag-audio" style={{ ...overlayStyle } as CSSProperties}>{t('shelf.audioTag', '听书')}</M3eBadge>
    )
  }
  return null
}
