import { savedCandidate, routeValue, searchFeedback, buildJobSearchPrompt } from '@/utils/job-search'
import React, { useEffect, useRef, useState } from 'react'
import { Picker, ScrollView, Text, Textarea, View } from '@tarojs/components'
import Taro, { useLoad } from '@tarojs/taro'
import styles from './index.module.scss'
import { searchJobsByPlatform } from '@/services/pinco'
import { JobSearchResult, JobPlatform } from '@/types/pinco'
import { usePincoStore } from '@/store/usePincoStore'
import { apiRequest, getJobSearchErrorTrace } from '@/services/api'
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
const CITY_OPTIONS = ['不限', '北京', '上海', '杭州', '深圳', '南京', '广州', '成都', '重庆', '天津', '青岛']

const describeSearchError = (error: unknown) => {
  const { statusCode, errMsg, message } = (error ?? {}) as {
    statusCode?: number
    errMsg?: string
    message?: string
  }
  const detail = errMsg || message || ''
  if (statusCode === 408 || statusCode === 504 || /timeout|timed out|超时/i.test(detail)) {
    return '请求超时，请稍后重试。'
  }
  if (statusCode && statusCode >= 500) return '岗位搜索服务暂时不可用，请稍后重试。'
  if (/request:fail|network|网络|连接/i.test(detail)) return '网络连接异常，请检查网络后重试。'
  return '暂时无法完成搜索，请稍后重试。'
}

