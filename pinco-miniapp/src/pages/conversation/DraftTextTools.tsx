import React, { useMemo, useRef, useState } from 'react'
import { Button, ScrollView, Slider, Text, View } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { DraftClipboardAction, DraftRange, draftCharacterOffsets, draftRangeIndexes, runDraftClipboardAction } from '@/utils/draft-text-selection'
import styles from './index.module.scss'

type Props = {
  value: string
  initialRange: DraftRange
  onClose: () => void
  onApply: (value: string, cursor: number) => boolean
}

export const DraftTextTools: React.FC<Props> = ({ value, initialRange, onClose, onApply }) => {
  const offsets = useMemo(() => draftCharacterOffsets(value), [value])
  const total = offsets.length - 1
  const [selection, setSelection] = useState(() => draftRangeIndexes(offsets, initialRange))
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const range = { start: offsets[selection.start], end: offsets[selection.end] }
  const selected = selection.end - selection.start

  const move = (edge: 'start' | 'end', index: number) => {
    if (busyRef.current) return
    const next = Math.max(0, Math.min(total, index))
    setSelection((current) => edge === 'start'
      ? { start: next, end: Math.max(next, current.end) }
      : { start: Math.min(next, current.start), end: next })
  }

  const edit = async (action: DraftClipboardAction) => {
    if (busyRef.current || (action !== 'paste' && !selected)) return
    busyRef.current = true
    setBusy(true)
    try {
      const result = await runDraftClipboardAction(action, value, range, {
        write: (data) => Taro.setClipboardData({ data }),
        read: async () => (await Taro.getClipboardData()).data,
      })
      if (result) {
        if (onApply(result.value, result.cursor) && (result.clipped || action === 'cut')) {
          Taro.showToast({ title: result.clipped ? '已达输入上限，未完整粘贴' : '已剪切所选文字', icon: 'none' })
        }
      } else {
        Taro.showToast({ title: action === 'paste' ? '剪贴板没有可粘贴的文字' : '已复制所选文字', icon: 'none' })
      }
    } catch {
      Taro.showToast({
        title: action === 'paste' ? '无法读取剪贴板，可长按输入框粘贴' : '未写入剪贴板，草稿未修改',
        icon: 'none',
      })
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <View className={styles.textSelectionOverlay} onClick={onClose}>
      <View id='draft-text-tools' className={styles.textSelectionPanel} onClick={(event) => event.stopPropagation()}>
        <View className={styles.draftEditorHeader}>
          <Text className={styles.textSelectionTitle}>文字编辑</Text>
          <Button id='draft-tools-close' className={styles.draftInlineButton} onClick={onClose}>完成</Button>
        </View>
        <Text id='draft-tools-status' className={styles.textSelectionHint}>
          {selected ? `已选中 ${selected} 个字符` : value ? '调整起点和终点选中文字，粘贴可在当前位置插入' : '输入框为空，可以直接粘贴'}
        </Text>
        <ScrollView scrollY className={styles.draftEditorPreview}>
          <Text>{value.slice(0, range.start)}</Text>
          {selected ? <Text id='draft-selected-text' className={styles.draftEditorHighlight}>{value.slice(range.start, range.end)}</Text> : <Text className={styles.draftEditorCaret}>│</Text>}
          <Text>{value.slice(range.end)}</Text>
        </ScrollView>
        {total > 0 && (['start', 'end'] as const).map((edge) => (
          <View key={edge} className={styles.draftRangeRow}>
            <Text className={styles.draftRangeLabel}>{edge === 'start' ? '起点' : '终点'}</Text>
            <Button id={`draft-${edge}-less`} className={styles.draftInlineButton} disabled={busy || selection[edge] === 0} onClick={() => move(edge, selection[edge] - 1)}>−</Button>
            <Slider id={`draft-${edge}-range`} className={styles.draftRangeSlider}
              min={0} max={total} value={selection[edge]} disabled={busy}
              blockSize={16} activeColor='#6740C9' onChange={(event) => move(edge, event.detail.value)} />
            <Button id={`draft-${edge}-more`} className={styles.draftInlineButton} disabled={busy || selection[edge] === total} onClick={() => move(edge, selection[edge] + 1)}>＋</Button>
          </View>
        ))}
        <View className={styles.draftEditorActions}>
          <Button id='draft-select-all' className={styles.draftInlineButton} disabled={busy || !total} onClick={() => setSelection({ start: 0, end: total })}>全选</Button>
          <Button id='draft-copy' className={styles.draftInlineButton} disabled={busy || !selected} onClick={() => void edit('copy')}>复制</Button>
          <Button id='draft-cut' className={styles.draftInlineButton} disabled={busy || !selected} onClick={() => void edit('cut')}>剪切</Button>
          <Button id='draft-paste' className={styles.draftInlineButton} disabled={busy} onClick={() => void edit('paste')}>粘贴</Button>
        </View>
      </View>
    </View>
  )
}
