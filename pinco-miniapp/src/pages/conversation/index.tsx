import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Image, ScrollView, Text, Textarea, View } from '@tarojs/components'
import Taro, { useDidHide, useDidShow, useLoad, useShareAppMessage, useUnload } from '@tarojs/taro'
import classnames from 'classnames'
import styles from './index.module.scss'
import { replyLines, replyText } from '@/utils/chat-reply'
import { usePincoStore } from '@/store/usePincoStore'
import { ConversationScenario, JobProgressItem, JobSearchResult, MessageItem, MessageQuickAction } from '@/types/pinco'
import { apiRequest, apiUploadFile } from '@/services/api'
import { trackProductEvent } from '@/services/analytics'
import { usePageAnalytics } from '@/hooks/usePageAnalytics'
import { afterReply, entriesFor, type Entry } from '@/utils/career-entry'
import type { CareerNotice, MarketBriefing, WorkspaceJob } from '@/types/pinco'
import { savedCandidate, buildJobSearchPrompt } from '@/utils/job-search'

type ChatAction = { label: string; prompt?: string; kind?: 'prompt' | 'resume' | 'jd' | 'interview' | 'progress' | 'bind' | 'review' | 'search' | 'evidence_new' | 'evidence_direction' | 'target_job' }

type EditorRange = { start: number; end: number }
type EditorCommand = EditorRange & { id: number; value: string; focus: boolean }
type EditorEvent = { detail: { commandId: number; value?: string; cursor?: number; selectionStart?: number; selectionEnd?: number } }
type EditorProps = { id: string; command: EditorCommand; onDraftedit: (event: EditorEvent) => void; onDraftfinal: (event: EditorEvent) => void; onDraftconfirm: (event: EditorEvent) => void; onDraftselection: (event: EditorEvent) => void }
declare global {
  namespace JSX {
    interface IntrinsicElements {
      'pinco-chat-editor': EditorProps
    }
  }
}

const moreEntries: Array<Entry & {desc: string}> = [
  { title: '先做职业规划', desc: '从现在的处境，梳理方向和下一步', scenario: 'general', prompt: '我想和你一起做职业规划。请先结合你记得的职业背景给我一个初步判断；如果缺关键信息，一次只问我一个问题。我们可以一起梳理长期方向和接下来最现实的一步。' },
  { title: '我还没有简历', desc: '口述一段经历，先生成可信证据', scenario: 'resume', kind: 'evidence_new', prompt: '' },
  { title: '我有一份旧简历', desc: '上传 PDF / DOCX，再提炼真实证据', scenario: 'resume', kind: 'resume', prompt: '' },
  { title: '我不知道投什么', desc: '从经历判断方向，再搜索真实岗位', scenario: 'general', kind: 'evidence_direction', prompt: '' },
  { title: '我已有目标岗位', desc: '粘贴 JD，或先搜索岗位', scenario: 'jd', kind: 'target_job', prompt: '' },
  { title: '我在求职或工作中卡住了', desc: '受挫、迷茫、被裁或入职适应，都可以先说', scenario: 'emotion', prompt: '我在求职或工作中遇到了一件让我难受/卡住的事。请先听我说并理解我的感受，不要马上给一堆建议，也不要默认我现在想行动。你可以先问我更希望你听我说、一起梳理，还是帮我想一个小小的下一步；等我愿意时，再把情绪支持和职业问题接起来。' },
]

type EvidenceDraft = {
  title: string
  situation: string
  action: string
  result: string
  metrics: string
  skills: string[]
  confidence_questions: string[]
}

type RoleDirection = {
  role: string
  fit: 'high' | 'medium' | 'explore'
  reason: string
  existing_evidence: string
  largest_gap: string
  search_query: string
}

type EvidenceDraftResponse = {
  draft: EvidenceDraft
  resume_bullet: string
  role_directions: RoleDirection[]
  source_boundary: string
  expert_knowledge?: { version?: string; cards_used?: string[] }
}

const pickPriorityJob = (jobs: JobProgressItem[]) => jobs.find((job) => ['interview2', 'interview1', 'hr'].includes(job.status)) || jobs[0]

type PrivacyResolve = (option: {
  event: 'exposureAuthorization' | 'agree' | 'disagree'
  buttonId?: string
}) => void

const PRIVACY_AGREE_BUTTON_ID = 'pinco-privacy-agree'
let privacyListenerBound = false
let pendingPrivacyResolve: PrivacyResolve | null = null
let showPrivacyPrompt: ((referrer: string) => void) | null = null

const THINKING_STATUS = [
  '正在读你的问题…',
  '正在结合已知背景…',
  '正在思考规划中…',
]

const SEARCH_THINKING_STATUS = [
  '正在梳理岗位搜索条件…',
  '正在搜索匹配岗位…',
  '正在核对岗位来源…',
]

const ThinkingIndicator: React.FC<{ searching?: boolean }> = ({ searching = false }) => {
  const [statusIndex, setStatusIndex] = useState(0)
  const statuses = searching ? SEARCH_THINKING_STATUS : THINKING_STATUS

  useEffect(() => {
    const timer = setInterval(() => {
      setStatusIndex((index) => (index + 1) % statuses.length)
    }, 1800)
    return () => clearInterval(timer)
  }, [searching, statuses.length])

  return (
    <View className={styles.thinkingStatusLine}>
      <Text key={`${searching}-${statusIndex}`} className={styles.thinkingText}>{statuses[statusIndex]}</Text>
      <View className={classnames(styles.typingIndicator, styles.thinkingTypingIndicator)}>
        <View className={styles.typingDot} />
        <View className={styles.typingDot} />
        <View className={styles.typingDot} />
      </View>
    </View>
  )
}

function ensurePrivacyListener() {
  if (privacyListenerBound || !Taro.onNeedPrivacyAuthorization) return
  privacyListenerBound = true
  Taro.onNeedPrivacyAuthorization((resolve, eventInfo) => {
    console.info('[Privacy] authorization requested', eventInfo)
    pendingPrivacyResolve = resolve
    resolve({ event: 'exposureAuthorization' })
    showPrivacyPrompt?.(eventInfo?.referrer || '')
  })
}

