import { savedCandidate } from '@/utils/job-search'
import React, { useEffect, useRef, useState } from 'react'
import { Picker, ScrollView, Text, Textarea, View } from '@tarojs/components'
import Taro, { useLoad } from '@tarojs/taro'
import styles from './index.module.scss'
import { searchJobsByPlatform } from '@/services/pinco'
import { JobSearchResult, JobPlatform } from '@/types/pinco'
import { usePincoStore } from '@/store/usePincoStore'
import { apiRequest } from '@/services/api'
import { usePageAnalytics } from '@/hooks/usePageAnalytics'

const PLATFORM_TABS: Array<{ label: string; value: JobPlatform | 'all'; icon: string }> = [
  { label: '全部', value: 'all', icon: '🔍' },
  { label: '小红书官网', value: 'xiaohongshu', icon: '📌' },
  { label: '脉脉', value: 'maimai', icon: '💼' },
  { label: 'BOSS直聘', value: 'boss', icon: '🏢' },
  { label: '智联招聘', value: 'zhaopin', icon: '📄' },
  { label: '猎聘', value: 'liepin', icon: '🎯' },
]

const EXPERIENCE = ['跟随档案', '不限', '应届生 · 0 年', '1 年', '2 年', '3 年', '4 年', '5 年']
const CITY_OPTIONS = ['不限', '北京', '上海', '杭州', '深圳', '广州', '成都']

