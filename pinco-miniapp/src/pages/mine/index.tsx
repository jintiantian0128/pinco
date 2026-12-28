import React, { useEffect, useRef, useState } from 'react'
import { Text, Textarea, View, Switch, Picker } from '@tarojs/components'
import Taro, { useDidShow, usePullDownRefresh, useShareAppMessage } from '@tarojs/taro'
import classnames from 'classnames'
import styles from './index.module.scss'
import { usePincoStore } from '@/store/usePincoStore'
import { usePageAnalytics } from '@/hooks/usePageAnalytics'
import { BookingItem, ContributionStatus, ConversationScenario, TriageStage } from '@/types/pinco'
import { apiRequest } from '@/services/api'
import {
  fetchContributionStatus,
  reviewExpertBooking,
} from '@/services/pinco'

const STAGES: Array<{ id: TriageStage; label: string }> = [
  { id: 'starting', label: '刚开始找' },
  { id: 'no_reply', label: '投了没回音' },
  { id: 'interview', label: '卡在面试' },
  { id: 'offer', label: 'Offer纠结' },
]

const TIME_OPTIONS = ['30分钟', '1小时', '2小时', '半天']
const MATERIAL_OPTIONS = ['简历', 'JD', '面试邀约', 'Offer', '都没有']
const ANXIETY_OPTIONS = ['不知道投什么', '简历没回音', '面试答不好', '不知道怎么选offer']
const PILOT_SCORE_OPTIONS = [1, 2, 3, 4, 5]
const localDateString = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

type PilotFeedback = {
  professional_value_score: number
  emotional_value_score: number
  return_intent: 'yes' | 'unsure' | 'no'
  most_helpful: string
  biggest_blocker: string
  updated_at?: string
}

type PilotDraft = {
  professionalValueScore: number
  emotionalValueScore: number
  pilotReturnIntent: 'yes' | 'unsure' | 'no' | ''
  pilotMostHelpful: string
  pilotBiggestBlocker: string
}
const newPilotScope = (userId: string) => ({
  userId,
  draft: { professionalValueScore: 0, emotionalValueScore: 0, pilotReturnIntent: '', pilotMostHelpful: '', pilotBiggestBlocker: '' } as PilotDraft,
  revision: 0,
  saved: false,
  activeSubmit: null as object | null,
  mounted: true,
})

const SUPPORT_MODES = ['listen', 'listen_then_action', 'action', 'direct'] as const
type SupportMode = typeof SUPPORT_MODES[number]
type SupportPreferences = { mode: SupportMode; follow_up_enabled: boolean; memory_consent: boolean }
type SupportPhase = 'idle' | 'loading' | 'ready' | 'saving' | 'retry' | 'rechecking'
const decodeSupportPreferences = (value: unknown): SupportPreferences => {
  if (!value || typeof value !== 'object') throw new Error('陪伴偏好返回无效')
  const data = value as Partial<SupportPreferences>
  if (!data.mode || !SUPPORT_MODES.includes(data.mode) || typeof data.follow_up_enabled !== 'boolean' || typeof data.memory_consent !== 'boolean') throw new Error('陪伴偏好返回无效')
  return { mode: data.mode, follow_up_enabled: data.follow_up_enabled, memory_consent: data.memory_consent }
}
const newSupportScope = (userId: string) => ({ userId, mounted: true, revision: 0, confirmed: null as SupportPreferences | null, phase: 'idle' as SupportPhase, uncertain: false, note: '' })

