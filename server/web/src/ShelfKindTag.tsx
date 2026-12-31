import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

export function ShelfKindTag({ bookKind, local }: { bookKind?: string; local?: boolean }) {
  const { t } = useTranslation()
  const overlayStyle = { position: 'absolute' as const, top: 6, right: 6, zIndex: 2 }
  if (local || bookKind === 'local') {
    return (
      <span
        className="m3-tag m3-tag-filled m3-tag-warning m3-tag-xs"
        style={{ ...overlayStyle } as CSSProperties}
      >
        <span className="m3-tag-label">{t('shelf.localTag', '本地')}</span>
      </span>
    )
  }
  if (bookKind === 'comic') {
    return (
      <span
        className="m3-tag m3-tag-filled m3-tag-comic m3-tag-xs"
        style={{ ...overlayStyle } as CSSProperties}
      >
        <span className="m3-tag-label">{t('shelf.comicTag', '漫画')}</span>
      </span>
    )
  }
  if (bookKind === 'audio') {
    return (
      <span
        className="m3-tag m3-tag-filled m3-tag-audio m3-tag-xs"
        style={{ ...overlayStyle } as CSSProperties}
      >
        <span className="m3-tag-label">{t('shelf.audioTag', '听书')}</span>
      </span>
    )
  }
  return null
}