const JobSearchPage: React.FC = () => {
  usePageAnalytics('job-search')
  const [query, setQuery] = useState('')
  const [experienceIndex, setExperienceIndex] = useState(0)
  const requestNo = useRef(0)
  const [city, setCity] = useState('不限')
  const [platform, setPlatform] = useState<JobPlatform | 'all'>('all')
  const [results, setResults] = useState<JobSearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const userId = usePincoStore((state) => state.userProfile?.user_id)
  const openConversation = usePincoStore((state) => state.openConversation)
  const jdAnalyze = usePincoStore((state) => state.jdAnalyze)

  const saveJob = async (job: JobSearchResult) => {
    if (!userId || !job.url) return
    try {
      const response = await apiRequest<any>('/api/v1/workspace/jobs', 'POST', {
        user_id: userId,
        ...savedCandidate(job),
      })
      const dialog = await Taro.showModal({ title: response.created ? '已保存岗位' : '这个岗位已保存', content: '可补全岗位原文、练习面试或记录投递结果。', confirmText: '岗位辅导', cancelText: '继续看' })
      if (dialog.confirm) Taro.navigateTo({ url: '/pages/career/index?job=' + encodeURIComponent(response.job.id) })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存失败', icon: 'none' })
    }
  }

  useLoad((options) => {
    if (options?.q) {
      setQuery(decodeURIComponent(options.q))
      doSearch(decodeURIComponent(options.q))
    }
  })

  useEffect(() => {
    if (searched && query.trim()) {
      doSearch()
    }
  }, [platform, city, experienceIndex, userId])

  const doSearch = async (q?: string, refresh = false) => {
    const keyword = q || query
    if (!keyword.trim()) return
    const requestId = ++requestNo.current
    setResults([])
    setLoading(true)
    setSearched(true)
    try {
      const platformParam = platform === 'all' ? undefined : platform
      const resp = await searchJobsByPlatform({
        user_id: userId,
        years_experience: experienceIndex >= 2 ? experienceIndex - 2 : undefined,
        ignore_profile_years: experienceIndex === 1,
        query: keyword,
        city: city === '不限' ? undefined : city,
        platforms: platformParam,
        refresh,
        limit: 30,
      })
      if (requestId !== requestNo.current) return
      let filtered = resp.jobs
      filtered = filtered.filter((job) => job.verified_source && job.url)
      setResults(filtered)
    } catch (e) {
      if (requestId !== requestNo.current) return
      console.error('[JobSearch] failed', e)
      Taro.showToast({ title: '搜索失败，请重试', icon: 'none' })
    } finally {
      if (requestId === requestNo.current) setLoading(false)
    }
  }

  const platformLabel = (p?: string) => {
    if (!p) return '网络'
    const map: Record<string, string> = { xiaohongshu: '小红书官网', boss: 'BOSS直聘', zhaopin: '智联招聘', maimai: '脉脉', liepin: '猎聘', jike: '即刻', official: '公司官网', 'Google Jobs': 'Google Jobs' }
    return map[p] || p
  }

  const platformColor = (p?: string) => {
    if (!p) return '#6B7280'
    const map: Record<string, string> = { maimai: '#FF6B35', liepin: '#4A90D9', jike: '#F5C542', official: '#10B981', 'Google Jobs': '#4285F4' }
    return map[p] || '#6B7280'
  }

  return (
    <View className={styles.page}>
      <View className={styles.searchBar}>
        <Textarea
          className={styles.searchInput}
          value={query}
          onInput={(e) => setQuery(e.detail.value)}
          placeholder="搜索岗位，如：AI产品经理、前端开发..."
          maxlength={100}
          autoHeight
          showConfirmBar={false}
          onConfirm={() => doSearch()}
        />
        <View className={styles.searchButton} onClick={() => doSearch()}>
          <Text>{loading ? '...' : '搜索'}</Text>
        </View>
      </View>

      {searched && !loading && <View className={styles.filterRow} onClick={() => doSearch(undefined, true)}>
        <Text className={styles.jobSource}>候选以原页为准 · 点此补查公开搜索结果</Text>
      </View>}
      <View className={styles.filterRow}>
        <ScrollView scrollX className={styles.platformTabs}>
          {PLATFORM_TABS.map((tab) => (
            <View
              key={tab.value}
              className={`${styles.platformTab} ${platform === tab.value ? styles.platformTabActive : ''}`}
              onClick={() => setPlatform(tab.value)}
            >
              <Text>{tab.icon} {tab.label}</Text>
            </View>
          ))}
        </ScrollView>
        <View className={styles.cityFilter}>
          {CITY_OPTIONS.slice(0, 4).map((c) => (
            <View
              key={c}
              className={`${styles.cityChip} ${city === c ? styles.cityChipActive : ''}`}
              onClick={() => setCity(c)}
            >
              <Text>{c}</Text>
            </View>
          ))}
        </View>
      </View>

      <View className={styles.filterRow}>
        <Picker mode="selector" range={EXPERIENCE} value={experienceIndex} onChange={e => {
          const index = Number(e.detail.value)
          if (index === experienceIndex) return
          requestNo.current++
          setResults([])
          setLoading(false)
          setExperienceIndex(index)
        }}>
          <Text className={styles.cityChip}>工作经验 · {EXPERIENCE[experienceIndex]} ▾</Text>
        </Picker>
      </View>
      <ScrollView className={styles.results} scrollY>
        {loading && (
          <View className={styles.loadingState}>
            <Text className={styles.loadingText}>正在搜索 {platform !== 'all' ? platformLabel(platform) : '全平台'} 岗位...</Text>
          </View>
        )}

        {!loading && searched && results.length === 0 && (
          <View className={styles.emptyState}>
            <Text className={styles.emptyIcon}>🔍</Text>
            <Text className={styles.emptyTitle}>没有找到相关岗位</Text>
            <Text className={styles.emptyDesc}>试试换个关键词或调整筛选条件</Text>
          </View>
        )}

        {!loading && !searched && (
          <View className={styles.emptyState}>
            <Text className={styles.emptyIcon}>💼</Text>
            <Text className={styles.emptyTitle}>搜索你感兴趣的岗位</Text>
            <Text className={styles.emptyDesc}>校招和社招一起查，来源摘要请回原页核对</Text>
            <View className={styles.hotTags}>
              {['AI产品', 'AI运营', 'AI算法', 'AI研发'].map((tag) => (
                <View key={tag} className={styles.hotTag} onClick={() => { setQuery(tag); doSearch(tag) }}>
                  <Text>{tag}</Text>
                </View>
              ))}
            </View>
          </View>
        )}

        {results.map((job, idx) => (
          <View key={idx} className={styles.jobCard}>
            <View className={styles.jobHeader}>
              <Text className={styles.jobTitle}>{job.title}</Text>
              {job.salary && <Text className={styles.jobSalary}>{job.salary}</Text>}
            </View>
            <View className={styles.jobMeta}>
              <Text className={styles.jobCompany}>{job.company} · {job.location}</Text>
              <View className={styles.platformBadge} style={{ backgroundColor: platformColor(job.platform) + '1A', borderColor: platformColor(job.platform) }}>
                <Text className={styles.platformBadgeText} style={{ color: platformColor(job.platform) }}>{platformLabel(job.platform)}</Text>
              </View>
            </View>
            <Text className={styles.jobSummary}>{job.match_kind || '搜索线索'} · {job.summary}</Text>
            {job.requirements && <Text className={styles.jobSummary}>要求摘要 · {job.requirements}</Text>}
            {job.assessment && <View className={styles.fit}>
              {!!job.assessment.conflicts.length && <Text className={styles.warning}>{job.assessment.conflicts.join('；')}</Text>}
              <Text>{job.assessment.evidence_links.length ? '经历中也提到 ' + job.assessment.evidence_links.map(item => item.term).join('、') : '暂无直接的经历关键词重合，不能据此判断能力。'}</Text>
              {!!job.assessment.check.length && <Text>先核对 · {job.assessment.check.join('；')}</Text>}
              <Text>练习建议 · {job.assessment.exercise}</Text>
            </View>}
            {job.source_status === 'indexed_detail' && <Text className={styles.jobSource}>公开详情采集于 {job.retrieved_at?.slice(0, 16).replace('T', ' ')} · 以原页为准</Text>}
            <View className={styles.jobFooter}>
              <Text className={styles.jobSource}>来源: {job.source}</Text>
              {job.verified_source && <Text className={styles.jobSource}> · 带来源候选，请打开确认在招</Text>}
              <View className={styles.jobFooterActions}>
                <View className={styles.linkButton} onClick={() => saveJob(job)}>
                  <Text className={styles.linkButtonText}>保存岗位</Text>
                </View>
                <View className={styles.linkButton} onClick={() => {
                  if (!job.url) return
                  Taro.setClipboardData({ data: job.url })
                  Taro.showToast({ title: '已复制', icon: 'success' })
                }}>
                  <Text className={styles.linkButtonText}>复制链接</Text>
                </View>
                {job.url && (
                  <View className={styles.linkButton} onClick={() => {
                    Taro.navigateTo({ url: '/pages/webview/index?url=' + encodeURIComponent(job.url!) })
                  }}>
                    <Text className={styles.linkButtonText}>查看详情</Text>
                  </View>
                )}
                <View className={styles.jdButton} onClick={() => {
                  const jdContent = `${job.title} - ${job.company}\n地点: ${job.location}\n仅为公开摘要，缺失条件待核实：${job.summary}\n${job.requirements || ""}`
                  openConversation('jd', '拆岗位要求、面试重点和薪资信号')
                  Taro.switchTab({ url: '/pages/conversation/index' })
                  jdAnalyze(jdContent)
                }}>
                  <Text className={styles.jdButtonText}>解读JD</Text>
                </View>
              </View>
            </View>
          </View>
        ))}
      </ScrollView>
    </View>
  )
}

export default JobSearchPage