function formatTime(ts: number) {
  const diff = Date.now() - ts
  const minutes = Math.floor(diff / 60000)
  const hours = Math.floor(diff / 3600000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分钟前`
  if (hours < 24) return `${hours}小时前`
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

const ConversationPage: React.FC = () => {
  usePageAnalytics('conversation')
  const conversationId = usePincoStore((state) => state.conversationId)
  const composerDrafts = usePincoStore((state) => state.composerDrafts)
  const initialDraft = composerDrafts[conversationId]
  const editorConversationId = useRef(conversationId)
  const [draft, setDraft] = useState(initialDraft?.value || '')
  const draftRef = useRef(draft)
  const draftRevisionRef = useRef(0)
  const draftCaretRef = useRef({ start: draft.length, end: draft.length })
  const [editingMessageId, setEditingMessageId] = useState(initialDraft?.editingMessageId || null)
  const editingMessageIdRef = useRef(editingMessageId)
  const editorCommandId = useRef(1)
  const [editorCommand, setEditorCommand] = useState<EditorCommand>(() => ({ id: 1, value: draft, focus: false, start: -1, end: -1 }))
  const mirrorDraft = (value: string) => {
    if (value === draftRef.current) return value
    draftRevisionRef.current += 1
    draftRef.current = value
    setDraft(value)
    usePincoStore.getState().setComposerDraft(editorConversationId.current, value, editingMessageIdRef.current)
    return value
  }
  const updateDraft = (next: string, focus = false, range?: EditorRange) => {
    const value = next.slice(0, 6000)
    const caret = range || { start: value.length, end: value.length }
    mirrorDraft(value)
    draftCaretRef.current = caret
    setEditorCommand({ id: ++editorCommandId.current, value, focus, ...caret })
    return value
  }
  const [shareLinkBusy, setShareLinkBusy] = useState(false)
  const [isRecording, setIsRecording] = useState(false)
  const [recordHint, setRecordHint] = useState('')
  const [showInterviewInput, setShowInterviewInput] = useState(false)
  const [interviewInput, setInterviewInput] = useState('')
  const [interviewDuration, setInterviewDuration] = useState<5 | 10 | 20 | 30>(10)
  const [interviewCompany, setInterviewCompany] = useState('')
  const [interviewRound, setInterviewRound] = useState('')
  const [interviewDate, setInterviewDate] = useState('')
  const [interviewAnxiety, setInterviewAnxiety] = useState('')
  const [interviewPracticeStyle, setInterviewPracticeStyle] = useState<'warmup' | 'real' | 'pressure'>('real')
  const [interviewJobId, setInterviewJobId] = useState('')
  const [interviewSourcePostId, setInterviewSourcePostId] = useState('')
  const [interviewJdText, setInterviewJdText] = useState('')
  const messages = usePincoStore((state) => state.messages)
  const userProfile = usePincoStore((state) => state.userProfile)
  const miniappReadiness = usePincoStore((state) => state.miniappReadiness)
  const voiceAsrReady = Boolean(miniappReadiness?.items?.some((item) => item.key === 'voice_asr' && item.ready))
  const conversationMeta = usePincoStore((state) => state.conversationMeta)
  const pendingReplyHere = usePincoStore((state) => !state.chatConversationId || state.chatConversationId === state.conversationId)
  const chatPhase = usePincoStore((state) => state.chatPhase)
  const isSending = usePincoStore((state) => state.isSending)
  const isStreaming = usePincoStore((state) => state.isStreaming) && pendingReplyHere
  const streamingContent = usePincoStore((state) => state.chatConversationId && state.chatConversationId !== state.conversationId ? '' : state.streamingContent)
  const interviewState = usePincoStore((state) => state.interviewState)
  const jobProgress = usePincoStore((state) => state.jobProgress)
  const pendingJobEvent = usePincoStore((state) => state.pendingJobEvent)
  const confirmPendingJobEvent = usePincoStore((state) => state.confirmPendingJobEvent)
  const dismissPendingJobEvent = usePincoStore((state) => state.dismissPendingJobEvent)
  const bindLatestMaterialToJob = usePincoStore((state) => state.bindLatestMaterialToJob)
  const openConversation = usePincoStore((state) => state.openConversation)
  const sendMessage = usePincoStore((state) => state.sendMessage)
  const editAndResendMessage = usePincoStore((state) => state.editAndResendMessage)
  const seedConversation = usePincoStore((state) => state.seedConversation)
  const regenerateMessage = usePincoStore((state) => state.regenerateMessage)
  const startInterview = usePincoStore((state) => state.startInterview)
  const requestInterviewRescue = usePincoStore((state) => state.requestInterviewRescue)
  const endInterview = usePincoStore((state) => state.endInterview)
  const jobSearchResults = usePincoStore((state) => state.jobSearchResults)
  const conversationHistory = usePincoStore((state) => state.conversationHistory)
  const createNewConversation = usePincoStore((state) => state.createNewConversation)
  const switchToConversation = usePincoStore((state) => state.switchToConversation)
  const deleteConversation = usePincoStore((state) => state.deleteConversation)
  const loadConversationHistory = usePincoStore((state) => state.loadConversationHistory)
  const historyRows = useMemo(() => {
    const knownSessions = new Set(conversationHistory.map((session) => session.id))
    return [
      ...conversationHistory.map((session) => ({ id: session.id, session, draft: composerDrafts[session.id] })),
      ...Object.entries(composerDrafts)
        .filter(([id]) => !knownSessions.has(id))
        .map(([id, localDraft]) => ({ id, session: null, draft: localDraft })),
    ].filter((row) => row.id !== conversationId)
      .sort((a, b) => Math.max(b.session?.updatedAt || 0, b.draft?.updatedAt || 0)
        - Math.max(a.session?.updatedAt || 0, a.draft?.updatedAt || 0))
  }, [composerDrafts, conversationHistory, conversationId])
  const supportFeedbackCheckInId = usePincoStore((state) => state.supportFeedbackCheckInId)
  const submitSupportFeedback = usePincoStore((state) => state.submitSupportFeedback)
  const scrollRef = useRef<any>(null)
  const [conversationScrollKey, setConversationScrollKey] = useState(0)
  const [messageScrollTop, setMessageScrollTop] = useState(0)

  // 让右上角菜单启用“转发给朋友/复制链接”。不要把当前会话内容或用户资料
  // 拼进分享卡片；被分享者进入的是 Pinco 会话首页。
  useShareAppMessage(() => ({
    title: 'Pinco 全周期职业伙伴，陪你一起走过求职与职场',
    path: '/pages/conversation/index',
  }))

  useDidShow(() => {
    // 部分基础库/旧版本不会自动展示转发入口，页面显示时显式启用好友转发。
    Taro.showShareMenu({ withShareTicket: true, showShareItems: ['shareAppMessage'] }).catch((error) => {
      console.warn('[Share] unable to show native share menu', error)
    })
  })

  const switchComposerDraft = () => {
    const state = usePincoStore.getState()
    if (editorConversationId.current === state.conversationId) return
    const restored = state.composerDrafts[state.conversationId]
    const restoredEditId = restored?.editingMessageId && state.messages.some((item) =>
      item.role === 'user' && item.id === restored.editingMessageId) ? restored.editingMessageId : null
    editorConversationId.current = state.conversationId
    editingMessageIdRef.current = restoredEditId
    setEditingMessageId(restoredEditId)
    updateDraft(restored?.value || '')
    draftRevisionRef.current += 1 // Invalidate any acknowledgement for the previous input field.
  }

  useEffect(() => { switchComposerDraft() }, [conversationId])
  useUnload(() => { usePincoStore.getState().flushComposerDrafts() })

  const syncDraftEditMode = (messageId: string | null) => {
    editingMessageIdRef.current = messageId
    setEditingMessageId(messageId)
    usePincoStore.getState().setComposerDraft(editorConversationId.current, draftRef.current, messageId)
  }

  const flushDraftBeforeNavigation = () => {
    if (usePincoStore.getState().flushComposerDrafts()) return true
    Taro.showToast({ title: '本机草稿保存失败，请复制内容后重试', icon: 'none' })
    return false
  }

  const handleCreateNewConversation = () => {
    if (!flushDraftBeforeNavigation()) return
    setConversationScrollKey((current) => current + 1)
    setShowEvidenceBuilder(false)
    createNewConversation()
    switchComposerDraft()
  }

  const handleSwitchConversation = (sessionId: string) => {
    if (!flushDraftBeforeNavigation()) return
    setConversationScrollKey((current) => current + 1)
    switchToConversation(sessionId)
    switchComposerDraft()
    setShowHistory(false)
  }

  const handleDeleteConversation = async (sessionId: string) => {
    if (usePincoStore.getState().composerDrafts[sessionId]) {
      const answer = await Taro.showModal({
        title: '删除对话和草稿？', content: '这条会话里的未发送草稿也会被删除。', confirmText: '删除',
      })
      if (!answer.confirm) return
    }
    deleteConversation(sessionId)
  }

  const appendToArchivedDraft = (sessionId: string, text: string, separator: string) => {
    const state = usePincoStore.getState()
    const original = state.composerDrafts[sessionId]
    if (!original && !state.conversationHistory.some((session) => session.id === sessionId)) return false
    state.setComposerDraft(sessionId, [original?.value, text].filter(Boolean).join(separator), original?.editingMessageId || null)
    return state.flushComposerDrafts()
  }

  const startConversationalJobSearch = (query = '') => {
    const prompt = buildJobSearchPrompt(query)
    openConversation('general', '先对齐目标，再实时找带来源的岗位')
    void seedConversation('general', prompt, '先对齐目标，再实时找带来源的岗位')
  }

  const [showAllDirections, setShowAllDirections] = useState(false)
  useEffect(() => { setShowAllDirections(false) }, [conversationId, messages.length])
  const [expandedJobs, setExpandedJobs] = useState(false)
  useEffect(() => { setExpandedJobs(false) }, [jobSearchResults])
  const [toolsOpen, setToolsOpen] = useState(false)
  const [noticesOpen, setNoticesOpen] = useState(false)
  const [brief, setBrief] = useState<MarketBriefing | null>(null)
  const briefNo = useRef(0)
  const loadBrief = async () => {
    const owner = userProfile?.user_id
    const seq = ++briefNo.current
    if (!owner) return
    try {
      const next = await apiRequest<MarketBriefing>('/api/v1/workspace/briefing?user_id=' + encodeURIComponent(owner))
      if (seq === briefNo.current && owner === usePincoStore.getState().userProfile?.user_id) setBrief(next)
    } catch {
      if (seq === briefNo.current) setBrief(null)
    }
  }
  useEffect(() => {
    setBrief(null)
    void loadBrief()
    return () => { briefNo.current++ }
  }, [userProfile?.user_id])
  const progressOpening = useRef(false)
  useDidShow(() => {
    // Keep the tapped node mounted until WeChat finishes inspecting the outgoing page.
    if (progressOpening.current) {
      setToolsOpen(false)
      setNoticesOpen(false)
    }
    progressOpening.current = false
    void loadBrief()
  })
  useEffect(() => { setToolsOpen(false); setNoticesOpen(false) }, [conversationId])
  const showProgress = async (id?: string) => {
    if (progressOpening.current) return
    progressOpening.current = true
    try {
      await Taro.navigateTo({ url: '/pages/career/index' + (id ? '?job=' + encodeURIComponent(id) : '') })
      // The conversation tab closes its panels on return.
    } catch {
      progressOpening.current = false
      Taro.showToast({ title: '没能打开求职进展，请重试', icon: 'none' })
    }
  }
  const saveSearchedJob = async (job: JobSearchResult, coach = false) => {
    const userId = userProfile?.user_id
    if (!userId || !job.url) {
      Taro.showToast({ title: '岗位来源暂不可保存，请稍后重试', icon: 'none' })
      return
    }
    try {
      const result = await apiRequest<{ created?: boolean; job: WorkspaceJob }>('/api/v1/workspace/jobs', 'POST', {
        user_id: userId, ...savedCandidate(job),
      })
      if (userId !== usePincoStore.getState().userProfile?.user_id) return
      void loadBrief()
      if (coach) showProgress(result.job.id)
      else Taro.showToast({ title: result.created ? '已收藏到求职进度' : '这个岗位已收藏', icon: 'none' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存失败，请重试', icon: 'none' })
    }
  }

  const openNotice = async (notice: CareerNotice) => {
    const job = notice.job
    if (!job) return showProgress(notice.job_id)
    const owner = userProfile?.user_id
    const result = await Taro.showModal({
      title: job.title.slice(0, 28),
      content: [job.company, job.location, job.summary, '来源：' + job.source + '，在招状态需核实'].filter(Boolean).join('\n'),
      confirmText: '收藏辅导', cancelText: '返回',
    })
    if (result.confirm && owner === usePincoStore.getState().userProfile?.user_id) await saveSearchedJob(job, true)
  }
  const dismissNotice = async (notice: CareerNotice) => {
    const userId = userProfile?.user_id
    if (!userId) return
    try {
      if (notice.reminder_id) await usePincoStore.getState().updateCareerReminderStatus(notice.reminder_id, 'completed')
      else await apiRequest('/api/v1/workspace/briefing', 'POST', {user_id: userId, seen: notice.id})
      await loadBrief()
    } catch { Taro.showToast({ title: '更新失败，请重试', icon: 'none' }) }
  }
  const [showHistory, setShowHistory] = useState(false)
  const [privacyPromptVisible, setPrivacyPromptVisible] = useState(false)
  const [privacyReferrer, setPrivacyReferrer] = useState('')
  const [voiceMessageMode, setVoiceMessageMode] = useState(false)
  const [messageFeedbacks, setMessageFeedbacks] = useState<Record<string, 'like' | 'dislike'>>({})
  const [showShareMenu, setShowShareMenu] = useState(false)
  const [shareTargetMessage, setShareTargetMessage] = useState<MessageItem | null>(null)
  const [messageActionTarget, setMessageActionTarget] = useState<MessageItem | null>(null)
  const [selectionMessage, setSelectionMessage] = useState<MessageItem | null>(null)
  const [selectionRange, setSelectionRange] = useState({ start: 0, end: 0 })
  const [showEvidenceBuilder, setShowEvidenceBuilder] = useState(false)
  const [evidenceNarrative, setEvidenceNarrative] = useState('')
  const [evidenceDraft, setEvidenceDraft] = useState<EvidenceDraft | null>(null)
  const [evidenceResumeBullet, setEvidenceResumeBullet] = useState('')
  const [roleDirections, setRoleDirections] = useState<RoleDirection[]>([])
  const [evidenceBoundary, setEvidenceBoundary] = useState('')
  const [evidenceKnowledgeVersion, setEvidenceKnowledgeVersion] = useState('')
  const [evidenceIncludeResume, setEvidenceIncludeResume] = useState(false)
  const [evidenceBusy, setEvidenceBusy] = useState(false)
  const [evidenceSaved, setEvidenceSaved] = useState(false)

  const openEvidenceBuilder = (includeResumeMemory: boolean, source: string) => {
    setShowEvidenceBuilder(true)
    setEvidenceNarrative('')
    setEvidenceIncludeResume(includeResumeMemory)
    setEvidenceDraft(null)
    setEvidenceResumeBullet('')
    setRoleDirections([])
    setEvidenceBoundary('')
    setEvidenceKnowledgeVersion('')
    setEvidenceSaved(false)
    trackProductEvent('activation.entry.selected', userProfile?.user_id, { source })
  }

  useEffect(() => {
    void loadConversationHistory()
  }, [userProfile?.user_id])

  useEffect(() => {
    showPrivacyPrompt = (referrer) => {
      setPrivacyReferrer(referrer)
      setPrivacyPromptVisible(true)
    }
    ensurePrivacyListener()
    return () => {
      showPrivacyPrompt = null
    }
  }, [])

  const declinePrivacyAuthorization = () => {
    console.info('[Privacy] user declined')
    pendingPrivacyResolve?.({ event: 'disagree' })
    pendingPrivacyResolve = null
    setPrivacyPromptVisible(false)
  }

  const agreePrivacyAuthorization = () => {
    if (!pendingPrivacyResolve) {
      setPrivacyPromptVisible(false)
      return
    }
    console.info('[Privacy] user agreed with verified button')
    pendingPrivacyResolve({ event: 'agree', buttonId: PRIVACY_AGREE_BUTTON_ID })
    pendingPrivacyResolve = null
    setPrivacyPromptVisible(false)
  }

  const recorderManager = useMemo(() => {
    if (process.env.TARO_ENV === 'weapp') {
      return Taro.getRecorderManager()
    }
    return null
  }, [])

  useLoad((options) => {
    const scenario = ((options?.scenario as ConversationScenario) || 'general')
    const prompt = typeof options?.prompt === 'string' ? decodeURIComponent(options.prompt) : ''
    const jdText = typeof options?.jd_text === 'string' ? decodeURIComponent(options.jd_text) : ''
    const position = typeof options?.position === 'string' ? decodeURIComponent(options.position) : ''
    const company = typeof options?.company === 'string' ? decodeURIComponent(options.company) : ''
    const jobId = typeof options?.job_id === 'string' ? decodeURIComponent(options.job_id) : ''
    const sourcePostId = typeof options?.source_post_id === 'string' ? decodeURIComponent(options.source_post_id) : ''
    const duration = Number(options?.duration)
    openConversation(scenario, '把问题交给学姐一起拆')
    Taro.setNavigationBarTitle({ title: 'Pinco-Career Agent' })
    if (scenario === 'interview' && (position || jobId || sourcePostId)) {
      setInterviewInput(position || 'AI 求职面试')
      setInterviewCompany(company)
      setInterviewJobId(jobId)
      setInterviewSourcePostId(sourcePostId)
      setInterviewJdText(jdText)
      if ([5, 10, 20, 30].includes(duration)) setInterviewDuration(duration as 5 | 10 | 20 | 30)
      setShowInterviewInput(true)
    } else if (jdText) {
      jdAnalyze(jdText)
    } else if (prompt) {
      seedConversation(scenario, prompt, '把问题交给学姐一起拆')
    }
  })

  useEffect(() => {
    if (messages.length <= 1 && !streamingContent && !showEvidenceBuilder && !(isSending && pendingReplyHere)) {
      setMessageScrollTop(0)
      return
    }
    // WeChat's scroll-into-view can be ignored when a long list keeps the same
    // sentinel mounted. Set a fresh, deliberately-large scrollTop after render
    // and native layout; the native ScrollView clamps it to the latest message.
    const scrollAfterCommit = setTimeout(() => setMessageScrollTop(Date.now()), 0)
    const scrollAfterLayout = setTimeout(() => setMessageScrollTop(Date.now() + 1), 90)
    return () => {
      clearTimeout(scrollAfterCommit)
      clearTimeout(scrollAfterLayout)
    }
  }, [messages.length, streamingContent, showEvidenceBuilder, conversationScrollKey, isSending, pendingReplyHere, chatPhase])

  const hasMessages = messages.some(m => m.id !== 'welcome')
  const shortcuts = entriesFor(brief?.stage)
  const notices = brief?.notices || []
  const latestUserText = [...messages].reverse().find((message) => message.role === 'user')?.content || ''
  const isSearchingJobs = /(?:搜索|搜|找|推荐).{0,24}(?:岗位|职位|招聘|在招)|(?:岗位|职位).{0,16}(?:有哪些|有没有|在招|招聘)/.test(latestUserText)
  const latestMessage = [...messages].reverse().find((item) => item.id !== 'welcome')
  const showJobResults = conversationMeta.scenario !== 'emotion' && !interviewState?.active && !isSending && !isStreaming
    && latestMessage?.role === 'assistant' && latestMessage.type !== 'interview' && latestMessage.type !== 'jd'
    && jobSearchResults.length > 0
  const priorityJob = pickPriorityJob(jobProgress)

  const handleCopyMessage = (content: string) => {
    const text = String(content || '').trim()
    if (!text) {
      Taro.showToast({ title: '内容为空，无法复制', icon: 'none' })
      return
    }
    trackProductEvent('chat.message.copied', userProfile?.user_id, { characters: text.length })

    // 以系统剪贴板 API 的 success/fail 回调为准；紧接着 getClipboardData
    // 会与原生剪贴板写入竞争，在部分微信端读到旧值并误报复制失败。
    Taro.setClipboardData({
      data: text,
      success: () => Taro.showToast({ title: '已复制', icon: 'success' }),
      fail: (err) => {
        console.error('[Copy] failed', err)
        Taro.showToast({ title: '复制失败，可长按正文复制', icon: 'none', duration: 2500 })
      }
    })
  }

  const handleEditUserMessage = async (message: MessageItem) => {
    if (draftRef.current.trim() && editingMessageIdRef.current !== message.id) {
      const origin = editorConversationId.current
      const revision = draftRevisionRef.current
      const answer = await Taro.showModal({
        title: '替换当前草稿？', content: '编辑旧消息会替换输入框里尚未发送的文字。', confirmText: '替换草稿',
      })
      if (!answer.confirm || origin !== editorConversationId.current || revision !== draftRevisionRef.current) return
    }
    trackProductEvent('chat.message.edit_started', userProfile?.user_id)
    editingMessageIdRef.current = message.id
    updateDraft(message.content, true)
    syncDraftEditMode(message.id)
    setMessageActionTarget(null)
  }

  const handleRetryUserMessage = async (message: MessageItem) => {
    if (isSending || isStreaming) return
    trackProductEvent('chat.message.retry_started', userProfile?.user_id)
    setMessageActionTarget(null)
    try {
      await editAndResendMessage(message.id, message.content)
    } catch (error) {
      console.error('[Chat] retry failed', error)
      Taro.showToast({ title: '重试失败，请稍后再试', icon: 'none' })
    }
  }

  const handleFeedback = (messageId: string, type: 'like' | 'dislike') => {
    setMessageFeedbacks((prev) => ({ ...prev, [messageId]: type }))
    Taro.showToast({ title: type === 'like' ? '感谢点赞' : '已收到反馈', icon: 'none' })
  }

  const handleShare = (message: MessageItem) => {
    setShareTargetMessage(message.role === 'assistant' ? {...message, content: replyText(message.content)} : message)
    setShowShareMenu(true)
  }

  const handleCopyMiniappShareLink = async () => {
    if (shareLinkBusy) return
    setShareLinkBusy(true)
    trackProductEvent('miniapp.share_link.requested', userProfile?.user_id)
    try {
      const result = await apiRequest<{ url_link?: string }>('/api/v1/miniapp/share-link')
      const link = String(result?.url_link || '').trim()
      if (!link.startsWith('https://')) throw new Error('分享链接格式无效')
      await Taro.setClipboardData({ data: link })
      trackProductEvent('miniapp.share_link.copied', userProfile?.user_id)
      Taro.showToast({ title: '体验链接已复制', icon: 'success' })
    } catch (error) {
      console.error('[Share] copy mini-program link failed', error)
      Taro.showToast({ title: error instanceof Error ? error.message : '链接暂不可用，请稍后重试', icon: 'none', duration: 2500 })
    } finally {
      setShareLinkBusy(false)
    }
  }

  const handleCopySharedMessage = () => {
    if (!shareTargetMessage) return
    Taro.setClipboardData({
      data: shareTargetMessage.content,
      success: () => Taro.showToast({ title: '内容已复制', icon: 'success' })
    })
    setShowShareMenu(false)
  }

  const handleOpenTextSelection = (message: MessageItem) => {
    setMessageActionTarget(null)
    setSelectionRange({ start: 0, end: 0 })
    setSelectionMessage(message.role === 'assistant' ? {...message, content: replyText(message.content)} : message)
  }

  const handleCopySelection = () => {
    if (!selectionMessage) return
    const start = Math.min(selectionRange.start, selectionRange.end)
    const end = Math.max(selectionRange.start, selectionRange.end)
    if (start === end) {
      Taro.showToast({ title: '请先选择要复制的文字', icon: 'none' })
      return
    }
    const selected = selectionMessage.content.slice(start, end)
    handleCopyMessage(selected)
  }

  const handleRegenerate = async (message: MessageItem) => {
    setMessageActionTarget(null)
    try {
      await regenerateMessage(message.id)
      Taro.showToast({ title: '已重新生成', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '重新生成失败，请重试', icon: 'none', duration: 2500 })
    }
  }

  const handleMessageQuickAction = async (action: MessageQuickAction) => {
    if (isSending) return
    if (action.kind === 'retry_chat' && action.prompt) {
      await sendMessage(action.prompt, 'text', undefined, {
        replaceFromMessageId: action.replaceFromMessageId,
        requestId: action.requestId,
        retryUserMessageId: action.retryUserMessageId,
      })
      return
    }
    if (action.kind === 'retry_jd' && action.jdText) {
      await jdAnalyze(action.jdText)
      return
    }
    if (action.kind === 'retry_interview' && action.position) {
      await startInterview(action.position, action.durationMinutes || 10, action.setup || {})
      return
    }
    if (action.kind === 'paste_resume') {
      const prompt = action.prompt || ''
      updateDraft(prompt, true)
      return
    }
    if (action.kind === 'build_evidence') {
      openEvidenceBuilder(true, 'resume_upload_success')
    }
  }

  const syncComposerFinalValue = ({ detail }: EditorEvent, editing = false) => {
    if (detail.commandId !== editorCommandId.current || editorConversationId.current !== usePincoStore.getState().conversationId) return
    if (typeof detail.value === 'string') mirrorDraft(detail.value)
    const { cursor, selectionStart, selectionEnd } = detail
    if (typeof selectionStart === 'number' && selectionStart >= 0 && typeof selectionEnd === 'number' && selectionEnd >= selectionStart) {
      draftCaretRef.current = { start: selectionStart, end: selectionEnd }
    } else if (typeof cursor === 'number' && cursor >= 0) {
      // Some clients report blur.cursor=-1. Leave the last valid selection alone.
      if (editing || draftCaretRef.current.start === draftCaretRef.current.end) {
        draftCaretRef.current = { start: cursor, end: cursor }
      }
    }
  }

  const handleSend = async (event?: EditorEvent) => {
    if (event) {
      if (event.detail.commandId !== editorCommandId.current) return
      syncComposerFinalValue(event)
    }
    const { isSending: busy, conversationId } = usePincoStore.getState()
    const value = draftRef.current
    if (busy || !value.trim() || conversationId !== editorConversationId.current) return
    const revision = draftRevisionRef.current
    const target = editingMessageIdRef.current
    const onAccepted = () => {
      if (usePincoStore.getState().conversationId !== conversationId || editingMessageIdRef.current !== target) return
      if (target) syncDraftEditMode(null)
      // A delayed bootstrap must not clear new typing or an IME commit.
      if (draftRevisionRef.current !== revision) return
      updateDraft('')
      usePincoStore.getState().flushComposerDrafts()
    }
    if (target) await editAndResendMessage(target, value, onAccepted)
    else await sendMessage(value, 'text', undefined, { onAccepted })
  }

  const resumeUpload = usePincoStore((state) => state.resumeUpload)
  const jdAnalyze = usePincoStore((state) => state.jdAnalyze)
  const [showActionMenu, setShowActionMenu] = useState(false)
  const [showJDInput, setShowJDInput] = useState(false)
  const [jdInputText, setJdInputText] = useState('')

  const generateEvidenceDraft = async () => {
    if (evidenceBusy) return
    const narrative = evidenceNarrative.trim()
    if (narrative.length < 20) {
      Taro.showToast({ title: '再多说一点：背景、你做了什么、结果怎样', icon: 'none', duration: 2500 })
      return
    }
    if (!userProfile?.user_id) {
      Taro.showToast({ title: '用户信息还没准备好，请稍后重试', icon: 'none' })
      return
    }
    setEvidenceBusy(true)
    setEvidenceSaved(false)
    trackProductEvent('activation.evidence_draft.started', userProfile.user_id, {
      include_resume_memory: evidenceIncludeResume,
    })
    try {
      const response = await apiRequest<EvidenceDraftResponse>('/api/v1/workspace/evidence/draft', 'POST', {
        user_id: userProfile.user_id,
        narrative,
        include_resume_memory: evidenceIncludeResume,
      })
      setEvidenceDraft(response.draft)
      setEvidenceResumeBullet(response.resume_bullet || '')
      setRoleDirections(response.role_directions || [])
      setEvidenceBoundary(response.source_boundary || '这是待确认草稿，确认后才会保存。')
      setEvidenceKnowledgeVersion(response.expert_knowledge?.version || '')
      trackProductEvent('activation.evidence_draft.succeeded', userProfile.user_id, {
        direction_count: response.role_directions?.length || 0,
        knowledge_version: response.expert_knowledge?.version || '',
      })
    } catch (error: any) {
      console.error('[Evidence] draft failed', error)
      trackProductEvent('activation.evidence_draft.failed', userProfile.user_id)
      Taro.showToast({ title: error?.message || '证据草稿生成失败，请重试', icon: 'none', duration: 3000 })
    } finally {
      setEvidenceBusy(false)
    }
  }

  const updateEvidenceField = (key: 'title' | 'situation' | 'action' | 'result' | 'metrics', value: string) => {
    setEvidenceDraft((current) => current ? { ...current, [key]: value } : current)
    setEvidenceSaved(false)
  }

  const confirmEvidenceDraft = async () => {
    if (!evidenceDraft || !userProfile?.user_id || evidenceSaved || evidenceBusy) return
    if (evidenceDraft.title.trim().length < 2 || evidenceDraft.action.trim().length < 5 || evidenceDraft.result.trim().length < 2) {
      Taro.showToast({ title: '请先补齐标题、你的动作和结果', icon: 'none' })
      return
    }
    setEvidenceBusy(true)
    try {
      await apiRequest('/api/v1/workspace/evidence', 'POST', {
        user_id: userProfile.user_id,
        title: evidenceDraft.title.trim(),
        situation: evidenceDraft.situation.trim(),
        action: evidenceDraft.action.trim(),
        result: evidenceDraft.result.trim(),
        metrics: evidenceDraft.metrics.trim(),
        skills: evidenceDraft.skills,
      })
      setEvidenceSaved(true)
      Taro.showToast({ title: '已存入职业证据库', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存失败，请重试', icon: 'none', duration: 2500 })
    } finally {
      setEvidenceBusy(false)
    }
  }

  const searchRoleDirection = (direction: RoleDirection) => {
    trackProductEvent('activation.role_direction.selected', userProfile?.user_id, {
      role: direction.role,
      fit: direction.fit,
    })
    startConversationalJobSearch(direction.search_query || direction.role)
  }

  const handleChatAction = async (item: { label?: string; prompt?: string; scenario?: ConversationScenario; kind?: ChatAction['kind'] }) => {
    if (item.kind === 'evidence_direction' && isSending) {
      Taro.showToast({ title: '学姐正在回复，等一下再试', icon: 'none' })
      return
    }
    if (item.kind === 'evidence_new') {
      openEvidenceBuilder(false, 'no_resume')
      return
    }
    if (item.kind === 'evidence_direction') {
      setShowEvidenceBuilder(false)
      trackProductEvent('activation.entry.selected', userProfile?.user_id, { source: 'unknown_direction' })
      await seedConversation(
        'general',
        '我还不知道该投什么岗位。请先查看你已经掌握的我的职业画像、简历和对话记忆，给我一个初步判断；明确区分已确认事实和你的假设，不要编造经历。若信息足以判断，请给我 2 到 3 个适合的岗位方向，分别说明匹配依据、主要差距和下一步验证方法；若缺少关键经历，只问我一个最有助于判断的问题，并优先给出好回答的选项。暂时不要直接给未经核实的岗位或市场数据；方向确认后，再和我一起制定真实岗位搜索计划。',
        '先结合已有经历判断方向；信息不足时只问一个关键问题',
      )
      return
    }
    if (item.kind === 'target_job') {
      try {
        const result = await Taro.showActionSheet({ itemList: ['粘贴我已有的 JD', '搜索真实岗位', '继续辅导已收藏岗位', '开始模拟面试'] })
        trackProductEvent('activation.entry.selected', userProfile?.user_id, {
          source: ['target_job_paste_jd','target_job_search','target_job_saved','target_job_interview'][result.tapIndex],
        })
        if (result.tapIndex === 0) setShowJDInput(true)
        if (result.tapIndex === 1) startConversationalJobSearch()
        if (result.tapIndex === 2) showProgress(brief?.next?.job_id)
        if (result.tapIndex === 3) setShowInterviewInput(true)
      } catch (error: any) {
        if (!String(error?.errMsg || '').includes('cancel')) console.warn('[GoldenPath] target job choice failed', error)
      }
      return
    }
    if (item.kind === 'search') {
      startConversationalJobSearch()
      return
    }
    if (item.kind === 'resume') {
      await handleResumeUpload()
      return
    }
    if (item.kind === 'jd') {
      setShowJDInput(true)
      return
    }
    if (item.kind === 'interview') {
      setShowInterviewInput(true)
      return
    }
    if (item.kind === 'progress') {
      void showProgress()
      return
    }
    if (item.kind === 'review') {
      endInterview()
      return
    }
    if (item.kind === 'bind') {
      const job = priorityJob
      if (!job) {
        Taro.showToast({ title: '先在对话里提到一个岗位，我来帮你记录', icon: 'none' })
        return
      }
      const material = latestMessage?.type === 'jd' ? 'jdBound' : latestMessage?.type === 'interview' ? 'reviewBound' : 'resumeBound'
      bindLatestMaterialToJob(job.id, material)
      return
    }
    if (item.prompt?.includes('模拟面试')) {
      setShowInterviewInput(true)
      return
    }
    if (item.prompt) {
      const scenario = item.scenario || conversationMeta.scenario
      await seedConversation(scenario, item.prompt, conversationMeta.subtitle)
    }
  }

  const chooseEntry = (entry: Entry) => {
    if (isSending) {
      Taro.showToast({title: '学姐正在回复，等一下再试', icon: 'none'})
      return
    }
    if (editingMessageId || interviewState?.active) {
      Taro.showToast({title: '请先完成当前对话或编辑', icon: 'none'})
      return
    }
    setToolsOpen(false)
    setNoticesOpen(false)
    void handleChatAction(entry)
  }
  const services: Array<Entry & { hint: string }> = [
    {title: '探索方向', hint: '找到适合的事', kind: 'evidence_direction'},
    {title: '岗位匹配', hint: '看看真实机会', kind: 'search'},
    {title: '岗位辅导', hint: '针对目标练习', kind: 'target_job'},
  ]
  const serviceRow = <View className={styles.services}>
    {services.map((entry, i) => <View key={entry.title} className={styles.service} onClick={() => chooseEntry(entry)}>
      <Text className={styles.serviceMark}>{['↗', '◎', '✎'][i]}</Text>
      <Text className={styles.serviceName}>{entry.title}</Text>
      <Text className={styles.serviceHint}>{entry.hint}</Text>
    </View>)}
  </View>
  const noticeList = notices.length > 0 && <View className={styles.noticeBox}>
    {notices.map(n => <View key={n.id} className={styles.notice}>
      <View className={styles.noticeBody} onClick={() => openNotice(n)}>
        <Text className={styles.noticeTitle}>{n.kind === 'due' ? '到期提醒' : n.kind === 'job' ? '匹配候选' : '继续跟进'} · {n.title} ›</Text>
        <Text className={styles.detail}>{n.note}{n.kind === 'job' ? ' · 在招待核实' : ''}</Text>
      </View>
      <Text className={styles.dismiss} onClick={() => dismissNotice(n)}>{n.kind === 'due' ? '完成' : '忽略'}</Text>
    </View>)}
  </View>
  const suggested = latestMessage && !isSending && !isStreaming && !interviewState?.active
    ? afterReply(latestMessage, conversationMeta.scenario, showJobResults) : []

  const handleStartInterview = async () => {
    if (!interviewInput.trim()) return
    await startInterview(interviewInput.trim(), interviewDuration, {
      company: interviewCompany.trim(),
      interviewRound: interviewRound.trim(),
      interviewDate: interviewDate.trim(),
      anxietyFocus: interviewAnxiety.trim(),
      practiceStyle: interviewPracticeStyle,
      jobId: interviewJobId || undefined,
      sourcePostId: interviewSourcePostId || undefined,
      jdText: interviewJdText || undefined,
    })
    setShowInterviewInput(false)
    setInterviewInput('')
    setInterviewJobId('')
    setInterviewSourcePostId('')
    setInterviewJdText('')
  }

  const handleResumeUpload = async () => {
    setShowActionMenu(false)
    try {
      const res = await Taro.chooseMessageFile({
        count: 1,
        type: 'file',
        extension: ['pdf', 'docx'],
      })
      const filePath = res.tempFiles[0].path
      const fileName = res.tempFiles[0].name
      if (filePath) {
        await resumeUpload(filePath, fileName)
      }
    } catch (e: any) {
      const errMsg = e?.errMsg || ''
      if (errMsg.includes('cancel')) {
        console.info('[Resume] file selection canceled')
        return
      }
      console.error('[Resume] chooseMessageFile failed', e)
      if (errMsg.includes('not supported')) {
        Taro.showToast({ title: '当前微信版本不支持文件选择，请升级后重试', icon: 'none', duration: 3000 })
      } else {
        Taro.showToast({ title: '选择文件失败：' + errMsg, icon: 'none', duration: 3000 })
      }
    }
  }


  const handleImageSend = async () => {
    const originConversationId = usePincoStore.getState().conversationId
    setShowActionMenu(false)
    try {
      const res = await Taro.chooseImage({
        count: 1,
        sizeType: ['compressed'],
        sourceType: ['album', 'camera']
      })

      const filePath = res.tempFilePaths?.[0]
      if (!filePath) return

      // chooseImage 的 compressed 只保证微信进行压缩，并不保证一定低于后端
      // 4MB 限制。临界大图再压一轮，避免用户选完图才得到无法上传的错误。
      let uploadPath = filePath
      try {
        const info = await Taro.getFileInfo({ filePath })
        if ((info as any).size > 3.5 * 1024 * 1024) {
          Taro.showLoading({ title: '正在压缩图片...' })
          const compressed = await Taro.compressImage({ src: filePath, quality: 65 })
          uploadPath = compressed.tempFilePath || filePath
        }
      } catch (compressError) {
        console.warn('[Image] pre-upload compression skipped', compressError)
      }

      // Upload image to backend via base64 + callContainer
      Taro.showLoading({ title: '上传中...' })
      const data = await apiUploadFile<any>('/api/v1/image/upload', uploadPath, uploadPath.split('/').pop() || 'image.jpg', {
        type: 'image',
        user_id: userProfile?.user_id || '',
      })
      Taro.hideLoading()
      const extractedText = String(data.extracted_text || '').trim()
      if (data.analysis_available && extractedText) {
        // 先让用户审阅识别结果，再由用户主动点击发送。图片内容不会在
        // 未确认时自动进入外部模型请求。
        if (usePincoStore.getState().conversationId !== originConversationId) {
          if (appendToArchivedDraft(originConversationId, extractedText, '\n\n')) {
            Taro.showToast({ title: '图片文字已填回原会话草稿', icon: 'none' })
          }
          return
        }
        const draftWithImage = [draftRef.current, extractedText].filter(Boolean).join('\n\n')
        updateDraft(draftWithImage, true)
        Taro.showToast({
          title: draftWithImage.length > 6000 ? '输入框已达上限，部分图片文字未填入' : '图片文字已填入输入框，请确认后发送',
          icon: 'none',
          duration: 3500
        })
      } else {
        Taro.showToast({ title: data.message || '没有识别到可用文字', icon: 'none', duration: 3000 })
      }
    } catch (e: any) {
      Taro.hideLoading()
      const errMsg = e?.errMsg || e?.message || ''
      if (errMsg.includes('cancel')) {
        console.info('[Image] selection canceled')
        return
      }
      console.error('[Image] upload failed', e)
      Taro.showToast({ title: '图片上传失败：' + (errMsg || '网络异常'), icon: 'none', duration: 3000 })
    }
  }

  const handleJDSubmit = async () => {
    if (!jdInputText.trim()) return
    setShowJDInput(false)
    const text = jdInputText
    setJdInputText('')
    await jdAnalyze(text)
  }

  const recordTimeoutRef = useRef<any>(null)
  const isRecordingRef = useRef(false)
  const recordStartPendingRef = useRef(false)
  const nativeRecorderStartedRef = useRef(false)
  const discardRecordingRef = useRef(false)
  // 隐私授权弹窗出现时，用户可能已经松开按钮。单独记录按压状态，
  // 避免授权完成后才开始录音，从而留下一个无法松开的录音会话。
  const recordPressActiveRef = useRef(false)
  const recordTouchStartedAtRef = useRef(0)
  const tapRecordingModeRef = useRef(false)
  const lastVoiceTouchEndAtRef = useRef(0)
  const voiceMessageModeRef = useRef(false)
  const voiceCaptureTargetRef = useRef<'composer' | 'evidence'>('composer')
  const recordLifecycleActiveRef = useRef(true)
  const recordRouteWatchRef = useRef<any>(null)

  const clearRecordRouteWatch = () => {
    if (!recordRouteWatchRef.current) return
    clearInterval(recordRouteWatchRef.current)
    recordRouteWatchRef.current = null
  }

  const isConversationRouteActive = () => {
    const pages = Taro.getCurrentPages?.() || []
    const currentPage: any = pages[pages.length - 1]
    const currentRoute = String(currentPage?.route || currentPage?.__route__ || '')
      .replace(/^\//, '')
    // Some test runtimes do not expose page routes. Only reject a known different route.
    return !currentRoute || currentRoute === 'pages/conversation/index'
  }

  const discardAndStopRecording = (reason: string) => {
    clearRecordRouteWatch()
    if (recordTimeoutRef.current) {
      clearTimeout(recordTimeoutRef.current)
      recordTimeoutRef.current = null
    }
    const shouldStopRecorder = nativeRecorderStartedRef.current
      || isRecordingRef.current
      || recordStartPendingRef.current
    discardRecordingRef.current = true
    isRecordingRef.current = false
    recordStartPendingRef.current = false
    nativeRecorderStartedRef.current = false
    recordPressActiveRef.current = false
    tapRecordingModeRef.current = false
    setIsRecording(false)
    setRecordHint('')
    if (shouldStopRecorder && recorderManager) {
      try { recorderManager.stop() } catch (error) { console.warn(`[Voice] ${reason} stop failed`, error) }
    }
  }

  useEffect(() => {
    voiceMessageModeRef.current = voiceMessageMode
  }, [voiceMessageMode])

  useDidShow(() => {
    recordLifecycleActiveRef.current = true
  })

  useDidHide(() => {
    usePincoStore.getState().flushComposerDrafts()
    // Tab 页切换只会触发 hide，不会卸载组件。若不在这里停止，录音会在
    // 学社/专家/我的页面后台继续，用户回到会话后就会看到一个失联的录音态。
    recordLifecycleActiveRef.current = false
    discardAndStopRecording('page hide')
  })

  const ensurePrivacyAuthorized = async () => {
    if (process.env.TARO_ENV !== 'weapp' || typeof wx === 'undefined') return true
    if (typeof wx.getPrivacySetting !== 'function') return true

    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (authorized: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve(authorized)
      }
      const timeout = setTimeout(() => {
        console.warn('[Privacy] voice authorization timed out')
        Taro.showToast({ title: '授权响应超时，请重新点击录音', icon: 'none', duration: 2500 })
        finish(false)
      }, 8000)
      wx.getPrivacySetting({
        success: (setting: { needAuthorization?: boolean }) => {
          if (!setting.needAuthorization) {
            finish(true)
            return
          }
          if (typeof wx.requirePrivacyAuthorize !== 'function') {
            Taro.showToast({ title: '请先同意隐私保护指引后使用录音', icon: 'none', duration: 2500 })
            finish(false)
            return
          }
          wx.requirePrivacyAuthorize({
            success: () => finish(true),
            fail: (error: any) => {
              console.warn('[Privacy] voice authorization declined', error)
              Taro.showToast({ title: '未同意隐私保护指引，无法录音', icon: 'none', duration: 2500 })
              finish(false)
            }
          })
        },
        fail: (error: any) => {
          // 获取隐私状态失败时不应把按钮卡住，继续让 RecorderManager 给出实际错误。
          console.warn('[Privacy] getPrivacySetting failed', error)
          finish(true)
        }
      })
    })
  }

  useEffect(() => {
    if (!recorderManager) return
    recordLifecycleActiveRef.current = true

    recorderManager.onStart(() => {
      if (!recordLifecycleActiveRef.current || !isConversationRouteActive()) {
        discardRecordingRef.current = true
        try { recorderManager.stop() } catch {}
        return
      }
      recordStartPendingRef.current = false
      nativeRecorderStartedRef.current = true
      // 微信的 onStart 可能晚于 touchend。短按已经切换到点按录音模式时，
      // 即使手指已经松开也必须保留录音，等待用户再次点按发送。
      if (!recordPressActiveRef.current && !tapRecordingModeRef.current) {
        console.info('[Voice] record started after release, discarding')
        discardRecordingRef.current = true
        isRecordingRef.current = true
        setIsRecording(false)
        setRecordHint('')
        try { recorderManager.stop() } catch {}
        return
      }
      console.info('[Voice] record started')
      discardRecordingRef.current = false
      isRecordingRef.current = true
      setIsRecording(true)
      clearRecordRouteWatch()
      // 部分基础库/开发者工具不会可靠触发 tab 页的 onHide。录音期间额外观察
      // 当前路由，确保离开会话页后 250ms 内停止并丢弃，避免后台录音卡死页面。
      recordRouteWatchRef.current = setInterval(() => {
        if (!isConversationRouteActive()) {
          recordLifecycleActiveRef.current = false
          discardAndStopRecording('route change')
        }
      }, 250)
    })

    recorderManager.onError((err) => {
      console.error('[Voice] record error', err)
      isRecordingRef.current = false
      recordStartPendingRef.current = false
      nativeRecorderStartedRef.current = false
      recordPressActiveRef.current = false
      tapRecordingModeRef.current = false
      clearRecordRouteWatch()
      setIsRecording(false)
      setRecordHint('')
      voiceCaptureTargetRef.current = 'composer'
      if (recordTimeoutRef.current) {
        clearTimeout(recordTimeoutRef.current)
        recordTimeoutRef.current = null
      }
      Taro.showToast({ title: '录音出错，请重试', icon: 'none' })
    })

    recorderManager.onStop(async (res) => {
      const shouldDiscard = discardRecordingRef.current
      discardRecordingRef.current = false
      isRecordingRef.current = false
      recordStartPendingRef.current = false
      nativeRecorderStartedRef.current = false
      recordPressActiveRef.current = false
      tapRecordingModeRef.current = false
      clearRecordRouteWatch()
      setIsRecording(false)
      setRecordHint('')
      if (recordTimeoutRef.current) {
        clearTimeout(recordTimeoutRef.current)
        recordTimeoutRef.current = null
      }
      if (shouldDiscard) {
        console.info('[Voice] discarded recording released during authorization')
        voiceCaptureTargetRef.current = 'composer'
        return
      }
      if (!res.tempFilePath) {
        voiceCaptureTargetRef.current = 'composer'
        Taro.showToast({ title: '录音失败，请重试', icon: 'none' })
        return
      }
      Taro.showToast({ title: voiceMessageModeRef.current ? '正在发送…' : '正在识别…', icon: 'loading', duration: 10000, mask: false })
      const originConversationId = usePincoStore.getState().conversationId
      const captureTarget = voiceCaptureTargetRef.current
      const sendAsVoice = voiceMessageModeRef.current
      try {
        const data = await apiUploadFile<any>('/api/v1/voice/upload', res.tempFilePath, `voice_${Date.now()}.mp3`, { type: 'voice' })
        if (usePincoStore.getState().conversationId !== originConversationId) {
          const transcript = String(data.text || '').trim()
          if (captureTarget === 'composer' && transcript && appendToArchivedDraft(originConversationId, transcript, '\n')) {
            Taro.showToast({ title: '语音文字已填回原会话草稿', icon: 'none' })
          }
          return
        }
        if (sendAsVoice) {
          setVoiceMessageMode(false)
          if (data.text) {
            await sendMessage(data.text, 'voice')
          } else {
            Taro.showToast({ title: '没听清，再说一次', icon: 'none' })
          }
        } else if (captureTarget === 'evidence') {
          if (data.text) {
            setEvidenceNarrative((previous) => [previous.trim(), String(data.text).trim()].filter(Boolean).join('\n'))
          } else {
            Taro.showToast({ title: '没听清，再说一次', icon: 'none' })
          }
        } else {
          if (data.text) {
            const transcript = String(data.text).trim()
            const current = draftRef.current
            const selection = draftCaretRef.current
            const start = Math.max(0, Math.min(selection.start, current.length))
            const end = Math.max(start, Math.min(selection.end, current.length))
            const inserted = transcript.slice(0, Math.max(0, 6000 - (current.length - (end - start)))).replace(/[\uD800-\uDBFF]$/, '')
            const cursor = start + inserted.length
            if (inserted) updateDraft(`${current.slice(0, start)}${inserted}${current.slice(end)}`, true, { start: cursor, end: cursor })
            if (inserted.length < transcript.length) Taro.showToast({ title: '输入框已达上限，部分语音文字未填入', icon: 'none' })
          } else {
            Taro.showToast({ title: '没听清，再说一次', icon: 'none' })
          }
        }
      } catch (e: any) {
        console.error('[Voice] upload failed', e)
        if (voiceMessageModeRef.current) setVoiceMessageMode(false)
        if (e?.code === 'TENCENT_ASR_MONTHLY_LIMIT_REACHED') {
          Taro.showToast({ title: '当月语音输入额度已用完，请使用文本输入', icon: 'none', duration: 3500 })
          return
        }
        const errMsg = e?.errMsg || e?.message || ''
        if (errMsg.includes('cancel')) {
          return
        }
        Taro.showToast({ title: '语音识别失败：' + (errMsg || '网络异常'), icon: 'none', duration: 3000 })
      } finally {
        voiceCaptureTargetRef.current = 'composer'
        Taro.hideToast()
      }
    })

    return () => {
      recordLifecycleActiveRef.current = false
      clearRecordRouteWatch()
      if (recordTimeoutRef.current) {
        clearTimeout(recordTimeoutRef.current)
        recordTimeoutRef.current = null
      }
      // RecorderManager 是微信全局单例，页面卸载或热更新时若只移除回调，
      // 原生录音会继续运行，而新页面已丢失对应状态，最终表现为按钮/页面卡住。
      // 卸载录音一律丢弃，不上传残留的环境声音。
      const shouldStopRecorder = nativeRecorderStartedRef.current
        || isRecordingRef.current
        || recordStartPendingRef.current
      discardRecordingRef.current = true
      isRecordingRef.current = false
      recordStartPendingRef.current = false
      nativeRecorderStartedRef.current = false
      recordPressActiveRef.current = false
      tapRecordingModeRef.current = false
      if (shouldStopRecorder) {
        try { recorderManager.stop() } catch (error) { console.warn('[Voice] cleanup stop failed', error) }
      }
      // RecorderManager 是全局单例。页面卸载时必须移除回调，
      // 否则再次进入会重复上传并把页面留在录音态。
      recorderManager.offStart?.()
      recorderManager.offError?.()
      recorderManager.offStop?.()
    }
  }, [recorderManager])

  const startRecord = async () => {
    // 点按录音模式下，再按一次即停止并发送。长按模式仍然走 touchend。
    if (recorderManager && isRecordingRef.current && tapRecordingModeRef.current) {
      tapRecordingModeRef.current = false
      recordPressActiveRef.current = false
      isRecordingRef.current = false
      setIsRecording(false)
      setRecordHint('')
      if (nativeRecorderStartedRef.current) {
        try { recorderManager.stop() } catch (error) { console.error('[Voice] stop failed', error) }
      } else {
        // 用户极快地再次点按时，原生录音可能尚未触发 onStart。
        // 标记丢弃，等 onStart 到达后再安全停止，避免留下后台录音。
        discardRecordingRef.current = true
      }
      return
    }
    if (!recorderManager || isRecordingRef.current || recordStartPendingRef.current) {
      if (!recorderManager) Taro.showToast({ title: '当前环境不支持语音', icon: 'none' })
      return
    }
    recordTouchStartedAtRef.current = Date.now()
    recordPressActiveRef.current = true
    recordStartPendingRef.current = true
    nativeRecorderStartedRef.current = false
    discardRecordingRef.current = false
    const authorized = await ensurePrivacyAuthorized()
    if (!recordLifecycleActiveRef.current) {
      recordStartPendingRef.current = false
      recordPressActiveRef.current = false
      tapRecordingModeRef.current = false
      return
    }
    // 用户在隐私弹窗期间松开，或授权被拒绝时，绝不能再启动录音。
    if (!authorized) {
      recordStartPendingRef.current = false
      recordPressActiveRef.current = false
      tapRecordingModeRef.current = false
      return
    }
    if (isRecordingRef.current) return
    if (!recordPressActiveRef.current && !tapRecordingModeRef.current) {
      recordStartPendingRef.current = false
      Taro.showToast({ title: '已同意，请再次点击录音', icon: 'none', duration: 2000 })
      return
    }
    setRecordHint(voiceMessageMode ? '正在录音，再点一次发送语音消息' : '正在录音，再点一次发送')
    isRecordingRef.current = true
    try {
      recorderManager.start({
        duration: 60000,
        sampleRate: 16000,
        numberOfChannels: 1,
        encodeBitRate: 48000,
        format: 'mp3'
      })
      // 安全超时：如果 65 秒内没有收到 onStop，强制重置状态
      if (recordTimeoutRef.current) clearTimeout(recordTimeoutRef.current)
      recordTimeoutRef.current = setTimeout(() => {
        console.warn('[Voice] safety timeout triggered')
        isRecordingRef.current = false
        recordPressActiveRef.current = false
        tapRecordingModeRef.current = false
        setIsRecording(false)
        setRecordHint('')
        try { recorderManager.stop() } catch {}
      }, 65000)
    } catch (e) {
      console.error('[Voice] start failed', e)
      isRecordingRef.current = false
      recordStartPendingRef.current = false
      nativeRecorderStartedRef.current = false
      recordPressActiveRef.current = false
      tapRecordingModeRef.current = false
      setIsRecording(false)
      setRecordHint('')
      Taro.showToast({ title: '启动录音失败', icon: 'none' })
    }
  }

  const stopRecord = () => {
    lastVoiceTouchEndAtRef.current = Date.now()
    if (!recorderManager) {
      recordPressActiveRef.current = false
      return
    }

    // 短点按不再立刻结束成一段空录音，而是切换为“再点一次发送”。
    // onStart 在开发者工具和首次授权时可能明显晚于 touchend，所以启动中的
    // 松手也要保留为点按录音，不能提前丢弃。
    const pressDuration = Date.now() - recordTouchStartedAtRef.current
    if (!tapRecordingModeRef.current && pressDuration < 1000 && (isRecordingRef.current || recordStartPendingRef.current)) {
      tapRecordingModeRef.current = true
      recordPressActiveRef.current = true
      setIsRecording(true)
      setRecordHint('正在录音，再点一次发送')
      return
    }

    if (!isRecordingRef.current && !recordStartPendingRef.current) {
      recordPressActiveRef.current = false
      return
    }

    tapRecordingModeRef.current = false
    recordPressActiveRef.current = false
    isRecordingRef.current = false
    setIsRecording(false)
    setRecordHint('')
    if (nativeRecorderStartedRef.current) {
      try {
        recorderManager.stop()
      } catch (e) {
        console.error('[Voice] stop failed', e)
      }
    } else {
      // 录音尚未真正启动，等 onStart 到达后由回调安全停止并丢弃。
      discardRecordingRef.current = true
    }
  }

  const handleVoiceClick = async (target: 'composer' | 'evidence' = 'composer') => {
    // 真机 touchend 后通常还会合成 click；这一次 click 必须忽略，
    // 否则刚松手结束的录音会被意外重新启动。
    if (Date.now() - lastVoiceTouchEndAtRef.current < 500) return
    if (!isRecordingRef.current && !recordStartPendingRef.current) {
      voiceCaptureTargetRef.current = target
    }
    if (isRecordingRef.current) {
      tapRecordingModeRef.current = true
      stopRecord()
      return
    }
    await startRecord()
    if (isRecordingRef.current) {
      tapRecordingModeRef.current = true
      recordPressActiveRef.current = true
      setRecordHint('正在录音，再点一次发送')
    }
  }

  const closeEvidenceBuilder = () => {
    if (voiceCaptureTargetRef.current === 'evidence') {
      discardAndStopRecording('evidence builder closed')
      voiceCaptureTargetRef.current = 'composer'
    }
    setShowEvidenceBuilder(false)
  }

  const renderReply = (content: string, streaming = false) => (
    <View className={styles.reply}>
      {replyLines(content, streaming).map((line, i) => {
        const marker = line.kind === 'option' ? line.text.slice(0, 2) : line.kind === 'bullet' ? '•' : ''
        return (
          <View key={i} className={classnames(styles.replyLine,
            line.kind === 'heading' && styles.replyHeading,
            line.kind === 'option' && styles.replyOption,
            line.paragraph && styles.replyParagraph)}>
            {marker && <Text className={styles.replyMarker}>{marker}</Text>}
            <Text userSelect className={styles.replyText}>{marker ? line.text.slice(marker.length + 1) : line.text}</Text>
          </View>
        )
      })}
    </View>
  )

  interface Recommendation {
    icon: string
    title: string
    subtitle: string
    action: () => void
  }

  const getRecommendations = (scenario: ConversationScenario): Recommendation[] => {
    const recs: Recommendation[] = []

    if (scenario === 'resume') {
      recs.push({
        icon: '📄',
        title: 'STAR法则实战手册',
        subtitle: '用数据说话，让简历脱颖而出',
        action: () => Taro.navigateTo({ url: '/pages/article/index?id=g5' }),
      })
      recs.push({
        icon: '👤',
        title: 'Sarah · 外企500强HRBP',
        subtitle: '简历精修 · 薪资谈判',
        action: () => Taro.switchTab({ url: '/pages/experts/index' }),
      })
    }

    if (scenario === 'interview') {
      recs.push({
        icon: '🎯',
        title: 'AI面试必背八股文',
        subtitle: '高频题拆解 + 回答框架',
        action: () => Taro.navigateTo({ url: '/pages/article/index?id=g1' }),
      })
      recs.push({
        icon: '🎤',
        title: '开始模拟面试',
        subtitle: 'AI面试官5轮实战演练',
        action: () => setShowInterviewInput(true),
      })
    }

    if (scenario === 'jd') {
      recs.push({
        icon: '📝',
        title: 'JD智能解读',
        subtitle: '拆解核心要求 + 隐性门槛',
        action: () => setShowJDInput(true),
      })
      recs.push({
        icon: '👤',
        title: '林深 · 前阿里P8面试官',
        subtitle: '技术面试 · 晋升答辩',
        action: () => Taro.switchTab({ url: '/pages/experts/index' }),
      })
    }

    if (scenario === 'emotion') {
      recs.push({
        icon: '🌰',
        title: '去树洞看看',
        subtitle: '大家都在经历类似的困惑',
        action: () => Taro.switchTab({ url: '/pages/hub/index' }),
      })
    }

    if (scenario === 'expert') {
      recs.push({
        icon: '📞',
        title: '预约专家咨询',
        subtitle: '大厂导师1v1针对性辅导',
        action: () => Taro.switchTab({ url: '/pages/experts/index' }),
      })
    }

    if (scenario === 'general') {
      recs.push({
        icon: '🔍',
        title: '和学姐一起找岗位',
        subtitle: '先对齐目标，再实时查带来源的候选',
        action: () => startConversationalJobSearch(),
      })
    }

    return recs.slice(0, 2)
  }

  const lastAssistantMessage = [...messages].reverse().find((m) => m.role === 'assistant' && m.id !== 'welcome')
  const recommendations = lastAssistantMessage ? getRecommendations(conversationMeta.scenario) : []
  const privacyDescription = useMemo(() => {
    const referrer = privacyReferrer.toLowerCase()
    if (referrer.includes('record') || referrer.includes('privacyauthorize')) {
      return '仅当你主动点击麦克风时，Pinco 才会使用录音能力，用于把语音转换为文字；再次点击即结束。'
    }
    if (referrer.includes('chooseimage') || referrer.includes('choosemedia')) {
      return '仅当你主动选择或拍摄图片时，Pinco 才会把图片发送到自己的后端做本地文字识别。原图不保存，识别文字会先填入输入框，由你确认后再发送给学姐。'
    }
    if (referrer.includes('choosemessagefile')) {
      return '仅当你主动选择文件时，Pinco 才会读取所选的 PDF 或 DOCX，用于简历诊断。'
    }
    if (referrer.includes('clipboard')) {
      return '仅当你主动点击“复制”时，Pinco 才会使用剪贴板，用于复制会话内容。'
    }
    return 'Pinco 只会在你主动触发当前功能时使用所需信息，并且仅用于完成本次操作。'
  }, [privacyReferrer])

  return (
    <View className={styles.page}>
      {/* 综合助手不再按子意图切换会话，避免简历、岗位和面试上下文被割裂。 */}
      <View className={styles.stickyHeader}>
        <View className={styles.actionBar}>
          <View id='chat-history' className={styles.navItem} onClick={() => {setToolsOpen(false); setShowHistory(true)}}>
            <Text>☰  历史</Text>
          </View>
          <View className={styles.navPrimary} onClick={() => {
            if (hasMessages && notices.length) { setToolsOpen(false); setNoticesOpen(!noticesOpen) }
            else showProgress()
          }}>
            <Text>我的求职进展{notices.length ? ' · ' + notices.length : ''}</Text>
          </View>
          <View id='chat-new' className={styles.navItem} onClick={handleCreateNewConversation}><Text>＋ 新建</Text></View>
          <View className={styles.navItem} onClick={() => {setNoticesOpen(false); setToolsOpen(!toolsOpen)}}><Text>{toolsOpen ? '收起' : '更多'}</Text></View>
        </View>
        {noticesOpen && hasMessages && <ScrollView scrollY className={styles.sheet}>
          <Text className={styles.citation} onClick={() => showProgress()}>查看全部进展和职业档案 →</Text>
          {noticeList}
        </ScrollView>}
        {toolsOpen && <ScrollView scrollY className={styles.sheet}>
          {hasMessages && serviceRow}
          <View className={styles.pills}>
            {moreEntries.map(item => <Text key={item.title} className={styles.pill}
              onClick={() => chooseEntry(item)}>{item.title}</Text>)}
            <Text className={styles.pill} onClick={() => {setToolsOpen(false); Taro.navigateTo({url: '/pages/job-search/index'})}}>独立筛选岗位</Text>
          </View>
          <View className={styles.actionBar}>
            <Button className={classnames(styles.actionBarButton, styles.shareActionButton)} openType="share">
              <Text className={styles.actionBarLabel}>转发邀请</Text>
            </Button>
            <View className={classnames(styles.actionBarButton, shareLinkBusy && styles.shareActionDisabled)} onClick={handleCopyMiniappShareLink}>
              <Text className={styles.actionBarLabel}>{shareLinkBusy ? '生成中…' : '复制体验链接'}</Text>
            </View>
          </View>
        </ScrollView>}
      </View>

      <ScrollView
        ref={scrollRef}
        className={styles.messageScroll}
        scrollY
        enhanced
        showScrollbar={false}
        scrollTop={showEvidenceBuilder ? undefined : messageScrollTop}
        scrollIntoView={showEvidenceBuilder ? 'evidence-builder' : undefined}
      >

        {/* 空状态引导 */}
        {!hasMessages && !showEvidenceBuilder && (
          <View className={styles.welcomeWrap}>
            <Text className={styles.hello}>{historyRows.length || brief?.stage && brief.stage !== 'start' ? '今天想推进哪件事？' : '你好，我是 Pinco'}</Text>
            <Text className={styles.intro}>从找到方向，到抓住机会，再到职场成长。</Text>
            {serviceRow}
            {noticeList}
            <Text className={styles.sectionTitle}>{brief?.stage && brief.stage !== 'start' ? '你可以继续' : '你现在想聊什么？'}</Text>
            <View className={styles.starters}>
              {shortcuts.map(item => <View key={item.title} className={styles.startRow} onClick={() => chooseEntry(item)}>
                <Text>{item.title}</Text><Text className={styles.arrow}>↗</Text>
              </View>)}
            </View>
            <Text className={styles.intro}>也可以直接说说你的情况，不必马上解决问题。</Text>
          </View>
        )}

        {showEvidenceBuilder && (
          <View id="evidence-builder" className={styles.evidenceBuilder}>
            <View className={styles.evidenceHeader}>
              <View className={styles.evidenceHeaderMain}>
                <Text className={styles.evidenceTitle}>先把经历变成可信证据</Text>
                <Text className={styles.evidenceSubtitle}>不用会写简历。说清背景、你的动作和结果，学姐先整理草稿，你确认后才保存。</Text>
              </View>
              <View className={styles.evidenceClose} onClick={closeEvidenceBuilder}><Text>×</Text></View>
            </View>

            {!evidenceDraft && (
              <>
                <Textarea
                  className={styles.evidenceNarrative}
                  value={evidenceNarrative}
                  onInput={(event) => setEvidenceNarrative(event.detail.value)}
                  placeholder='例如：我负责一款 AI 助手的留存问题，访谈了 12 位用户，把首次任务从 5 步改成 3 步，次周留存提高了……没有数字也可以先说。'
                  maxlength={6000}
                  autoHeight
                  showConfirmBar={false}
                />
                <View className={styles.evidenceSourceRow} onClick={() => setEvidenceIncludeResume((current) => !current)}>
                  <View className={classnames(styles.evidenceCheckbox, evidenceIncludeResume && styles.evidenceCheckboxActive)}>
                    <Text>{evidenceIncludeResume ? '✓' : ''}</Text>
                  </View>
                  <Text>同时参考我之前上传的旧简历（只做提炼，不会编造）</Text>
                </View>
                <View className={styles.evidencePrimaryRow}>
                  {voiceAsrReady && (
                    <Button
                      className={classnames(styles.evidenceVoiceButton, isRecording && voiceCaptureTargetRef.current === 'evidence' && styles.evidenceVoiceButtonActive)}
                      onClick={() => handleVoiceClick('evidence')}
                    >
                      <Text>{isRecording && voiceCaptureTargetRef.current === 'evidence' ? '再点一次结束' : '用语音讲经历'}</Text>
                    </Button>
                  )}
                  <View
                    className={classnames(styles.evidenceGenerateButton, evidenceBusy && styles.evidenceButtonDisabled)}
                    onClick={generateEvidenceDraft}
                  >
                    <Text>{evidenceBusy ? '正在整理…' : '生成待确认草稿'}</Text>
                  </View>
                </View>
              </>
            )}

            {evidenceDraft && (
              <>
                <View className={styles.evidenceBoundary}>
                  <Text>{evidenceBoundary}</Text>
                </View>
                <Text className={styles.evidenceFieldLabel}>证据标题</Text>
                <Textarea className={styles.evidenceField} value={evidenceDraft.title} onInput={(event) => updateEvidenceField('title', event.detail.value)} maxlength={100} autoHeight showConfirmBar={false} />
                <Text className={styles.evidenceFieldLabel}>当时的问题与背景</Text>
                <Textarea className={styles.evidenceField} value={evidenceDraft.situation} onInput={(event) => updateEvidenceField('situation', event.detail.value)} maxlength={1200} autoHeight showConfirmBar={false} />
                <Text className={styles.evidenceFieldLabel}>你亲自做了什么</Text>
                <Textarea className={styles.evidenceField} value={evidenceDraft.action} onInput={(event) => updateEvidenceField('action', event.detail.value)} maxlength={2000} autoHeight showConfirmBar={false} />
                <Text className={styles.evidenceFieldLabel}>结果与可验证信息</Text>
                <Textarea className={styles.evidenceField} value={evidenceDraft.result} onInput={(event) => updateEvidenceField('result', event.detail.value)} maxlength={1200} autoHeight showConfirmBar={false} />
                <Text className={styles.evidenceFieldLabel}>数字 / 作品 / 证明（没有可以留空）</Text>
                <Textarea className={styles.evidenceField} value={evidenceDraft.metrics} onInput={(event) => updateEvidenceField('metrics', event.detail.value)} maxlength={500} autoHeight showConfirmBar={false} />

                {evidenceDraft.skills.length > 0 && (
                  <View className={styles.evidenceSkills}>
                    {evidenceDraft.skills.map((skill) => <Text key={skill}>{skill}</Text>)}
                  </View>
                )}
                {evidenceDraft.confidence_questions.length > 0 && (
                  <View className={styles.evidenceQuestions}>
                    <Text className={styles.evidenceSectionTitle}>还值得补的关键事实</Text>
                    {evidenceDraft.confidence_questions.map((question, index) => (
                      <Text key={`${index}-${question}`}>{index + 1}. {question}</Text>
                    ))}
                  </View>
                )}
                {evidenceResumeBullet && (
                  <View className={styles.resumeBulletCard}>
                    <Text className={styles.evidenceSectionTitle}>可继续修改的简历表达</Text>
                    <Text>{evidenceResumeBullet}</Text>
                  </View>
                )}

                <View className={styles.evidenceConfirmRow}>
                  <View className={styles.evidenceSecondaryButton} onClick={() => { setEvidenceDraft(null); setEvidenceSaved(false) }}><Text>重新描述</Text></View>
                  <View
                    className={classnames(styles.evidenceGenerateButton, (evidenceBusy || evidenceSaved) && styles.evidenceButtonDisabled)}
                    onClick={confirmEvidenceDraft}
                  >
                    <Text>{evidenceSaved ? '已存入证据库' : evidenceBusy ? '保存中…' : '确认并保存'}</Text>
                  </View>
                </View>

                {roleDirections.length > 0 && (
                  <View className={styles.roleDirectionSection}>
                    <Text className={styles.evidenceSectionTitle}>基于这条证据，可先探索</Text>
                    <Text className={styles.directionDisclaimer}>这是探索方向，不是录用概率；搜索结果需打开来源确认有效期。</Text>
                    {roleDirections.map((direction) => (
                      <View key={`${direction.role}-${direction.search_query}`} className={styles.roleDirectionCard}>
                        <View className={styles.roleDirectionTop}>
                          <Text className={styles.roleDirectionName}>{direction.role}</Text>
                          <Text className={styles.roleDirectionFit}>{direction.fit === 'high' ? '证据较强' : direction.fit === 'medium' ? '可以尝试' : '值得探索'}</Text>
                        </View>
                        <Text className={styles.roleDirectionReason}>{direction.reason}</Text>
                        <Text className={styles.roleDirectionGap}>现有证据：{direction.existing_evidence || '待补充'}</Text>
                        <Text className={styles.roleDirectionGap}>最大缺口：{direction.largest_gap || '待验证'}</Text>
                        <View className={styles.roleSearchButton} onClick={() => searchRoleDirection(direction)}><Text>搜索这个方向的岗位</Text></View>
                      </View>
                    ))}
                  </View>
                )}
                {evidenceKnowledgeVersion && <Text className={styles.evidenceKnowledgeNote}>判断依据：Pinco AI 产品专家知识 {evidenceKnowledgeVersion}；用户事实仅来自你的描述与已上传简历。</Text>}
              </>
            )}
          </View>
        )}

        {/* 消息列表 */}
        {messages.map((message, idx) => message.id === 'welcome' ? null : (
          <View
            key={message.id}
            id={`msg-${idx}`}
            className={classnames(styles.messageRow, message.role === 'user' && styles.messageRowUser)}
          >
            <View className={classnames(styles.avatar, message.role === 'user' ? styles.avatarUser : styles.avatarAssistant)}>
              <Text>{message.role === 'user' ? '我' : 'P'}</Text>
            </View>
            <View className={styles.messageContentWrap}>
              <View
                className={classnames(styles.messageBubble, message.role === 'user' ? styles.bubbleUser : styles.bubbleAssistant)}
                onLongPress={message.role === 'user'
                  ? () => setMessageActionTarget(message)
                  : undefined}
              >
              {message.role === 'assistant' ? renderReply(message.content) :
                <Text className={styles.messageContent} userSelect>{message.content}</Text>}
              {message.role === 'assistant' && message.agentNextAction &&
                !replyText(message.content).includes(replyText(message.agentNextAction)) && (
                <View className={styles.agentNextAction}>
                  <Text className={styles.agentNextActionLabel}>学姐建议的下一步</Text>
                  <Text className={styles.agentNextActionText}>{replyText(message.agentNextAction)}</Text>
                </View>
              )}
                {message.type === 'image' && message.mediaUrl && (
                  <Image
                    className={styles.messageImage}
                    src={message.mediaUrl}
                    mode="widthFix"
                    onClick={() => Taro.previewImage({ urls: [message.mediaUrl!], current: message.mediaUrl })}
                  />
                )}
                {message.type === 'voice' && (
                  <View
                    className={styles.voiceBubble}
                    onClick={() => {
                      const innerAudioContext = Taro.createInnerAudioContext()
                      innerAudioContext.src = message.mediaUrl || ''
                      innerAudioContext.play()
                    }}
                  >
                    <Text className={styles.voiceIcon}>🎙️</Text>
                    <Text className={styles.voiceDuration}>{message.duration || 1}″</Text>
                  </View>
                )}
                <Text className={styles.timeText}>{formatTime(message.createdAt)}</Text>
              </View>
              {/* 用户消息提供常驻操作入口，不依赖长按手势（部分 iOS/微信版本会优先触发原生文本选择）。 */}
              {message.role === 'user' && message.content?.trim() && (
                <View className={styles.messageActions}>
                  <View className={styles.actionBtn} onClick={() => handleCopyMessage(message.content)}>
                    <Text className={styles.actionBtnIcon}>⧉</Text>
                    <Text className={styles.actionBtnText}>复制</Text>
                  </View>
                  <View className={styles.actionBtn} onClick={() => handleRetryUserMessage(message)}>
                    <Text className={styles.actionBtnIcon}>↻</Text>
                    <Text className={styles.actionBtnText}>重试</Text>
                  </View>
                </View>
              )}
              {/* AI消息操作按钮 */}
              {message.role === 'assistant' && message.id !== 'welcome' && !isStreaming && (
                <View className={styles.messageActions}>
                  <View className={styles.actionBtn} onClick={() => handleCopyMessage(replyText(message.content))}>
                    <Text className={styles.actionBtnIcon}>📋</Text>
                    <Text className={styles.actionBtnText}>复制</Text>
                  </View>
                  <View className={styles.actionBtn} onClick={() => handleOpenTextSelection(message)}>
                    <Text className={styles.actionBtnIcon}>T</Text>
                    <Text className={styles.actionBtnText}>选字</Text>
                  </View>
                  <View
                    className={classnames(styles.actionBtn, messageFeedbacks[message.id] === 'like' && styles.actionBtnActive)}
                    onClick={() => handleFeedback(message.id, 'like')}
                  >
                    <Text className={styles.actionBtnIcon}>👍</Text>
                    <Text className={styles.actionBtnText}>有用</Text>
                  </View>
                  <View
                    className={classnames(styles.actionBtn, messageFeedbacks[message.id] === 'dislike' && styles.actionBtnActive)}
                    onClick={() => handleFeedback(message.id, 'dislike')}
                  >
                    <Text className={styles.actionBtnIcon}>👎</Text>
                    <Text className={styles.actionBtnText}>无用</Text>
                  </View>
                  <View className={styles.actionBtn} onClick={() => handleShare(message)}>
                    <Text className={styles.actionBtnIcon}>↗️</Text>
                    <Text className={styles.actionBtnText}>分享</Text>
                  </View>
                </View>
              )}
              {message === latestMessage && !isSending && !isStreaming && !interviewState?.active &&
                conversationMeta.scenario !== 'emotion' && message.guide?.directions?.slice(0, showAllDirections ? 4 : 2).map(d => (
                <View className={styles.direction} key={d.role}>
                  <Text className={styles.noticeTitle}>{d.role}</Text>
                  {message.guide?.kind === 'explore' && <>
                    <Text className={styles.detail}>{d.daily}</Text>
                    <Text className={styles.detail}>取舍 · {d.tradeoff}</Text>
                  </>}
                  <Text className={styles.detail}>{d.city} · AI {d.family}方向 · 本轮检索前 48 小时内 {d.sample_size} 条详情</Text>
                  <Text className={styles.citation} onClick={() => Taro.setClipboardData({ data: d.reference_url })}>职业参考 · {d.reference}  复制来源</Text>
                  {!!d.terms.length && <Text className={styles.detail}>样本提及 · {d.terms.map(([term,n]) => term + ' ' + n + '次').join('、')}</Text>}
                  {d.samples.map(sample => <Text key={sample.url} className={styles.citation}
                    onClick={() => Taro.setClipboardData({data: sample.url})}>{sample.company} · {sample.title} · {sample.retrieved_at.slice(0,10)}  复制来源</Text>)}
                  {message.guide?.kind === 'coach' && <Text className={styles.detail}>模拟题 · {d.interview[0]}</Text>}
                  {message.guide?.kind === 'growth' && <Text className={styles.detail}>成长练习 · {d.growth.join(' · ')}</Text>}
                  <View className={styles.pills}>
                    <Text className={styles.pill} onClick={() => startConversationalJobSearch(d.role)}>看相关岗位</Text>
                    <Text className={styles.pill} onClick={() => chooseEntry({title: '试一试', scenario: 'general',
                      prompt: '我想做一次' + d.role + '的模拟练习。' + (message.guide?.kind === 'coach' ? d.interview[0] : message.guide?.kind === 'growth' ? d.growth[1] : d.trial) + ' 请先给我情境材料，等我作答再反馈。'})}>试一试</Text>
                  </View>
                </View>
              ))}
              {message === latestMessage && !isSending && !isStreaming && !interviewState?.active &&
                conversationMeta.scenario !== 'emotion' && (message.guide?.directions?.length || 0) > 2 &&
                <Text className={styles.citation} onClick={() => setShowAllDirections(!showAllDirections)}>
                  {showAllDirections ? '收起更多方向' : '再看' + message.guide!.directions.slice(2).map(d => d.family).join('、') + '方向'}
                </Text>}
              {message === latestMessage && suggested.length > 0 && <View className={styles.pills}>
                {suggested.map(action => <Text key={action.title} className={styles.pill} onClick={() => chooseEntry(action)}>{action.title}</Text>)}
              </View>}
              {message.role === 'assistant' && message.quickActions?.length && !isStreaming && (
                <View className={styles.quickActionRow}>
                  {message.quickActions.map((action) => (
                    <View
                      key={`${message.id}-${action.kind}-${action.label}`}
                      className={classnames(styles.quickActionButton, isSending && styles.quickActionButtonDisabled)}
                      onClick={() => handleMessageQuickAction(action)}
                    >
                      <Text className={styles.quickActionText}>{isSending ? '处理中...' : action.label}</Text>
                    </View>
                  ))}
                </View>
              )}
            </View>
          </View>
        ))}

        {conversationMeta.scenario === 'emotion' && supportFeedbackCheckInId && !isStreaming && (
          <View className={styles.supportFeedbackCard}>
            <Text className={styles.supportFeedbackTitle}>刚才有多大程度让你觉得“被理解”？</Text>
            <Text className={styles.supportFeedbackDesc}>只记录这次感受分级，用来调整陪伴方式，不保存新的倾诉正文。</Text>
            <View className={styles.supportFeedbackActions}>
              <View className={styles.supportFeedbackGhost} onClick={() => submitSupportFeedback(false, 1)}><Text>没被理解</Text></View>
              <View className={styles.supportFeedbackGhost} onClick={() => submitSupportFeedback(true, 3)}><Text>有一点</Text></View>
              <View className={styles.supportFeedbackPrimary} onClick={() => submitSupportFeedback(true, 5)}><Text>被理解了</Text></View>
            </View>
          </View>
        )}

        {interviewState?.active && interviewState.sessionId && !isStreaming && (
          <View className={styles.supportFeedbackCard}>
            <Text className={styles.supportFeedbackTitle}>这一题卡住了？</Text>
            <Text className={styles.supportFeedbackDesc}>只给三步思考骨架，不代答，也不会消耗或跳过当前题。</Text>
            <View className={styles.supportFeedbackActions}>
              <View className={styles.supportFeedbackGhost} onClick={requestInterviewRescue}><Text>给我一个救场框架</Text></View>
            </View>
          </View>
        )}

        {/* 识别到求职状态时只给轻量 inline 确认，不再悬浮挡住输入区 */}
        {pendingJobEvent && (
          <View className={styles.inlineConfirmCard}>
            <View className={styles.confirmMain}>
              <Text className={styles.confirmTitle}>顺手记到求职进度？</Text>
              <Text className={styles.confirmDesc}>{pendingJobEvent.company} · {pendingJobEvent.position} · {pendingJobEvent.statusLabel}</Text>
            </View>
            <View className={styles.confirmActions}>
              <View className={styles.confirmGhost} onClick={dismissPendingJobEvent}><Text>忽略</Text></View>
              <View className={styles.confirmPrimary} onClick={confirmPendingJobEvent}><Text>记录</Text></View>
            </View>
          </View>
        )}

        {/* 职位搜索结果 - 情绪场景下不显示 */}
        {showJobResults && (
          <View className={styles.messageRow}>
            <View className={classnames(styles.avatar, styles.avatarAssistant)}>
              <Text>P</Text>
            </View>
            <View className={styles.recCardWrap}>
              <Text className={styles.recLabel}>🔍 找到 {jobSearchResults.length} 个相关岗位</Text>
              {jobSearchResults.slice(0, expandedJobs ? jobSearchResults.length : 3).map((job, idx) => (
                <View key={idx} className={styles.jobCard}>
                  <View className={styles.jobCardHeader}>
                    <Text className={styles.jobTitle}>{job.title}</Text>
                    {job.salary && <Text className={styles.jobSalary}>{job.salary}</Text>}
                  </View>
                  <Text className={styles.jobCompany}>{job.company} · {job.location}</Text>
                  <Text className={styles.jobSummary}>{job.summary}</Text>
                  {job.assessment && <>
                    <Text className={styles.detail}>{job.assessment.evidence_links.length ? '经历也提到了 ' + job.assessment.evidence_links.map(x => x.term).join('、') : '还没有直接重合的经历证据'}</Text>
                    {!!job.assessment.missing.length && <Text className={styles.detail}>待补证据 · {job.assessment.missing.join('、')}</Text>}
                    <Text className={styles.detail}>{job.assessment.conflicts[0] || job.assessment.check[0] || job.assessment.exercise}</Text>
                  </>}
                  <Text className={styles.citation} onClick={() => saveSearchedJob(job, true)}>收藏并进入岗位辅导 →</Text>
                  <View className={styles.jobCardFooter}>
                    <Text className={styles.jobSource}>{job.source} · 待核实</Text>
                    <View
                      className={styles.jobActionButton}
                      onClick={() => Taro.navigateTo({ url: `/pages/webview/index?url=${encodeURIComponent(job.url || '')}` })}
                    >
                      <Text className={styles.jobActionText}>打开来源</Text>
                    </View>
                    <View className={styles.jobActionButton} onClick={() => saveSearchedJob(job)}>
                      <Text className={styles.jobActionText}>收藏</Text>
                    </View>
                    <View
                      className={styles.jobActionButton}
                      onClick={() => {
                        const jdContent = `${job.title} - ${job.company}\n地点: ${job.location}\n${job.summary}`
                        jdAnalyze([jdContent, job.jd_description, job.requirements].filter(Boolean).join("\n"))
                      }}
                    >
                      <Text className={styles.jobActionText}>解读 JD</Text>
                    </View>
                  </View>
                </View>
              ))}
              {jobSearchResults.length > 3 && <Text className={styles.citation} onClick={() => setExpandedJobs(!expandedJobs)}>{expandedJobs ? '收起' : '展开其余 ' + (jobSearchResults.length - 3) + ' 个岗位'}</Text>}
              <Text className={styles.citation} onClick={() => Taro.navigateTo({url: '/pages/job-search/index?q=' + encodeURIComponent(jobSearchResults[0].query || jobSearchResults[0].title)})}>更多岗位与筛选 →</Text>
            </View>
          </View>
        )}

        {/* 推荐卡片 — 只在前 3 轮对话展示，避免反复打扰 */}
        {!isStreaming && recommendations.length > 0 && messages.length <= 4 && (
          <View className={styles.messageRow}>
            <View className={classnames(styles.avatar, styles.avatarAssistant)}>
              <Text>P</Text>
            </View>
            <View className={styles.recCardWrap}>
              <Text className={styles.recLabel}>相关推荐</Text>
              {recommendations.map((rec, idx) => (
                <View key={idx} className={styles.recCard} onClick={rec.action}>
                  <Text className={styles.recIcon}>{rec.icon}</Text>
                  <View className={styles.recBody}>
                    <Text className={styles.recTitle}>{rec.title}</Text>
                    <Text className={styles.recSubtitle}>{rec.subtitle}</Text>
                  </View>
                  <Text className={styles.recArrow}>›</Text>
                </View>
              ))}
            </View>
          </View>
        )}

        {isSending && pendingReplyHere && chatPhase !== 'running' && !streamingContent && (
          <Text className={styles.chatDeliveryStatus}>
            {chatPhase === 'preparing' ? '正在连接，尚未发送'
              : chatPhase === 'submitting' ? '正在发送，等待确认'
              : chatPhase === 'queued' ? '已送达，等待回复'
              : '正在处理…'}
          </Text>
        )}
        {isSending && pendingReplyHere && chatPhase === 'running' && !streamingContent && (
          <View className={styles.messageRow}>
            <View className={classnames(styles.avatar, styles.avatarAssistant)}>
              <Text>P</Text>
            </View>
            <View className={classnames(styles.messageBubble, styles.bubbleAssistant, styles.thinkingBubble)}>
              <ThinkingIndicator searching={isSearchingJobs} />
            </View>
          </View>
        )}

        {/* 流式输出中 */}
        {isStreaming && streamingContent && (
          <View className={styles.messageRow}>
            <View className={classnames(styles.avatar, styles.avatarAssistant)}>
              <Text>P</Text>
            </View>
            <View className={styles.messageContentWrap}>
              <View className={classnames(styles.messageBubble, styles.bubbleAssistant)}>
                {renderReply(streamingContent, true)}
                <View className={styles.typingIndicator}>
                  <View className={styles.typingDot} />
                  <View className={styles.typingDot} />
                  <View className={styles.typingDot} />
                </View>
              </View>
            </View>
          </View>
        )}

        {/* 底部留白 */}
        <View style={{ height: '20rpx' }} />
      </ScrollView>

      {isRecording && (
        <View className={styles.recordOverlay}>
          <Text className={styles.recordIcon}>🎙️</Text>
          <Text className={styles.recordHint}>{recordHint}</Text>
        </View>
      )}

      {showInterviewInput && (
        <ScrollView className={styles.interviewSetupBar} scrollY>
          <Text className={styles.interviewLabel}>目标岗位</Text>
          <Textarea
            className={styles.jdTextarea}
            value={interviewInput}
            onInput={(event) => setInterviewInput(event.detail.value)}
            placeholder="例如：AI 产品经理 / 大模型算法工程师"
            maxlength={80}
            autoHeight
            showConfirmBar={false}
          />
          <Text className={styles.interviewLabel}>面试任务信息（可选）</Text>
          <Textarea className={styles.interviewTextarea} value={interviewCompany} onInput={(e) => setInterviewCompany(e.detail.value)} placeholder="目标公司" maxlength={60} autoHeight showConfirmBar={false} />
          <Textarea className={styles.interviewTextarea} value={interviewRound} onInput={(e) => setInterviewRound(e.detail.value)} placeholder="轮次，例如业务一面 / HR 面" maxlength={40} autoHeight showConfirmBar={false} />
          <Textarea className={styles.interviewTextarea} value={interviewDate} onInput={(e) => setInterviewDate(e.detail.value)} placeholder="日期，例如 8月8日晚上" maxlength={40} autoHeight showConfirmBar={false} />
          <Textarea className={styles.interviewTextarea} value={interviewAnxiety} onInput={(e) => setInterviewAnxiety(e.detail.value)} placeholder="最焦虑或最想补的点" maxlength={100} autoHeight showConfirmBar={false} />
          <Text className={styles.interviewLabel}>今天想怎么练？</Text>
          <View className={styles.durationRow}>
            {([
              ['warmup', '陪我热身'],
              ['real', '真实强度'],
              ['pressure', '压力追问'],
            ] as const).map(([value, label]) => (
              <View
                key={value}
                className={classnames(styles.durationChip, interviewPracticeStyle === value && styles.durationChipActive)}
                onClick={() => setInterviewPracticeStyle(value)}
              >
                <Text>{label}</Text>
              </View>
            ))}
          </View>
          <Text className={styles.interviewLabel}>面试前还有多久？</Text>
          <View className={styles.durationRow}>
            {([5, 10, 20, 30] as const).map((duration) => (
              <View
                key={duration}
                className={classnames(styles.durationChip, interviewDuration === duration && styles.durationChipActive)}
                onClick={() => setInterviewDuration(duration)}
              >
                <Text>{duration} 分钟</Text>
              </View>
            ))}
          </View>
          <Text className={styles.durationHint}>5分钟快速诊断 / 10分钟弱项复练 / 20分钟项目深挖 / 30分钟全真模拟；最后生成六维报告。</Text>
          <View className={styles.interviewButtons}>
            <View className={styles.interviewCancel} onClick={() => setShowInterviewInput(false)}><Text>取消</Text></View>
            <View className={styles.interviewConfirm} onClick={handleStartInterview}><Text>开始练习</Text></View>
          </View>
        </ScrollView>
      )}

      {showJDInput && (
        <View className={styles.jdInputBar}>
          <Text className={styles.interviewLabel}>粘贴岗位描述：</Text>
          <Textarea
            className={styles.jdTextarea}
            value={jdInputText}
            onInput={(e) => setJdInputText(e.detail.value)}
            placeholder="把 JD 内容贴到这里..."
            maxlength={2000}
            autoHeight
            showConfirmBar={false}
          />
          <View className={styles.interviewButtons}>
            <View className={styles.interviewCancel} onClick={() => setShowJDInput(false)}>
              <Text>取消</Text>
            </View>
            <View className={styles.interviewConfirm} onClick={handleJDSubmit}>
              <Text>开始解读</Text>
            </View>
          </View>
        </View>
      )}

      {/* 历史对话弹层 */}
      {showHistory && (
        <View className={styles.historyOverlay} onClick={() => setShowHistory(false)}>
          <View className={styles.historyPanel} onClick={(e) => e.stopPropagation()}>
            <View className={styles.historyHeader}>
              <Text className={styles.historyTitle}>历史对话</Text>
              <View className={styles.historyClose} onClick={() => setShowHistory(false)}>
                <Text>✕</Text>
              </View>
            </View>
            {historyRows.length === 0 ? (
              <View className={styles.historyEmpty}>
                <Text>还没有历史对话</Text>
              </View>
            ) : (
              <View className={styles.historyList}>
                {historyRows.map(({ id, session, draft: localDraft }) => (
                  <View key={id} className={styles.historyItem}>
                    <View
                      id={`chat-history-row-${id}`}
                      className={styles.historyItemMain}
                      onClick={() => handleSwitchConversation(id)}
                    >
                      <Text className={styles.historyItemTitle}>{session?.title || '未发送的会话'}</Text>
                      <Text className={styles.historyItemMeta}>
                        {localDraft && '有草稿 · '}
                        {session?.recovered ? '云端恢复记录 · 旧版未按会话分组，内容可能合并' : session
                          ? `${session.messages.length} 条消息 · ${new Date(session.updatedAt).toLocaleDateString('zh-CN')}`
                          : '仅保存在本机'}
                      </Text>
                    </View>
                    <View
                      className={styles.historyItemDelete}
                      onClick={() => handleDeleteConversation(id)}
                    >
                      <Text>🗑</Text>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </View>
        </View>
      )}

      {showActionMenu && (
        <View className={styles.actionMenuOverlay} onClick={() => setShowActionMenu(false)}>
          <View className={styles.actionMenu}>
            <View className={styles.actionMenuItem} onClick={() => { setShowActionMenu(false); openEvidenceBuilder(true, 'attachment_menu'); }}>
              <Text className={styles.actionMenuIcon}>✦</Text>
              <Text className={styles.actionMenuText}>口述经历 / 帮我找方向</Text>
            </View>
            <View className={styles.actionMenuDivider} />
            <View className={styles.actionMenuItem} onClick={handleImageSend}>
              <Text className={styles.actionMenuIcon}>🖼</Text>
              <Text className={styles.actionMenuText}>发送图片</Text>
            </View>
            <View className={styles.actionMenuDivider} />
            <View className={styles.actionMenuItem} onClick={handleResumeUpload}>
              <Text className={styles.actionMenuIcon}>📄</Text>
              <Text className={styles.actionMenuText}>上传简历（PDF / DOCX）</Text>
            </View>
            <View className={styles.actionMenuDivider} />
            <View className={styles.actionMenuItem} onClick={() => { setShowActionMenu(false); setShowJDInput(true); }}>
              <Text className={styles.actionMenuIcon}>📝</Text>
              <Text className={styles.actionMenuText}>粘贴 JD</Text>
            </View>
          </View>
        </View>
      )}

      {/* 分享菜单 */}
      {showShareMenu && shareTargetMessage && (
        <View className={styles.actionMenuOverlay} onClick={() => setShowShareMenu(false)}>
          <View className={styles.actionMenu}>
            <View className={styles.actionMenuItem} onClick={handleCopySharedMessage}>
              <Text className={styles.actionMenuIcon}>🔗</Text>
              <Text className={styles.actionMenuText}>复制内容</Text>
            </View>
            <View className={styles.actionMenuDivider} />
            <Button
              className={classnames(styles.actionMenuItem, styles.actionMenuShareButton)}
              openType="share"
              onClick={() => setShowShareMenu(false)}
            >
              <Text className={styles.actionMenuIcon}>💬</Text>
              <Text className={styles.actionMenuText}>转发给好友</Text>
            </Button>
          </View>
        </View>
      )}

      {messageActionTarget && (
        <View className={styles.actionMenuOverlay} onClick={() => setMessageActionTarget(null)}>
          <View className={styles.messageActionSheet} onClick={(event) => event.stopPropagation()}>
            <Text className={styles.messageActionTitle}>{messageActionTarget.role === 'user' ? '消息操作' : '回答操作'}</Text>
            <View className={styles.messageActionGrid}>
              <View className={styles.messageActionItem} onClick={() => { handleCopyMessage(messageActionTarget.content); setMessageActionTarget(null) }}>
                <Text className={styles.messageActionIcon}>⧉</Text><Text>复制</Text>
              </View>
              {messageActionTarget.role === 'user' ? (
                <View className={styles.messageActionItem} onClick={() => handleEditUserMessage(messageActionTarget)}>
                  <Text className={styles.messageActionIcon}>✎</Text><Text>编辑并重发</Text>
                </View>
              ) : <View className={styles.messageActionItem} onClick={() => handleOpenTextSelection(messageActionTarget)}>
                <Text className={styles.messageActionIcon}>T</Text><Text>选择文本</Text>
              </View>}
              {messageActionTarget.role === 'assistant' && <View className={styles.messageActionItem} onClick={() => handleRegenerate(messageActionTarget)}>
                <Text className={styles.messageActionIcon}>↻</Text><Text>重新生成</Text>
              </View>}
              {messageActionTarget.role === 'assistant' && <View className={styles.messageActionItem} onClick={() => { handleFeedback(messageActionTarget.id, 'like'); setMessageActionTarget(null) }}>
                <Text className={styles.messageActionIcon}>♡</Text><Text>有用</Text>
              </View>}
              {messageActionTarget.role === 'assistant' && <View className={styles.messageActionItem} onClick={() => { handleFeedback(messageActionTarget.id, 'dislike'); setMessageActionTarget(null) }}>
                <Text className={styles.messageActionIcon}>△</Text><Text>无用</Text>
              </View>}
              {messageActionTarget.role === 'assistant' && <View className={styles.messageActionItem} onClick={() => { handleShare(messageActionTarget); setMessageActionTarget(null) }}>
                <Text className={styles.messageActionIcon}>↗</Text><Text>分享</Text>
              </View>}
            </View>
          </View>
        </View>
      )}

      {selectionMessage && (
        <View className={styles.textSelectionOverlay} onClick={() => setSelectionMessage(null)}>
          <View className={styles.textSelectionPanel} onClick={(event) => event.stopPropagation()}>
            <Text className={styles.textSelectionTitle}>选择要复制的文字</Text>
            <Text className={styles.textSelectionHint}>长按正文，拖动选区手柄选择需要的部分。</Text>
            <Textarea
              className={styles.textSelectionArea}
              value={selectionMessage.content}
              focus
              fixed
              maxlength={-1}
              selectionStart={selectionRange.start}
              selectionEnd={selectionRange.end}
              onSelectionChange={(event: any) => setSelectionRange({
                start: event.detail.selectionStart,
                end: event.detail.selectionEnd,
              })}
              showConfirmBar={false}
            />
            <View className={styles.textSelectionButtons}>
              <View className={styles.textSelectionCancel} onClick={() => setSelectionMessage(null)}><Text>取消</Text></View>
              <View className={styles.textSelectionCopy} onClick={handleCopySelection}><Text>复制所选</Text></View>
            </View>
          </View>
        </View>
      )}

      {privacyPromptVisible && (
        <View className={styles.privacyOverlay}>
          <View className={styles.privacyCard}>
            <Text className={styles.privacyTitle}>隐私提示</Text>
            <Text className={styles.privacyDescription}>
              {privacyDescription}
            </Text>
            <View className={styles.privacyActions}>
              <Button className={styles.privacyDecline} onClick={declinePrivacyAuthorization}>拒绝</Button>
              <Button
                id={PRIVACY_AGREE_BUTTON_ID}
                className={styles.privacyAgree}
                openType='agreePrivacyAuthorization'
                onAgreePrivacyAuthorization={agreePrivacyAuthorization}
              >
                同意继续
              </Button>
            </View>
          </View>
        </View>
      )}

      <View className={styles.aiDisclaimer}>
        <Text>内容由 AI 生成，仅供参考</Text>
      </View>

      <View className={styles.footer}>
        {editingMessageId && (
          <View className={styles.draftTools}>
            <Text className={styles.draftCount}>正在编辑上一条消息</Text>
            <View className={styles.selectAllButton} onClick={() => { editingMessageIdRef.current = null; updateDraft(''); syncDraftEditMode(null) }}><Text>取消编辑</Text></View>
            <Text className={styles.draftCount}>{draft.length}/6000</Text>
          </View>
        )}
        <View className={styles.inputWrap}>
          <View id='chat-tools' className={styles.attachButton} onClick={() => setShowActionMenu(true)}>
            <Text>+</Text>
          </View>
          <View className={styles.textarea}>
            <pinco-chat-editor
              id='chat-editor-host'
              command={editorCommand}
              onDraftedit={(event) => syncComposerFinalValue(event, true)}
              onDraftfinal={(event) => { syncComposerFinalValue(event); usePincoStore.getState().flushComposerDrafts() }}
              onDraftselection={(event) => syncComposerFinalValue(event)}
              onDraftconfirm={(event) => handleSend(event)}
            />
          </View>
          <View className={classnames(styles.composerAction, voiceAsrReady && styles.composerActionWithVoice)}>
            {voiceAsrReady && (
              <Button
                className={classnames(styles.voiceButton, isRecording && styles.voiceButtonActive)}
                ariaRole='button'
                ariaLabel={isRecording ? '正在录音，再点一次发送' : '录音'}
                onClick={() => handleVoiceClick('composer')}
              >
                <Text className={styles.voiceAccessibleLabel}>{isRecording ? '正在录音，再点一次发送' : '录音'}</Text>
                {isRecording ? (
                  <View className={styles.recordingIndicator}>
                    <View className={styles.recordingWave} />
                    <View className={styles.recordingWave} style={{ animationDelay: '0.1s' }} />
                    <View className={styles.recordingWave} style={{ animationDelay: '0.2s' }} />
                  </View>
                ) : (
                  <View className={styles.micIcon}>
                    <View className={styles.micBody} />
                    <View className={styles.micStem} />
                    <View className={styles.micBase} />
                  </View>
                )}
              </Button>
            )}
            <Button
              id='chat-send'
              className={classnames(
                styles.sendButton,
                !draft.trim() && styles.sendButtonIdle,
                isSending && styles.sendButtonDisabled
              )}
              ariaRole='button'
              ariaLabel={isSending ? '等待处理当前消息' : '发送消息'}
              disabled={!draft.trim() || isSending}
              onClick={() => handleSend()}
            >
              <Text>发送</Text>
            </Button>
          </View>
        </View>
      </View>
    </View>
  )
}

export default ConversationPage