const JobSearchPage: React.FC = () => {
  usePageAnalytics('job-search')
  const [mode, setMode] = useState<'search' | 'match'>('search')
  const [query, setQuery] = useState('')
  const [experienceIndex, setExperienceIndex] = useState(0)
  const requestNo = useRef(0)
  const openingCoach = useRef(false)
  const openingMatch = useRef(false)
  const [city, setCity] = useState('不限')
  const [platform, setPlatform] = useState<JobPlatform | 'all'>('all')
  const [results, setResults] = useState<JobSearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [submitted, setSubmitted] = useState<{keyword: string; refresh: boolean} | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [sourceIssue, setSourceIssue] = useState('')
  const searched = !!submitted
  const cities = CITY_OPTIONS.includes(city) ? CITY_OPTIONS : [...CITY_OPTIONS, city]
  const userId = usePincoStore((state) => state.userProfile?.user_id)
  const openConversation = usePincoStore((state) => state.openConversation)
  const jdAnalyze = usePincoStore((state) => state.jdAnalyze)
  const seedConversation = usePincoStore((state) => state.seedConversation)
  const isSending = usePincoStore((state) => state.isSending)

  const saveJob = async (job: JobSearchResult, directCoach = false) => {
    if (!userId || !job.url) return
    try {
      const response = await apiRequest<any>('/api/v1/workspace/jobs', 'POST', {
        user_id: userId,
        ...savedCandidate(job),
      })
      if (!response?.job?.id) throw new Error('未取得岗位保存回执，请重试')
      if (directCoach) {
        await Taro.navigateTo({ url: '/pages/career/index?job=' + encodeURIComponent(response.job.id) })
        return
      }
      const dialog = await Taro.showModal({ title: response.created ? '已保存岗位' : '这个岗位已保存', content: '可补全岗位原文、练习面试或记录投递结果。', confirmText: '岗位辅导', cancelText: '继续看' })
      if (dialog.confirm) Taro.navigateTo({ url: '/pages/career/index?job=' + encodeURIComponent(response.job.id) })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存失败', icon: 'none' })
    }
  }

  const openJD = async () => {
    if (openingCoach.current) return
    openingCoach.current = true
    try {
      await Taro.navigateTo({url: '/pages/career/index?entry=manual-jd'})
    } catch {
      Taro.showToast({ title: '没能打开岗位辅导，请重试', icon: 'none' })
    } finally {
      openingCoach.current = false
    }
  }

  const openDeepMatch = async () => {
    if (openingMatch.current || isSending) return
    openingMatch.current = true
    try {
      const conditions = [city === '不限' ? '本次城市不限' : `本次目标城市：${city}`,
        experienceIndex === 0 ? '工作经验以已确认档案为准' : experienceIndex === 1 ? '搜索页未限定经验，深入匹配请先核对年限，不修改职业档案' : `本次工作年限：${experienceIndex - 2}年`,
        platform === 'all' ? '' : `当前搜索页选了${platformLabel(platform)}；深入匹配使用全平台来源，请让我先确认检索范围`
      ].filter(Boolean)
      const prompt = `请按我的背景推荐岗位并给出投递优先级。${buildJobSearchPrompt(query)}
${conditions.join('；')}。请先让我确认检索范围，结合真实岗位要求及已确认经历，区分相关证据和待核验项；信息不足时不要给虚假匹配分，深度辅导基于真实JD。`
      // Start the store task synchronously before switching tabs. Some WeChat
      // versions complete navigation without resolving the old page's promise.
      const matchTask = seedConversation('general', prompt, '岗位匹配与投递建议')
      await Promise.all([matchTask, Taro.switchTab({ url: '/pages/conversation/index' })])
    } catch {
      Taro.showToast({ title: '暂时无法开启岗位匹配，请重试', icon: 'none' })
    } finally { openingMatch.current = false }
  }

  const invalidate = () => {
    requestNo.current++
    setResults([])
    setError('')
    setNotice('')
    setSourceIssue('')
    setLoading(false)
  }

  const doSearch = (q = query, refresh = false) => {
    invalidate()
    if (q.trim().length < 2) {
      setSubmitted(null)
      Taro.showToast({title: '请至少输入两个字', icon: 'none'})
      return
    }
    setSubmitted({keyword: q.trim(), refresh})
  }

  useLoad(options => {
    const keyword = routeValue(options?.q)
    const location = routeValue(options?.city)
    if (location && location !== '全国') setCity(location)
    if (keyword) {
      setQuery(keyword)
      doSearch(keyword, options?.refresh === '1')
    }
  })

  const fetchResults = async (keyword: string, refresh: boolean) => {
    invalidate()
    const requestId = requestNo.current
    setLoading(true)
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
        limit: 20,
      })
      if (requestId !== requestNo.current) return
      const filtered = resp.jobs.filter((job) => job.verified_source && job.url)
      setResults(filtered)
      setNotice(searchFeedback(resp.query_analysis, filtered.length > 0))
      const providers = (resp.query_analysis?.providers || []).filter(p => p.provider !== 'daily_index')
      const failed = providers.filter(p => !p.ok).length
      setSourceIssue(resp.query_analysis?.status === 'sources_unavailable' || (failed > 0 && failed === providers.length) ? 'all'
        : resp.query_analysis?.status === 'partial_no_qualified_candidates' || failed > 0 ? 'partial' : '')
    } catch (err) {
      if (requestId !== requestNo.current) return
      const trace = getJobSearchErrorTrace(err)
      setError('搜索请求失败，' + describeSearchError(err) + (trace ? ' 错误参考码：' + trace : ''))
    } finally {
      if (requestId === requestNo.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (submitted) fetchResults(submitted.keyword, submitted.refresh)
    return () => { requestNo.current++ }
  }, [submitted, platform, city, experienceIndex, userId])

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

  const commonCheck = results.length > 1 ? (results[0].assessment?.check || []).filter(check => results.every(job => job.assessment?.check.includes(check))) : []
  const noEvidence = results.some(job => job.assessment && !job.assessment.evidence_links.length)
  const sharedMissing = results.length > 1 ? (results[0].assessment?.missing || []).filter(term => results.every(job => job.assessment?.missing.includes(term))) : []
  return (
    <View className={styles.page}>
      <View className={styles.modeRow}>
        <View className={`${styles.platformTab} ${mode === 'search' ? styles.platformTabActive : ''}`} onClick={() => setMode('search')}><Text>找岗位</Text></View>
        <View className={`${styles.platformTab} ${mode === 'match' ? styles.platformTabActive : ''}`} onClick={() => setMode('match')}><Text>按经历匹配</Text></View>
      </View>
      {mode === 'match' && <View className={styles.matchIntro}>
        <Text className={styles.jobSource}>下方仅为关键词初筛，不是能力或录用概率判断。可按经历找岗位，或点「保存并匹配此岗」补全真实JD，进入岗位辅导。</Text>
        <View className={styles.hotTag} onClick={openDeepMatch}><Text>开始经历匹配与投递建议</Text></View>
      </View>}
      <View className={styles.searchBar}>
        <Textarea
          className={styles.searchInput}
          value={query}
          onInput={(e) => {
            if (e.detail.value === query) return
            invalidate()
            setSubmitted(null)
            setQuery(e.detail.value)
          }}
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

      {searched && !loading && !error && !!results.length && <View className={styles.filterRow} onClick={() => doSearch(undefined, true)}>
        <Text className={styles.jobSource}>候选以原页为准 · 点此补查公开搜索结果</Text>
      </View>}
      <View className={styles.filterRow}>
        <ScrollView scrollX className={styles.platformTabs}>
          {PLATFORM_TABS.map((tab) => (
            <View
              key={tab.value}
              className={`${styles.platformTab} ${platform === tab.value ? styles.platformTabActive : ''}`}
              onClick={() => { if (tab.value !== platform) { invalidate(); setPlatform(tab.value) } }}
            >
              <Text>{tab.icon} {tab.label}</Text>
            </View>
          ))}
        </ScrollView>
        <View className={styles.cityFilter}>
          <Picker mode="selector" range={cities} value={cities.indexOf(city)} onChange={e => {
            const next = cities[Number(e.detail.value)]
            if (next && next !== city) { invalidate(); setCity(next) }
          }}>
            <Text className={styles.cityChip}>城市 · {city} ▾</Text>
          </Picker>
          <Picker mode="selector" range={EXPERIENCE} value={experienceIndex} onChange={e => {
            const index = Number(e.detail.value)
            if (index === experienceIndex) return
            invalidate()
            setExperienceIndex(index)
          }}>
            <Text className={styles.cityChip}>工作经验 · {EXPERIENCE[experienceIndex]} ▾</Text>
          </Picker>
        </View>
      </View>
      <ScrollView className={styles.results} scrollY>
        <View className={styles.resultBody}>
        {!loading && !!results.length && !!notice && <Text className={styles.warning}>{notice}</Text>}
        {!loading && !error && !!commonCheck.length && <Text className={styles.warning}>本页候选共同待核对 · {commonCheck.join('；')}</Text>}
        {mode === 'match' && !loading && !error && noEvidence && <Text className={styles.warning}>部分候选暂无直接的已确认经历关键词，不能据此判断能力；可补充经历或打开JD进一步核验。</Text>}
        {mode === 'match' && !loading && !error && !!sharedMissing.length && <Text className={styles.warning}>本页共同出现、尚未找到经历同词的术语：{sharedMissing.join('、')}（不代表能力缺失）</Text>}
        {loading && (
          <View className={styles.loadingState}>
            <Text className={styles.loadingText}>正在搜索 {platform !== 'all' ? platformLabel(platform) : '全平台'} 岗位...</Text>
          </View>
        )}

        {!loading && searched && results.length === 0 && (
          <View className={styles.emptyState}>
            <Text className={styles.emptyTitle}>{error ? '搜索失败' : sourceIssue === 'all' ? '岗位来源暂不可用' : sourceIssue === 'partial' ? '部分来源暂不可用' : notice ? '暂未获得匹配岗位' : '暂未找到符合条件的岗位'}</Text>
            <Text className={styles.emptyDesc}>{error || notice || '可以换个关键词，或调整城市和工作经验。'}</Text>
            <View className={styles.searchButton} onClick={() => doSearch(query, error || notice ? submitted?.refresh : true)}>
              <Text>{error || notice ? '重新搜索' : '补查公开来源'}</Text>
            </View>
            {!error && <View className={styles.alternatives}>
              {platform !== 'all' && <View className={styles.hotTag} onClick={() => {
                invalidate()
                setPlatform('all')
              }}><Text>保留条件，搜全部平台</Text></View>}
              <View className={styles.hotTag} onClick={openJD}><Text>粘贴已有 JD，继续辅导</Text></View>
            </View>}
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
            {job.assessment && (job.assessment.conflicts.length > 0 || job.assessment.check.some(x => !commonCheck.includes(x)) || (mode === 'match' && (job.assessment.evidence_links.length > 0 || (job.assessment.missing || []).some(x => !sharedMissing.includes(x))))) && <View className={styles.fit}>
              {!!job.assessment.conflicts.length && <Text className={styles.warning}>{job.assessment.conflicts.join('；')}</Text>}
              {!!job.assessment.check.filter(x => !commonCheck.includes(x)).length && <Text>待核对 · {job.assessment.check.filter(x => !commonCheck.includes(x)).join('；')}</Text>}
              {mode === 'match' && !!job.assessment.evidence_links.length && <Text>已确认经历曾提到 · {job.assessment.evidence_links.map(item => item.term).join('、')}（词面初筛，需核对实际深度）</Text>}
              {mode === 'match' && !!(job.assessment.missing || []).filter(x => !sharedMissing.includes(x)).length && <Text>该岗位公开材料中出现、经历尚无直接同词 · {(job.assessment.missing || []).filter(x => !sharedMissing.includes(x)).join('、')}（不代表能力缺失）</Text>}
            </View>}
            {job.source_status === 'indexed_detail' && <Text className={styles.jobSource}>公开详情采集于 {job.retrieved_at?.slice(0, 16).replace('T', ' ')} · 以原页为准</Text>}
            <View className={styles.jobFooter}>
              <Text className={styles.jobSource}>来源: {job.source}</Text>
              {job.verified_source && <Text className={styles.jobSource}> · 带来源候选，请打开确认在招</Text>}
              <View className={styles.jobFooterActions}>
                <View className={styles.linkButton} onClick={() => saveJob(job, mode === 'match')}>
                  <Text className={styles.linkButtonText}>{mode === 'match' ? '保存并匹配此岗' : '保存岗位'}</Text>
                </View>
                <View className={styles.linkButton} onClick={async () => {
                  if (!job.url) return
                  try {
                    await Taro.setClipboardData({ data: job.url })
                  } catch {
                    Taro.showToast({ title: '复制失败，请再点一次复制链接', icon: 'none' })
                  }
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
        </View>
      </ScrollView>
    </View>
  )
}

export default JobSearchPage
