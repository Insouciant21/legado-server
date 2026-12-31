import type { CSSProperties } from 'react'
import { M3eAssistChip, M3eFilterChip } from '@m3e/react/chips'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eOption } from '@m3e/react/option'

import { useTranslation } from 'react-i18next'
import { SourceGroupSummary, SourceSummary, UNGROUPED_SOURCE_GROUP } from './api'
import { Icon } from './icons'

export function removeGroupSourceOverrides(selectedSourceIds: string[], groupMemberIds: string[]) {
  const members = new Set(groupMemberIds)
  return selectedSourceIds.filter(id => !members.has(id))
}

export interface SearchScopeBarProps {
  groups: SourceGroupSummary[]
  sources?: SourceSummary[]
  selectedGroups?: string[]
  selectedSourceIds?: string[]
  selectedGroup?: string
  selectedSourceId?: string
  onSelectAll: () => void
  onToggleGroup?: (group: string) => void
  onOpenPicker?: () => void
  onSelectGroup?: (group: string) => void
  onSelectSource?: (sourceId: string) => void
}

export function SearchScopeBar({
  groups,
  sources,
  selectedGroups,
  selectedSourceIds,
  selectedGroup = '',
  selectedSourceId = '',
  onSelectAll,
  onToggleGroup,
  onOpenPicker,
  onSelectGroup,
  onSelectSource,
}: SearchScopeBarProps) {
  const { t } = useTranslation()
  const effectiveGroups = selectedGroups ?? (selectedGroup ? [selectedGroup] : [])
  const effectiveSourceIds = selectedSourceIds ?? (selectedSourceId ? [selectedSourceId] : [])
  const groupSet = new Set(effectiveGroups)
  const allSelected = effectiveGroups.length === 0 && effectiveSourceIds.length === 0
  const enabledGroups = groups.filter(group => group.enabledCount > 0)
  const ungroupedEnabledCount = sources
    ? sources.filter(source => source.enabled && !source.group?.trim()).length
    : undefined
  const pickerLabel = effectiveGroups.length > 0 && effectiveSourceIds.length > 0
    ? t('search.scopeMixed', '{{groups}} 分组 + {{sources}} 源', { groups: effectiveGroups.length, sources: effectiveSourceIds.length })
    : effectiveGroups.length > 0
      ? effectiveGroups.map(group => group === UNGROUPED_SOURCE_GROUP ? t('search.scopeUngrouped', '未分组') : group).join('、')
      : effectiveSourceIds.length > 0
        ? t('search.scopeSelectedSources', '已选 {{count}} 源', { count: effectiveSourceIds.length })
        : t('search.scopePickSources', '选择书源')

  const toggleGroup = onToggleGroup ?? onSelectGroup ?? (() => undefined)

  const chipItems = [
    {
      key: '__all__',
      label: t('search.scopeAll'),
      selected: allSelected,
      onClick: onSelectAll,
    },
    ...enabledGroups.map(group => ({
      key: `group:${group.name}`,
      label: `${group.name} (${group.enabledCount})`,
      selected: groupSet.has(group.name),
      onClick: () => toggleGroup(group.name),
    })),
    ...(ungroupedEnabledCount !== undefined && ungroupedEnabledCount === 0 && !groupSet.has(UNGROUPED_SOURCE_GROUP)
      ? []
      : [{
          key: '__ungrouped__',
          label: ungroupedEnabledCount !== undefined
            ? `${t('search.scopeUngrouped')} (${ungroupedEnabledCount})`
            : t('search.scopeUngrouped'),
          selected: groupSet.has(UNGROUPED_SOURCE_GROUP),
          onClick: () => toggleGroup(UNGROUPED_SOURCE_GROUP),
        }]),
  ]

  return (
    <div className="m3-row-wrap" role="group" aria-label={t('search.scopeLabel')}>
      <div role="group" className="m3-chip-set-inline" aria-label={t('search.scopeLabel')}>
        {onOpenPicker && (
          <M3eAssistChip title={t('search.scopePickerAria', '打开搜索范围选择器')} onClick={onOpenPicker}>
            <Icon slot="icon" name="sliders" size={14} />
            {pickerLabel}
          </M3eAssistChip>
        )}
        {chipItems.map(item => (
          <M3eFilterChip
            key={item.key}
            selected={item.selected}
            onBeforeInput={event => event.preventDefault()}
            onClick={item.onClick}
          >
            {item.label}
          </M3eFilterChip>
        ))}
      </div>
      {!onOpenPicker && sources && onSelectSource ? (
        <M3eDropdown
          value={selectedSourceId}
          aria-label={t('search.singleSourceAria')}
          className="m3-select-inner"
          style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
            width: 180,
          })}
          onChange={e => {
            const value = (e.currentTarget as M3eDropdownElement).value
            const nextValue = typeof value === 'string' ? value : ''
            if (nextValue !== selectedSourceId) {
              onSelectSource(nextValue)
            }
          }}
        >
          {(
            [
              { value: '', label: t('search.unlimited') },
              ...sources.map(source => ({ value: source.id, label: source.name })),
            ] as Array<{ value: string; label: string; disabled?: boolean }>
          ).map(opt => (
            <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </M3eOption>
          ))}
        </M3eDropdown>
      ) : null}
    </div>
  )
}