const MinePage: React.FC = () => {
  usePageAnalytics('mine')
  const bookings = usePincoStore((state) => state.bookings)
  const notifications = usePincoStore((state) => state.notifications)
  const refreshServiceHealth = usePincoStore((state) => state.refreshServiceHealth)
  const bootstrap = usePincoStore((state) => state.bootstrap)
  const userProfile = usePincoStore((state) => state.userProfile)
  const jobProgress = usePincoStore((state) => state.jobProgress)
  const careerReminders = usePincoStore((state) => state.careerReminders)
  const refreshCareerReminders = usePincoStore((state) => state.refreshCareerReminders)
  const createCareerReminder = usePincoStore((state) => state.createCareerReminder)
  const updateCareerReminderStatus = usePincoStore((state) => state.updateCareerReminderStatus)
  const todayTasks = usePincoStore((state) => state.todayTasks)
  const toggleTodayTask = usePincoStore((state) => state.toggleTodayTask)
  const buildTaskCompletionPrompt = usePincoStore((state) => state.buildTaskCompletionPrompt)
  const clearDoneTasks = usePincoStore((state) => state.clearDoneTasks)
  const addTodayTasks = usePincoStore((state) => state.addTodayTasks)
  const generateTasksFromTriage = usePincoStore((state) => state.generateTasksFromTriage)
  const openConversation = usePincoStore((state) => state.openConversation)
  const seedConversation = usePincoStore((state) => state.seedConversation)
  const startInterview = usePincoStore((state) => state.startInterview)
  const clearMessages = usePincoStore((state) => state.clearMessages)
  const membership = usePincoStore((state) => state.membership)
  const cancelBookingOrder = usePincoStore((state) => state.cancelBookingOrder)
  const refreshBookings = usePincoStore((state) => state.refreshBookings)
  const interviewJobs = jobProgress.filter((item) => ['interview1', 'interview2', 'hr'].includes(item.status))
  const appliedJobs = jobProgress.filter((item) => item.status === 'applied')
  const offerJobs = jobProgress.filter((item) => item.status === 'offer')

  const [showTriage, setShowTriage] = useState(false)
  const [triageStage, setTriageStage] = useState<TriageStage>('no_reply')
  const [triageRole, setTriageRole] = useState('')
  const [triageTime, setTriageTime] = useState('2小时')
  const [triageMaterials, setTriageMaterials] = useState<string[]>(['简历'])
  const [triageAnxiety, setTriageAnxiety] = useState('简历没回音')
  const supportUserId = userProfile?.user_id || ''
  const supportScopeRef = useRef(newSupportScope(supportUserId))
  const [, refreshSupportView] = useState(0)
  if (supportScopeRef.current.userId !== supportUserId) supportScopeRef.current = newSupportScope(supportUserId)
  const supportScope = supportScopeRef.current
  const supportPreferences = supportScope.confirmed
  const supportEditable = supportScope.phase === 'ready' && Boolean(supportPreferences)
  const supportScopeCurrent = (scope: ReturnType<typeof newSupportScope>) => scope.mounted && supportScopeRef.current === scope && (usePincoStore.getState().userProfile?.user_id || '') === scope.userId
  const redrawSupport = () => refreshSupportView(value => value + 1)
  const loadSupportPreferences = async (scope = supportScope) => {
    if (!supportScopeCurrent(scope) || !scope.userId || ['loading', 'rechecking', 'saving'].includes(scope.phase)) return
    const request = ++scope.revision
    const current = () => supportScopeCurrent(scope) && request === scope.revision
    scope.phase = scope.uncertain ? 'rechecking' : 'loading'
    scope.note = scope.uncertain ? '保存结果未确认，正在重新核对服务端偏好…' : '正在同步陪伴偏好…'
    redrawSupport()
    try {
      const result = await apiRequest<SupportPreferences>(`/api/v1/support/preferences?user_id=${encodeURIComponent(scope.userId)}`, 'GET', undefined, { identityBoundUserId: scope.userId })
      if (!current()) return
      scope.confirmed = decodeSupportPreferences(result)
      scope.phase = 'ready'
      scope.note = scope.uncertain ? '已重新核对服务端当前偏好，可按需再次修改。' : '已同步当前陪伴偏好。'
      scope.uncertain = false
    } catch (error) {
      if (!current()) return
      console.warn('[Mine] load support preferences failed', error)
      scope.phase = 'retry'
      scope.note = scope.uncertain ? '保存结果仍未确认，显示上次确认值。请重新核对后再修改。' : '陪伴偏好暂未同步，请重新读取后再修改。'
    } finally { if (current()) redrawSupport() }
  }
  const [reviewBookingId, setReviewBookingId] = useState('')
  const [reviewScore, setReviewScore] = useState(5)
  const [reviewComment, setReviewComment] = useState('')
  const [reminderJobId, setReminderJobId] = useState('')
  const [reminderDate, setReminderDate] = useState(() => localDateString(new Date(Date.now() + 86400000)))
  const [reminderTime, setReminderTime] = useState('10:00')
  const [contribution, setContribution] = useState<ContributionStatus | null>(null)
  const pilotUserId = userProfile?.user_id || ''
  const pilotScopeRef = useRef(newPilotScope(pilotUserId))
  const [, refreshPilotView] = useState(0)
  if (pilotScopeRef.current.userId !== pilotUserId) {
    // Reset before rendering any previous account's answers.
    pilotScopeRef.current = newPilotScope(pilotUserId)
  }
  const pilotScope = pilotScopeRef.current
  const { professionalValueScore, emotionalValueScore, pilotReturnIntent, pilotMostHelpful, pilotBiggestBlocker } = pilotScope.draft
  const pilotFeedbackSaved = pilotScope.saved
  const pilotFeedbackSaving = pilotScope.activeSubmit !== null
  const pilotScopeCurrent = (scope: ReturnType<typeof newPilotScope>) =>
    scope.mounted && pilotScopeRef.current === scope && (usePincoStore.getState().userProfile?.user_id || '') === scope.userId
  const updatePilotDraft = (patch: Partial<PilotDraft>) => {
    if (!pilotScopeCurrent(pilotScope)) return
    pilotScope.draft = { ...pilotScope.draft, ...patch }
    pilotScope.revision++
    pilotScope.saved = false
    refreshPilotView(value => value + 1)
  }

  const ensureMineUserId = async () => {
    let userId = usePincoStore.getState().userProfile?.user_id
    if (!userId) {
      await bootstrap()
      userId = usePincoStore.getState().userProfile?.user_id
    }
    if (!userId) {
      Taro.showToast({ title: '身份初始化失败，请检查网络后重试', icon: 'none' })
      return ''
    }
    return userId
  }

  const loadContribution = async () => {
    if (!userProfile?.user_id) return
    try {
      setContribution(await fetchContributionStatus(userProfile.user_id))
    } catch (error) {
      console.warn('[Mine] contribution status failed', error)
    }
  }

  const submitExpertReview = async (bookingId: string) => {
    if (reviewComment.trim().length < 2) {
      Taro.showToast({ title: '请写下真实服务感受', icon: 'none' })
      return
    }
    const userId = await ensureMineUserId()
    if (!userId) return
    try {
      await reviewExpertBooking(bookingId, userId, reviewScore, reviewComment.trim())
      setReviewBookingId('')
      setReviewComment('')
      await refreshServiceHealth()
      Taro.showToast({ title: '真实评价已发布', icon: 'success' })
    } catch (error) {
      console.error('[Mine] expert review failed', error)
      Taro.showToast({ title: '评价失败，请刷新后重试', icon: 'none' })
    }
  }

  const cancelBooking = async (booking: BookingItem) => {
    const userId = await ensureMineUserId()
    if (!userId) return
    const confirmed = await Taro.showModal({
      title: '取消预约意向',
      content: '1.0 公测仅收集免费预约意向。取消后若专家已确认，时段会重新释放。',
      confirmText: '确认取消',
    })
    if (!confirmed.confirm) return
    try {
      await cancelBookingOrder(booking.id)
      Taro.showToast({ title: '预约意向已取消', icon: 'none' })
    } catch (error) {
      console.error('[Mine] cancel booking failed', error)
      Taro.showToast({ title: '取消失败，请刷新重试', icon: 'none' })
    }
  }

  const openBookingMessages = (bookingId: string) => {
    Taro.navigateTo({ url: `/pages/booking-chat/index?booking_id=${encodeURIComponent(bookingId)}` })
  }

  const saveCareerReminder = async (jobId: string) => {
    try {
      await createCareerReminder(jobId, `${reminderDate}T${reminderTime}:00+08:00`, '回看求职进度并决定下一步')
      setReminderJobId('')
      Taro.showToast({ title: '跟进提醒已保存', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '提醒保存失败，请重试', icon: 'none' })
    }
  }

  const getBookingMessageLabel = (booking: BookingItem) => {
    if (booking.consultation_type === 'chat') {
      return booking.status_code === 'confirmed' ? '进入图文咨询' : '查看预约进展 / 咨询消息'
    }
    return '查看联系方式 / 咨询消息'
  }

  useEffect(() => {
    const scope = supportScopeRef.current
    scope.mounted = true
    void loadSupportPreferences(scope)
    return () => { scope.mounted = false; scope.revision++; scope.phase = 'idle' }
  }, [supportUserId])

  useEffect(() => {
    const scope = pilotScopeRef.current
    scope.mounted = true
    let active = true
    if (scope.userId) {
      apiRequest<{ feedback: PilotFeedback | null }>(`/api/v1/pilot/feedback?user_id=${encodeURIComponent(scope.userId)}`, 'GET', undefined, { identityBoundUserId: scope.userId })
        .then(({ feedback }) => {
          if (!active || !pilotScopeCurrent(scope) || scope.revision !== 0 || scope.activeSubmit || !feedback) return
          scope.draft = {
            professionalValueScore: feedback.professional_value_score,
            emotionalValueScore: feedback.emotional_value_score,
            pilotReturnIntent: feedback.return_intent,
            pilotMostHelpful: feedback.most_helpful || '',
            pilotBiggestBlocker: feedback.biggest_blocker || '',
          }
          scope.saved = true
          refreshPilotView(value => value + 1)
        })
        .catch((error) => { if (active && pilotScopeCurrent(scope)) console.warn('[Mine] load pilot feedback failed', error) })
    }
    return () => { active = false; scope.mounted = false }
  }, [pilotUserId])

  const submitPilotFeedback = async () => {
    const scope = pilotScope
    if (!pilotScopeCurrent(scope) || scope.activeSubmit) return
    const draft = scope.draft
    if (!draft.professionalValueScore || !draft.emotionalValueScore || !draft.pilotReturnIntent) {
      Taro.showToast({ title: '请完成三项选择', icon: 'none' })
      return
    }
    const submission = {}
    const revision = scope.revision
    scope.activeSubmit = submission
    refreshPilotView(value => value + 1)
    const isCurrent = () => pilotScopeCurrent(scope) && scope.activeSubmit === submission
    try {
      if (!scope.userId) {
        const restored = await ensureMineUserId()
        if (restored && pilotScopeRef.current === scope) Taro.showToast({ title: '身份已恢复，请重新填写反馈', icon: 'none' })
        return // Never submit an anonymous draft under a newly established identity.
      }
      if (!isCurrent()) return
      await apiRequest('/api/v1/pilot/feedback', 'POST', {
        user_id: scope.userId,
        professional_value_score: draft.professionalValueScore,
        emotional_value_score: draft.emotionalValueScore,
        return_intent: draft.pilotReturnIntent,
        most_helpful: draft.pilotMostHelpful.trim(),
        biggest_blocker: draft.pilotBiggestBlocker.trim(),
      }, { identityBoundUserId: scope.userId })
      if (!isCurrent()) return
      if (scope.revision === revision) {
        scope.saved = true
        Taro.showToast({ title: '已收到，感谢共创', icon: 'success' })
      } else {
        Taro.showToast({ title: '上一版已收到，当前修改尚未提交', icon: 'none' })
      }
    } catch (error) {
      if (!isCurrent()) return
      console.error('[Mine] submit pilot feedback failed', error)
      Taro.showToast({ title: '提交失败，内容仍保留', icon: 'none' })
    } finally {
      if (isCurrent()) {
        scope.activeSubmit = null
        refreshPilotView(value => value + 1)
      }
    }
  }

  const saveSupportPreferences = async (next: Partial<SupportPreferences>) => {
    const scope = supportScope
    if (!supportScopeCurrent(scope) || !scope.userId || scope.phase !== 'ready' || !scope.confirmed) return
    const requested = { ...scope.confirmed, ...next }
    if (requested.mode === scope.confirmed.mode && requested.follow_up_enabled === scope.confirmed.follow_up_enabled && requested.memory_consent === scope.confirmed.memory_consent) return
    const request = ++scope.revision
    const current = () => supportScopeCurrent(scope) && request === scope.revision
    scope.phase = 'saving'
    scope.note = '正在保存，当前显示上次确认值…'
    redrawSupport()
    try {
      const result = await apiRequest<SupportPreferences>('/api/v1/support/preferences', 'POST', { user_id: scope.userId, ...requested }, { identityBoundUserId: scope.userId })
      if (!current()) return
      scope.confirmed = decodeSupportPreferences(result)
      scope.phase = 'ready'
      scope.note = '已保存服务端确认的陪伴偏好。'
      Taro.showToast({ title: '陪伴偏好已保存', icon: 'none' })
    } catch (error) {
      if (!current()) return
      console.error('[Mine] save support preferences failed', error)
      scope.uncertain = true
      scope.phase = 'retry'
      scope.note = '保存结果未确认，正在重新核对服务端偏好…'
      Taro.showToast({ title: '保存结果未确认，正在核对', icon: 'none' })
      // A lost receipt may hide a successful write, so read instead of resending.
      void loadSupportPreferences(scope)
    } finally { if (supportScopeCurrent(scope)) redrawSupport() }
  }

  const deleteMyAccount = async () => {
    const userId = await ensureMineUserId()
    if (!userId) return
    const confirmed = await Taro.showModal({
      title: '永久删除账号数据',
      content: '将删除云端会话、岗位、证据、练习、社区内容和服务记录，且无法恢复。确定继续吗？',
      confirmText: '永久删除',
      confirmColor: '#DC2626',
    })
    if (!confirmed.confirm) return
    try {
      await apiRequest('/api/v1/account', 'DELETE', {
        user_id: userId,
        confirmation: 'DELETE',
      })
      usePincoStore.getState().clearComposerDrafts()
      Taro.clearStorageSync()
      await Taro.showModal({ title: '数据已删除', content: '重新进入后会创建一个空白账号。', showCancel: false })
      Taro.reLaunch({ url: '/pages/conversation/index' })
    } catch (error) {
      console.error('[Mine] delete account failed', error)
      Taro.showToast({ title: '删除失败，数据仍保留', icon: 'none' })
    }
  }

  const submitTriage = () => {
    const tasks = generateTasksFromTriage(triageStage, triageRole, triageTime, triageMaterials, triageAnxiety)
    addTodayTasks(tasks)
    setShowTriage(false)
    Taro.showToast({ title: '已生成今日任务', icon: 'success' })
  }

  const openConversationTab = async (scenario: ConversationScenario = 'general', prompt?: string) => {
    openConversation(scenario)
    Taro.switchTab({ url: '/pages/conversation/index' })
    if (prompt) seedConversation(scenario, prompt)
  }

  const startTaskInterview = async (task: typeof todayTasks[0]) => {
    const boundJob = task.relatedJobId ? jobProgress.find((job) => job.id === task.relatedJobId) : null
    const promptPosition = task.prompt?.match(/围绕(.+?)开始一轮/)?.[1]?.trim()
    const position = boundJob?.position || promptPosition || '目标岗位'
    openConversation('interview')
    try {
      await Taro.switchTab({ url: '/pages/conversation/index' })
      await startInterview(position, 10, {
        anxietyFocus: task.desc,
        jobId: boundJob?.id || task.relatedJobId,
      })
    } catch (error) {
      console.error('[Mine] task interview failed', error)
      Taro.showToast({ title: '面试启动失败，请稍后重试', icon: 'none' })
    }
  }

  const handleTaskAction = (task: typeof todayTasks[0]) => {
    if (task.action === 'open_jd') {
      openConversationTab('jd')
    } else if (task.action === 'open_resume') {
      openConversationTab('resume')
    } else if (task.action === 'open_interview') {
      startTaskInterview(task)
    } else if (task.action === 'view_progress') {
      Taro.pageScrollTo({ selector: '.job-section', duration: 300 })
    } else if (task.action === 'send_chat' && task.prompt) {
      openConversationTab(task.scenario || 'general', task.prompt)
    }
  }

  const handleTaskCheck = async (task: typeof todayTasks[0]) => {
    const willComplete = !task.done
    toggleTodayTask(task.id)
    if (!willComplete) return
    const result = await Taro.showModal({
      title: '完成后要不要让学姐接一下？',
      content: 'Pinco 会基于这条任务做复盘，并判断是否需要顺手沉淀到求职进度或证据库。',
      confirmText: '让学姐接',
      cancelText: '先不用',
    })
    if (result.confirm) {
      openConversationTab(task.scenario || 'general', buildTaskCompletionPrompt(task))
    }
  }

  usePullDownRefresh(() => {
    Promise.all([refreshServiceHealth(), refreshBookings(), refreshCareerReminders(), loadContribution()]).finally(() => Taro.stopPullDownRefresh())
  })

  useDidShow(() => {
    if (userProfile?.user_id) {
      refreshBookings().catch((error) => console.warn('[Mine] refresh bookings failed', error))
      refreshCareerReminders().catch((error) => console.warn('[Mine] refresh career reminders failed', error))
      loadContribution()
    }
  })

  useShareAppMessage(() => ({
    title: 'Pinco AI职场学姐，正在微信内测中',
    path: '/pages/home/index'
  }))

  const doneCount = todayTasks.filter((t) => t.done).length

  return (
    <View className={styles.page}>
      <View className={styles.profileCard}>
        <View className={styles.avatar}>P</View>
        <View className={styles.profileMain}>
          <View className={styles.profileTop}>
            <Text className={styles.nickname}>{userProfile?.nickname || 'Pinco 新手'}</Text>
            <Text className={styles.planBadge}>1.0 免费公测</Text>
          </View>
          <Text className={styles.desc}>今天也不用一个人硬扛。Pinco 会帮你记录进度、拆 JD、改简历和复盘面试。</Text>
          <Text className={styles.quotaText}>1.0 免费公测，暂不开放商业化功能</Text>
        </View>
      </View>

      <View className={styles.section}>

        {/* 今日任务 */}
        <View className={styles.card}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>今日任务</Text>
              <Text className={styles.cardDesc}>根据你的阶段和焦虑点，生成今天能完成的动作。</Text>
            </View>
            <View className={styles.progressBadge} onClick={() => setShowTriage(true)}>
              <Text>生成任务</Text>
            </View>
          </View>
          {todayTasks.length > 0 && (
            <View className={styles.taskMeta}>
              <Text className={styles.taskCount}>{doneCount}/{todayTasks.length} 完成</Text>
              {doneCount > 0 && (
                <Text className={styles.taskClear} onClick={clearDoneTasks}>清已完成</Text>
              )}
            </View>
          )}
          {todayTasks.length === 0 ? (
            <View className={styles.emptyProgress} onClick={() => setShowTriage(true)}>
              <Text className={styles.emptyTitle}>还没有今日任务</Text>
              <Text className={styles.emptyDesc}>点「生成任务」，Pinco会根据你当前阶段、可用时间和焦虑点，给你排3个今天能完成的动作。</Text>
            </View>
          ) : (
            <View className={styles.taskList}>
              {todayTasks.map((task) => (
                <View key={task.id} className={styles.taskItem}>
                  <View
                    className={classnames(styles.taskCheck, task.done && styles.taskCheckDone)}
                    onClick={() => handleTaskCheck(task)}
                  >
                    <Text>{task.done ? '✓' : ''}</Text>
                  </View>
                  <View className={styles.taskBody} onClick={() => handleTaskAction(task)}>
                    <Text className={classnames(styles.taskTitle, task.done && styles.taskTitleDone)}>{task.title}</Text>
                    <Text className={styles.taskDesc}>{task.desc}</Text>
                    {task.action && !task.done && (
                      <Text className={styles.taskActionLabel}>
                        {task.action === 'open_jd' ? '去解读JD' :
                         task.action === 'open_resume' ? '去诊断简历' :
                         task.action === 'open_interview' ? '开始面试' :
                         task.action === 'view_progress' ? '看进度' : '找学姐做'} →
                      </Text>
                    )}
                    {task.done && (
                      <Text
                        className={styles.taskActionLabel}
                        onClick={(event) => {
                          event.stopPropagation()
                          openConversationTab(task.scenario || 'general', buildTaskCompletionPrompt(task))
                        }}
                      >
                        让学姐复盘下一步 →
                      </Text>
                    )}
                  </View>
                </View>
              ))}
            </View>
          )}
        </View>

        {/* 求职进度 */}
        <View className={styles.card} onClick={() => Taro.navigateTo({ url: '/pages/career/index' })}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>我的求职进展 · 求职证据库</Text>
              <Text className={styles.cardDesc}>管理职业档案、真实经历、收藏岗位、定制材料和面试复盘。</Text>
            </View>
            <View className={styles.progressBadge}><Text>去完善</Text></View>
          </View>
        </View>

        {/* 求职进度 */}
        <View className={styles.card}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>求职进度</Text>
              <Text className={styles.cardDesc}>从对话里自动提取，用户确认后沉淀到这里。不是再造Excel，是让AI顺手帮你记。</Text>
            </View>
            <View className={styles.progressBadge} onClick={() => openConversationTab('general', '帮我整理现在所有求职进度，并建议今天最该推进的三个动作。')}>
              <Text>AI建议</Text>
            </View>
          </View>
          <View className={styles.funnelRow}>
            <View className={styles.funnelItem}>
              <Text className={styles.funnelNum}>{jobProgress.length}</Text>
              <Text className={styles.funnelLabel}>全部</Text>
            </View>
            <View className={styles.funnelItem}>
              <Text className={styles.funnelNum}>{appliedJobs.length}</Text>
              <Text className={styles.funnelLabel}>等回复</Text>
            </View>
            <View className={styles.funnelItem}>
              <Text className={styles.funnelNum}>{interviewJobs.length}</Text>
              <Text className={styles.funnelLabel}>面试中</Text>
            </View>
            <View className={styles.funnelItem}>
              <Text className={styles.funnelNum}>{offerJobs.length}</Text>
              <Text className={styles.funnelLabel}>Offer</Text>
            </View>
          </View>
          {careerReminders.some((item) => item.status === 'pending') && (
            <View className={styles.jobList}>
              <Text className={styles.cardTitle}>求职跟进提醒</Text>
              <Text className={styles.cardDesc}>到时间后，重新打开小程序即可看到提醒；目前不支持微信后台推送。</Text>
              {careerReminders.filter((item) => item.status === 'pending').slice(0, 5).map((reminder) => {
                const due = Date.parse(reminder.due_at)
                const isDue = Number.isFinite(due) && due <= Date.now()
                return (
                  <View key={reminder.id} className={styles.bookingWrap}>
                    <Text className={styles.bookingExpert}>{reminder.company} · {reminder.title}</Text>
                    <Text className={styles.bookingDelivery}>{isDue ? '该跟进了' : '计划提醒'} · {reminder.due_at.replace('T', ' ').slice(0, 16)}</Text>
                    {!!reminder.note && <Text className={styles.bookingDelivery}>{reminder.note}</Text>}
                    <View className={styles.messageLinkButton} onClick={async () => {
                      try {
                        await updateCareerReminderStatus(reminder.id, 'completed')
                        openConversationTab('general', `提醒我跟进 ${reminder.company} 的 ${reminder.title}。请先回顾已记录的求职进度，再给我一个具体、可执行的下一步。`)
                      } catch (error) {
                        Taro.showToast({ title: '操作失败，请刷新后重试', icon: 'none' })
                      }
                    }}><Text>开始跟进 ›</Text></View>
                    <Text className={styles.messageLink} onClick={() => updateCareerReminderStatus(reminder.id, 'dismissed').catch(() => Taro.showToast({ title: '操作失败', icon: 'none' }))}>不再提醒</Text>
                  </View>
                )
              })}
            </View>
          )}
          {jobProgress.length ? (
            <View className={styles.jobList}>
              {jobProgress.slice(0, 5).map((job) => (
                <View key={job.id} className={styles.jobItem} onClick={() => openConversationTab('general', `基于我的求职记录：${job.company} ${job.position} 当前${job.statusLabel}，帮我判断下一步。`)}>
                  <View className={styles.jobMain}>
                    <Text className={styles.jobTitle}>{job.company} · {job.position}</Text>
                    <Text className={styles.jobDesc}>{job.nextAction}</Text>
                    <View className={styles.materialRow}>
                      <Text className={job.materials.resumeBound ? styles.materialOn : styles.materialOff}>简历</Text>
                      <Text className={job.materials.jdBound ? styles.materialOn : styles.materialOff}>JD</Text>
                      <Text className={job.materials.reviewBound ? styles.materialOn : styles.materialOff}>复盘</Text>
                    </View>
                  </View>
                  <View className={styles.jobSide}>
                    <Text className={styles.jobStatus}>{job.statusLabel}</Text>
                    <Text className={styles.jobDate}>{job.date}</Text>
                  </View>
                  <View className={styles.messageLinkButton} onClick={(event) => {
                    event.stopPropagation?.()
                    setReminderJobId((current) => current === job.id ? '' : job.id)
                  }}><Text>{reminderJobId === job.id ? '收起提醒设置' : '设置跟进提醒'}</Text></View>
                  {reminderJobId === job.id && (
                    <View className={styles.jobDesc}>
                      <Text>提醒时间（明确选择后才会提醒）</Text>
                      <View className={styles.materialRow}>
                        <Picker mode='date' value={reminderDate} start={localDateString(new Date())} end={localDateString(new Date(Date.now() + 365 * 86400000))} onChange={(event) => setReminderDate(event.detail.value)}>
                          <View className={styles.progressBadge}><Text>{reminderDate}</Text></View>
                        </Picker>
                        <Picker mode='time' value={reminderTime} onChange={(event) => setReminderTime(event.detail.value)}>
                          <View className={styles.progressBadge}><Text>{reminderTime}</Text></View>
                        </Picker>
                        <View className={styles.progressBadge} onClick={(event) => { event.stopPropagation?.(); void saveCareerReminder(job.id) }}><Text>保存</Text></View>
                      </View>
                    </View>
                  )}
                </View>
              ))}
            </View>
          ) : (
            <View className={styles.emptyProgress} onClick={() => openConversationTab('general', '我想开始记录求职进度，请问我公司、岗位和当前状态。')}>
              <Text className={styles.emptyTitle}>还没有进度记录</Text>
              <Text className={styles.emptyDesc}>完成简历、模拟面试、真实面试复盘或 Offer 决策时，Pinco 会结合上下文判断是否该询问你记录进度，不会在普通问答中反复弹出。</Text>
            </View>
          )}
        </View>

        {/* 我的预约 */}
        {notifications.length > 0 && (
          <View className={styles.card}>
            <Text className={styles.cardTitle}>站内通知</Text>
            <Text className={styles.cardDesc}>预约确认、改期和专家处理结果会在这里同步。</Text>
            {notifications.slice(0, 5).map((notification) => (
              <View
                key={notification.id}
                className={styles.bookingWrap}
                onClick={() => notification.booking_id && openBookingMessages(notification.booking_id)}
              >
                <Text className={styles.bookingExpert}>{notification.title}</Text>
                <Text className={styles.bookingDelivery}>{notification.content}</Text>
                {notification.booking_id && <Text className={styles.messageLink}>查看咨询消息 ›</Text>}
              </View>
            ))}
          </View>
        )}

        {/* 我的预约 */}
        <View className={styles.card}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>我的预约</Text>
              <Text className={styles.cardDesc}>查看已预约的专家咨询，提前准备问题。</Text>
            </View>
            <View className={styles.progressBadge} onClick={() => Taro.switchTab({ url: '/pages/experts/index' })}>
              <Text>去预约</Text>
            </View>
          </View>
          {bookings.length === 0 ? (
            <View className={styles.emptyProgress} onClick={() => Taro.switchTab({ url: '/pages/experts/index' })}>
              <Text className={styles.emptyTitle}>还没有预约</Text>
              <Text className={styles.emptyDesc}>选择适合你的专家，15分钟针对性辅导比自己想3天更有效。</Text>
            </View>
          ) : (
            <View className={styles.bookingList}>
              {bookings.map((booking) => (
                <View key={booking.id} className={styles.bookingWrap}>
                  <View className={styles.bookingItem}>
                    <View className={styles.bookingMain}>
                      <Text className={styles.bookingExpert}>{booking.expertName}</Text>
                      <Text className={styles.bookingTopic}>{booking.topic}</Text>
                      <Text className={styles.bookingSlot}>{booking.consultation_type === 'chat' ? '💬 图文咨询' : '☎️ 电话咨询'} · {booking.slot}</Text>
                      {booking.meeting_code && <Text className={styles.bookingDelivery}>腾讯会议号：{booking.meeting_code}</Text>}
                      {booking.meeting_url && <Text className={styles.bookingDelivery}>入会链接：{booking.meeting_url}</Text>}
                    </View>
                    <View className={styles.bookingStatus}>
                      <Text className={styles.bookingStatusText}>{booking.status}</Text>
                    </View>
                  </View>
                  {booking.consultation_type !== 'chat' && booking.status_code === 'confirmed' && booking.contact_setup_status !== 'shared' && (
                    <Text className={styles.bookingHint}>专家已接受，正在通过站内信发送电话或会议链接。</Text>
                  )}
                  <View className={styles.messageLinkButton} onClick={() => openBookingMessages(booking.id)}>
                    <Text>{getBookingMessageLabel(booking)}</Text>
                  </View>
                  {booking.delivery_summary && <Text className={styles.bookingDelivery}>交付摘要：{booking.delivery_summary}</Text>}
                  {(booking.next_actions || []).map((item, index) => <Text key={`next-${index}`} className={styles.bookingDelivery}>下一步 {index + 1}：{item}</Text>)}
                  {['intent_submitted', 'confirmed'].includes(booking.status_code || '') && booking.payment_status !== 'refund_processing' && (
                    <View className={styles.reviewTrigger} onClick={() => cancelBooking(booking)}><Text>取消预约意向</Text></View>
                  )}
                  {booking.status_code === 'completed' && !booking.review_id && reviewBookingId !== booking.id && (
                    <View className={styles.reviewTrigger} onClick={() => setReviewBookingId(booking.id)}><Text>评价这次真实服务</Text></View>
                  )}
                  {booking.status_code === 'completed' && !booking.review_id && reviewBookingId === booking.id && (
                    <View className={styles.reviewBox}>
                      <Text className={styles.reviewLabel}>真实评分</Text>
                      <View className={styles.scoreRow}>
                        {[1, 2, 3, 4, 5].map((score) => (
                          <Text key={score} className={reviewScore >= score ? styles.scoreActive : styles.scoreIdle} onClick={() => setReviewScore(score)}>★</Text>
                        ))}
                      </View>
                      <Textarea className={styles.reviewInput} value={reviewComment} onInput={(event) => setReviewComment(event.detail.value)} placeholder="说说哪些帮助有效、还有什么可以改进" maxlength={500} autoHeight />
                      <View className={styles.reviewSubmit} onClick={() => submitExpertReview(booking.id)}><Text>发布评价</Text></View>
                    </View>
                  )}
                </View>
              ))}
            </View>
          )}
        </View>

        <View className={styles.card}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>学社贡献</Text>
              <Text className={styles.cardDesc}>{contribution?.disclaimer || '只记录真实帮助，不承诺兑换权益。'}</Text>
            </View>
            <Text className={styles.pointsBadge}>{contribution ? `${contribution.balance} · ${contribution.level}` : '同步中'}</Text>
          </View>
          {(contribution?.rules || []).map((rule) => <Text key={rule} className={styles.cardDesc}>• {rule}</Text>)}
          {(contribution?.ledger || []).slice(0, 3).map((entry) => (
            <View key={entry.id} className={styles.rewardItem}>
              <Text className={styles.rewardTitle}>+{entry.points} · {entry.reason}</Text>
              <Text className={styles.rewardDesc}>{entry.created_at}</Text>
            </View>
          ))}
        </View>

        <View className={styles.card}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>公测用量</Text>
              <Text className={styles.cardDesc}>1.0 免费公测期间的功能使用记录，不提供付费升级</Text>
            </View>
          </View>
          <View className={styles.membershipGrid}>
            <View className={styles.membershipItem}>
              <Text className={styles.membershipIcon}>💬</Text>
              <Text className={styles.membershipTitle}>AI 对话</Text>
              <Text className={styles.membershipDesc}>{membership ? `${membership.ai_chat_used}/${membership.ai_chat_limit === -1 ? '∞' : membership.ai_chat_limit}` : '等待同步'}</Text>
            </View>
            <View className={styles.membershipItem}>
              <Text className={styles.membershipIcon}>📄</Text>
              <Text className={styles.membershipTitle}>简历诊断</Text>
              <Text className={styles.membershipDesc}>{membership ? `${membership.resume_used}/${membership.resume_limit === -1 ? '∞' : membership.resume_limit}` : '等待同步'}</Text>
            </View>
            <View className={styles.membershipItem}>
              <Text className={styles.membershipIcon}>🎤</Text>
              <Text className={styles.membershipTitle}>模拟面试</Text>
              <Text className={styles.membershipDesc}>{membership ? `${membership.interview_used}/${membership.interview_limit === -1 ? '∞' : membership.interview_limit}` : '等待同步'}</Text>
            </View>
          </View>
        </View>

        <View className={styles.card}>
          <Text className={styles.cardTitle}>学姐怎样陪你</Text>
          <Text className={styles.cardDesc}>同一句“我又挂了”，有人想先被听见，有人想马上复盘。你可以随时改变。</Text>
          <Text className={styles.cardDesc}>{supportScope.note || '陪伴偏好尚未同步，暂不可修改。'}</Text>
          {supportScope.phase === 'retry' && <View className={styles.optionChip} onClick={() => loadSupportPreferences()}><Text className={styles.optionChipText}>重新读取陪伴偏好</Text></View>}
          <View className={styles.optionRowWrap}>
            {[
              { id: 'listen', label: '先听我说' },
              { id: 'listen_then_action', label: '先接住，再行动' },
              { id: 'action', label: '直接给行动' },
              { id: 'direct', label: '坦率点醒我' },
            ].map((option) => (
              <View
                key={option.id}
                className={classnames(styles.optionChip, supportPreferences?.mode === option.id && styles.optionChipActive)}
                style={{ opacity: supportEditable ? 1 : 0.5 }}
                onClick={() => saveSupportPreferences({ mode: option.id as SupportMode })}
              >
                <Text className={styles.optionChipText}>{option.label}</Text>
              </View>
            ))}
          </View>
          <View className={styles.settingRow}>
            <View>
              <Text className={styles.settingLabel}>低落时隔天问候</Text>
              <Text className={styles.cardDesc}>状态打卡 ≤2 分时安排一次跟进</Text>
            </View>
            {supportPreferences && supportEditable ? <Switch checked={supportPreferences.follow_up_enabled} onChange={(event) => saveSupportPreferences({ follow_up_enabled: event.detail.value })} color="#EC4899" /> : <Text className={styles.cardDesc}>{supportPreferences ? `上次确认：${supportPreferences.follow_up_enabled ? '已开启' : '已关闭'}` : '未同步'}</Text>}
          </View>
          <View className={styles.settingRow}>
            <View>
              <Text className={styles.settingLabel}>允许记住倾诉正文</Text>
              <Text className={styles.cardDesc}>默认关闭；关闭时只存状态分数和事件类型</Text>
            </View>
            {supportPreferences && supportEditable ? <Switch checked={supportPreferences.memory_consent} onChange={(event) => saveSupportPreferences({ memory_consent: event.detail.value })} color="#EC4899" /> : <Text className={styles.cardDesc}>{supportPreferences ? `上次确认：${supportPreferences.memory_consent ? '已开启' : '已关闭'}` : '未同步'}</Text>}
          </View>
          <Text className={styles.cardDesc}>出现自伤风险时，Pinco 会优先提示联系可信任的人、12356 心理援助热线及紧急服务；Pinco 不替代医疗或危机干预。</Text>
        </View>

        <View className={classnames(styles.card, styles.pilotCard)}>
          <View className={styles.progressHeader}>
            <View>
              <Text className={styles.cardTitle}>首批用户共创</Text>
              <Text className={styles.cardDesc}>不是满意度作业。告诉我们 Pinco 是否真的推进了求职、有没有让你感到被理解。正文只用于产品迭代，不会公开。</Text>
            </View>
            {pilotFeedbackSaved && <Text className={styles.pilotSaved}>已提交</Text>}
          </View>

          <Text className={styles.pilotQuestion}>对求职推进有帮助</Text>
          <View className={styles.pilotScoreRow}>
            {PILOT_SCORE_OPTIONS.map((score) => (
              <View
                key={`professional-${score}`}
                className={classnames(styles.pilotScore, professionalValueScore === score && styles.pilotScoreActive)}
                onClick={() => { updatePilotDraft({ professionalValueScore: score }) }}
              >
                <Text>{score}</Text>
              </View>
            ))}
          </View>
          <View className={styles.pilotScale}><Text>几乎没有</Text><Text>非常有用</Text></View>

          <Text className={styles.pilotQuestion}>让我感到被理解和支持</Text>
          <View className={styles.pilotScoreRow}>
            {PILOT_SCORE_OPTIONS.map((score) => (
              <View
                key={`emotional-${score}`}
                className={classnames(styles.pilotScore, emotionalValueScore === score && styles.pilotScoreActive)}
                onClick={() => { updatePilotDraft({ emotionalValueScore: score }) }}
              >
                <Text>{score}</Text>
              </View>
            ))}
          </View>
          <View className={styles.pilotScale}><Text>几乎没有</Text><Text>非常明显</Text></View>

          <Text className={styles.pilotQuestion}>未来 7 天，你会继续使用 Pinco 吗？</Text>
          <View className={styles.optionRowWrap}>
            {[
              { id: 'yes', label: '会' },
              { id: 'unsure', label: '不确定' },
              { id: 'no', label: '不会' },
            ].map((option) => (
              <View
                key={option.id}
                className={classnames(styles.optionChip, pilotReturnIntent === option.id && styles.optionChipActive)}
                onClick={() => { updatePilotDraft({ pilotReturnIntent: option.id as 'yes' | 'unsure' | 'no' }) }}
              >
                <Text className={styles.optionChipText}>{option.label}</Text>
              </View>
            ))}
          </View>

          <Textarea
            className={styles.pilotInput}
            value={pilotMostHelpful}
            onInput={(event) => { updatePilotDraft({ pilotMostHelpful: event.detail.value }) }}
            placeholder="哪一步最有帮助？（选填）"
            maxlength={500}
          />
          <Textarea
            className={styles.pilotInput}
            value={pilotBiggestBlocker}
            onInput={(event) => { updatePilotDraft({ pilotBiggestBlocker: event.detail.value }) }}
            placeholder="你现在最大的卡点是什么？（选填）"
            maxlength={500}
          />
          <View className={classnames(styles.pilotSubmit, pilotFeedbackSaving && styles.pilotSubmitDisabled)} onClick={submitPilotFeedback}>
            <Text>{pilotFeedbackSaving ? '正在提交…' : pilotFeedbackSaved ? '更新我的反馈' : '提交共创反馈'}</Text>
          </View>
        </View>

        <View className={styles.card}>
          <Text className={styles.cardTitle}>设置</Text>
          <View className={styles.settingList}>
            <View className={styles.settingRow} onClick={() => openConversationTab('resume', '帮我查看最近的简历诊断历史，并总结下一步优化重点。')}>
              <Text className={styles.settingLabel}>诊断历史</Text>
              <Text className={styles.settingArrow}>›</Text>
            </View>
            <View className={styles.settingRow} onClick={() => {
              Taro.showModal({
                title: '清空对话',
                content: '确定要清空所有对话记录吗？此操作不可恢复。',
                success: async (res) => {
                  if (res.confirm) {
                    try {
                      await clearMessages()
                      Taro.showToast({ title: '云端对话已清空', icon: 'success' })
                    } catch (error) {
                      console.error('[Mine] clear cloud messages failed', error)
                      Taro.showToast({ title: '清空失败，记录仍保留', icon: 'none' })
                    }
                  }
                }
              })
            }}>
              <Text className={styles.settingLabel}>清空对话</Text>
              <Text className={styles.settingDanger}>清空</Text>
            </View>
            <View className={styles.settingRow} onClick={deleteMyAccount}>
              <Text className={styles.settingLabel}>删除账号与云端数据</Text>
              <Text className={styles.settingDanger}>删除</Text>
            </View>
          </View>
        </View>

      </View>

      {/* Triage Modal */}
      {showTriage && (
        <View className={styles.triageOverlay} onClick={() => setShowTriage(false)}>
          <View className={styles.triageModal} onClick={(e) => e.stopPropagation()}>
            <Text className={styles.triageTitle}>让学姐排优先级</Text>
            <Text className={styles.triageSubtitle}>30秒告诉我当前阶段，我直接给你生成今天的3个任务。</Text>

            <View className={styles.triageSection}>
              <Text className={styles.triageLabel}>你现在卡在哪一段？</Text>
              <View className={styles.stageGrid}>
                {STAGES.map((item) => (
                  <View
                    key={item.id}
                    className={classnames(styles.stageChip, triageStage === item.id && styles.stageChipActive)}
                    onClick={() => setTriageStage(item.id)}
                  >
                    <Text className={styles.stageChipText}>{item.label}</Text>
                  </View>
                ))}
              </View>
            </View>

            <View className={styles.triageSection}>
              <Text className={styles.triageLabel}>目标岗位</Text>
              <Textarea
                className={styles.triageInput}
                value={triageRole}
                onInput={(e) => setTriageRole(e.detail.value)}
                placeholder="例如：AI产品经理"
                maxlength={50}
                autoHeight
                showConfirmBar={false}
              />
            </View>

            <View className={styles.triageSection}>
              <Text className={styles.triageLabel}>今天可用时间</Text>
              <View className={styles.optionRow}>
                {TIME_OPTIONS.map((item) => (
                  <View
                    key={item}
                    className={classnames(styles.optionChip, triageTime === item && styles.optionChipActive)}
                    onClick={() => setTriageTime(item)}
                  >
                    <Text className={styles.optionChipText}>{item}</Text>
                  </View>
                ))}
              </View>
            </View>

            <View className={styles.triageSection}>
              <Text className={styles.triageLabel}>手上有什么材料？</Text>
              <View className={styles.optionRowWrap}>
                {MATERIAL_OPTIONS.map((material) => {
                  const active = triageMaterials.includes(material)
                  return (
                    <View
                      key={material}
                      className={classnames(styles.optionChip, active && styles.optionChipActive)}
                      onClick={() => {
                        if (material === '都没有') {
                          setTriageMaterials(['都没有'])
                        } else {
                          setTriageMaterials((prev) =>
                            active ? prev.filter((i) => i !== material) : [...prev.filter((i) => i !== '都没有'), material]
                          )
                        }
                      }}
                    >
                      <Text className={styles.optionChipText}>{material}</Text>
                    </View>
                  )
                })}
              </View>
            </View>

            <View className={styles.triageSection}>
              <Text className={styles.triageLabel}>现在最焦虑什么？</Text>
              <View className={styles.optionRowWrap}>
                {ANXIETY_OPTIONS.map((item) => (
                  <View
                    key={item}
                    className={classnames(styles.optionChip, triageAnxiety === item && styles.optionChipActive)}
                    onClick={() => setTriageAnxiety(item)}
                  >
                    <Text className={styles.optionChipText}>{item}</Text>
                  </View>
                ))}
              </View>
            </View>

            <View className={styles.triageSubmit} onClick={submitTriage}>
              <Text className={styles.triageSubmitText}>生成今天3个任务</Text>
            </View>
          </View>
        </View>
      )}
    </View>
  )
}

export default MinePage
