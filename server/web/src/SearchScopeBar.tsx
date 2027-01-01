import { M3eIcon } from '@m3e/react/icon'
import { M3eAssistChip, M3eChipSet, M3eFilterChip } from '@m3e/react/chips'
import { M3eOption } from '@m3e/react/option'

import { useTranslation } from 'react-i18next'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { SourceGroupSummary, SourceSummary, UNGROUPED_SOURCE_GROUP } from './api'
import { decodeDropdownValue, encodeDropdownValue } from './dropdownValue'
import './icons'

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
    <div className="lgw-scope-bar" role="group" aria-label={t('search.scopeLabel')}>
      <M3eChipSet aria-label={t('search.scopeLabel')} className="lgw-filter-chip-strip">
        {onOpenPicker && (
          <M3eAssistChip title={t('search.scopePickerAria', '打开搜索范围选择器')} onClick={onOpenPicker}>
            <M3eIcon variant="rounded" name="tune" slot="icon" />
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
      </M3eChipSet>
      {!onOpenPicker && sources && onSelectSource ? (
        <M3eDropdown floatLabel="always"
          label={t('header.sources', '书源')}
          value={encodeDropdownValue(selectedSourceId)}
          aria-label={t('search.singleSourceAria')}
          hideSubscript="always"
          className="lgw-toolbar-select"
          onChange={e => {
            const nextValue = decodeDropdownValue((e.currentTarget as M3eDropdownElement).value)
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
            <M3eOption key={opt.value} value={encodeDropdownValue(opt.value)} disabled={opt.disabled}>
              {opt.label}
            </M3eOption>
          ))}
        </M3eDropdown>
      ) : null}
    </div>
  )
}
