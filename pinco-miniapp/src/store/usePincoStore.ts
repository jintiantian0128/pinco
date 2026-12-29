import { create } from 'zustand'
import Taro from '@tarojs/taro'
import {
  BookingItem,
  CareerReminder,
  ConversationScenario,
  ConversationSession,
  InterviewState,
  JobProgressItem,
  JobStatus,
  JobSearchResult,
  PendingJobEvent,
  MessageItem,
  MiniappReadiness,
  MiniappRuntimeInfo,
  PincoNotification,
  ServiceHealth,
  ServiceTimelineItem,
  SupportFollowUp,
  TodayTask,
  TodayTaskSource,
  TriageStage,
  UserMembership,
  UserProfile,
  WorkspaceJob,
} from '@/types/pinco'
import { bootstrapMiniapp, createBooking, searchJobsByPlatform as apiSearchJobs, fetchMembershipStatus as apiFetchMembershipStatus } from '@/services/pinco'
import { buildConversationTitle } from '@/utils/format'
import { getBootstrapPayload } from '@/utils/session'
import { getMiniappRuntimeInfo } from '@/utils/wechat'
import {
  apiRequest,
  apiUploadFile,
  setApiSessionRecoveryHandler,
  setApiSessionToken,
} from '@/services/api'
import { trackProductEvent } from '@/services/analytics'

declare const wx: any

const INTERNAL_NEXT_ACTION_LABELS: Record<string, string> = {
  ask_user_to_choose_direction: '先选一个想优先解决的方向，也可以直接描述你的经历。',
  ask_user_for_target_role: '补充你想优先考虑的岗位方向。',
  ask_user_for_resume: '补充一段项目经历，或上传已有简历。',
  search_jobs: '确认岗位和城市后，我会继续检索带来源的岗位。',
}

const normalizeAgentNextAction = (value: unknown) => {
  const action = String(value || '').trim().slice(0, 200)
  if (!action) return ''
  if (INTERNAL_NEXT_ACTION_LABELS[action]) return INTERNAL_NEXT_ACTION_LABELS[action]
  if (/^[a-z][a-z0-9_]{2,}$/.test(action)) return ''
  if (/<profile_update|next_action|tool_call|function_call/i.test(action)) return ''
  return action
}

interface ConversationMeta {
  title: string
  subtitle: string
  scenario: ConversationScenario
}

interface ChatSubmitOptions {
  replaceFromMessageId?: string
  retryUserMessageId?: string
  requestId?: string
  onAccepted?: () => void
}

interface ComposerDraft {
  value: string
  editingMessageId: string | null
  updatedAt: number
}

type ChatPhase = 'idle' | 'preparing' | 'submitting' | 'queued' | 'running'

interface PincoState {
  userProfile: UserProfile | null
  wechatReady: boolean
  launchScene: string
  miniappReadiness: MiniappReadiness | null
  runtimeInfo: MiniappRuntimeInfo
  messages: MessageItem[]
  bookings: BookingItem[]
  notifications: PincoNotification[]
  serviceTimeline: ServiceTimelineItem[]
  conversationMeta: ConversationMeta
  conversationId: string
  chatConversationId: string | null
  chatPhase: ChatPhase
  serviceHealth: ServiceHealth
  isSending: boolean
  isStreaming: boolean
  streamingContent: string
  interviewState: InterviewState | null
  jobProgress: JobProgressItem[]
  careerReminders: CareerReminder[]
  pendingJobEvent: PendingJobEvent | null
  todayTasks: TodayTask[]
  jobSearchResults: JobSearchResult[]
  membership: UserMembership | null
  supportDueFollowUps: SupportFollowUp[]
  supportFeedbackCheckInId: string | null
  searchJobs: (query: string, city?: string) => Promise<{ ok: boolean; errorMessage?: string }>
  checkInEmotion: (intensity: 1 | 2 | 3 | 4 | 5, eventType?: string, note?: string) => Promise<any>
  submitSupportFeedback: (helpful: boolean, understoodScore: 1 | 2 | 3 | 4 | 5) => Promise<void>
  respondSupportFollowUp: (checkInId: string, intensity: 1 | 2 | 3 | 4 | 5, microActionCompleted: boolean) => Promise<void>
  loadMembership: () => Promise<void>
  bootstrap: () => Promise<void>
  refreshServiceHealth: () => Promise<void>
  recoverPendingChat: () => Promise<void>
  setLaunchScene: (scene: string) => void
  openConversation: (scenario?: ConversationScenario, subtitle?: string) => void
  sendMessage: (content: string, type?: MessageItem['type'], media?: Pick<MessageItem, 'mediaUrl' | 'fileName' | 'duration'>, options?: ChatSubmitOptions) => Promise<void>
  editAndResendMessage: (messageId: string, content: string, onAccepted?: () => void) => Promise<void>
  regenerateMessage: (messageId: string) => Promise<void>
  seedConversation: (scenario: ConversationScenario, prompt: string, subtitle?: string) => Promise<void>
  startInterview: (
    position: string,
    durationMinutes?: 5 | 10 | 20 | 30,
    setup?: { company?: string; interviewRound?: string; interviewDate?: string; anxietyFocus?: string; practiceStyle?: 'warmup' | 'real' | 'pressure'; jobId?: string; sourcePostId?: string; jdText?: string }
  ) => Promise<void>
  requestInterviewRescue: () => Promise<void>
  endInterview: () => void
  resumeUpload: (filePath: string, fileName: string) => Promise<void>
  jdAnalyze: (jdText: string) => Promise<void>
  confirmPendingJobEvent: () => Promise<void>
  dismissPendingJobEvent: () => void
  bindLatestMaterialToJob: (jobId: string, material: keyof JobProgressItem['materials']) => void
  updateJobStatus: (jobId: string, status: JobStatus) => Promise<void>
  refreshCareerReminders: () => Promise<void>
  createCareerReminder: (jobId: string, dueAt: string, note?: string) => Promise<void>
  updateCareerReminderStatus: (reminderId: string, status: 'completed' | 'dismissed') => Promise<void>
  createBookingOrder: (payload: { expert_id: string; expert_name: string; topic: string; slot: string; desc: string; consultation_type: 'chat' | 'phone'; contact_wechat?: string; share_contact_with_expert?: boolean; job_id?: string; share_context_with_expert?: boolean }) => Promise<void>
  cancelBookingOrder: (bookingId: string) => Promise<void>
  refreshBookings: () => Promise<void>
  loadMessages: () => void
  saveMessages: () => void
  clearMessages: () => Promise<void>
  loadTodayTasks: () => void
  saveTodayTasks: () => void
  toggleTodayTask: (id: string) => void
  buildTaskCompletionPrompt: (task: TodayTask) => string
  clearDoneTasks: () => void
  generateTasksFromTriage: (stage: TriageStage, role: string, time: string, materials: string[], anxiety: string) => TodayTask[]
  addTodayTasks: (tasks: TodayTask[]) => void
  conversationHistory: ConversationSession[]
  composerDrafts: Record<string, ComposerDraft>
  setComposerDraft: (sessionId: string, value: string, editingMessageId: string | null) => void
  flushComposerDrafts: () => boolean
  clearComposerDrafts: () => void
  createNewConversation: () => void
  switchToConversation: (sessionId: string) => void
  deleteConversation: (sessionId: string) => void
  loadConversationHistory: () => Promise<void>
}

const STORAGE_KEY = 'pinco_messages_v2'
const JOB_STORAGE_KEY = 'pinco_job_progress_v1'
const TASKS_STORAGE_KEY = 'pinco_today_tasks_v1'
const HISTORY_STORAGE_KEY = 'pinco_conversation_history_v1'
const COMPOSER_DRAFTS_KEY = 'pinco_composer_drafts_v1'
const CURRENT_CONVERSATION_ID_KEY = 'pinco_current_conversation_id_v1'
const PENDING_CHAT_KEY = 'pinco_pending_chat_v1'

interface PendingChatRecord {
  requestId: string
  userMessageId: string
  conversationId?: string // Older app versions did not persist the session ID.
  scenario: ConversationScenario
  replaceFromMessageId?: string
  interviewMode?: boolean
  interviewRound?: number
  interviewPosition?: string
  taskId?: string
  startedAt: number
}

type ChatRun = { conversationId: string; allowNavigation: boolean }
type GetPincoState = () => PincoState
type SetPincoState = (patch: Partial<PincoState>) => void
let activeChatRun: ChatRun | null = null

const readPendingChat = (): PendingChatRecord | null => {
  try {
    const raw = Taro.getStorageSync(PENDING_CHAT_KEY)
    if (!raw) return null
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (value?.requestId && value?.userMessageId) return value as PendingChatRecord
  } catch (error) {
    console.warn('[Store] read pending chat recovery record failed', error)
  }
  return null
}

const writePendingChat = (record: PendingChatRecord | null, required = false) => {
  try {
    if (record) Taro.setStorageSync(PENDING_CHAT_KEY, JSON.stringify(record))
    else Taro.removeStorageSync(PENDING_CHAT_KEY)
  } catch (error) {
    if (required) throw error
    console.warn('[Store] save pending chat recovery record failed', error)
  }
}

const newConversationId = () => `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const requestChatTaskState = async (path: string, method: 'GET' | 'POST', data?: any, startedAt = Date.now()): Promise<any> => {
  let attempt = 0
  while (true) {
    try {
      return await apiRequest<any>(path, method, data, { requireCallContainer: true })
    } catch (error: any) {
      const statusCode = Number(error?.statusCode || 0)
      const message = String(error?.message || error?.errMsg || error || '')
      const retryable = statusCode === 429 || statusCode >= 500
        || /timeout|timed out|network|fail|暂时不可用|连接|云托管/i.test(message)
      if (!retryable || Date.now() - startedAt > 180000) throw error
      attempt += 1
      const delay = Math.min(5000, 700 * (2 ** Math.min(attempt - 1, 3)))
      console.warn('[Store] chat task transport retry', { path, attempt, delay, statusCode })
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

const getCurrentConversationId = () => {
  try {
    const saved = Taro.getStorageSync(CURRENT_CONVERSATION_ID_KEY)
    if (saved) return String(saved)
  } catch (e) {
    console.warn('[Store] read current conversation id failed', e)
  }
  const id = newConversationId()
  try { Taro.setStorageSync(CURRENT_CONVERSATION_ID_KEY, id) } catch {}
  return id
}

const setCurrentConversationId = (id = newConversationId()) => {
  try { Taro.setStorageSync(CURRENT_CONVERSATION_ID_KEY, id) } catch (e) {
    console.warn('[Store] save current conversation id failed', e)
  }
  return id
}

const conversationSessionFrom = (
  id: string,
  messages: MessageItem[],
  scenario: ConversationScenario,
  fallbackTitle: string,
): ConversationSession | null => {
  const meaningful = messages.filter((message) =>
    (message.role === 'user' || message.role === 'assistant')
    && message.id !== 'welcome'
    && !message.transient
    && Boolean(message.content?.trim()),
  )
  if (meaningful.length === 0) return null
  const firstUser = meaningful.find((message) => message.role === 'user')
  const title = firstUser?.content || fallbackTitle || 'Pinco 对话'
  return {
    id,
    title: title.slice(0, 20) + (title.length > 20 ? '…' : ''),
    scenario,
    messages: [...messages],
    createdAt: messages.find((message) => message.id !== 'welcome')?.createdAt || Date.now(),
    updatedAt: Date.now(),
  }
}

const mergeMessages = (local: MessageItem[], remote: MessageItem[]): MessageItem[] => {
  const merged = new Map<string, MessageItem>()
  // Transient failure bubbles are UI-only. Older builds may already have
  // persisted them, so filter both sources while migrating local history.
  for (const message of [...remote, ...local].filter((item) => !item.transient)) {
    const fallbackKey = `${message.role}:${message.createdAt}:${message.content}`
    merged.set(message.id || fallbackKey, message)
  }
  return [...merged.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-200)
}

const readStoredMessages = (key: string): unknown => {
  try {
    const saved = Taro.getStorageSync(key)
    return typeof saved === 'string' ? JSON.parse(saved) : saved
  } catch { return undefined }
}

const readStoredHistory = (): ConversationSession[] => {
  const saved = readStoredMessages(HISTORY_STORAGE_KEY)
  return Array.isArray(saved) ? saved : []
}

const readComposerDrafts = (): Record<string, ComposerDraft> => {
  const saved = readStoredMessages(COMPOSER_DRAFTS_KEY)
  if (!Array.isArray(saved)) return {}
  return Object.fromEntries(saved.flatMap((entry) => {
    if (!Array.isArray(entry)) return []
    const [id, draft] = entry
    if (typeof id !== 'string' || !id || !draft || typeof draft.value !== 'string'
      || !draft.value.length || draft.value.length > 6000 || !Number.isFinite(draft.updatedAt)) return []
    return [[id, {
      value: draft.value,
      editingMessageId: typeof draft.editingMessageId === 'string' ? draft.editingMessageId : null,
      updatedAt: draft.updatedAt,
    }]]
  }))
}

let composerDraftWrite: ReturnType<typeof setTimeout> | undefined
let composerDraftsDirty = false

const saveStoredHistory = (sessions: ConversationSession[]) => {
  Taro.setStorageSync(HISTORY_STORAGE_KEY, JSON.stringify(sessions.map((session) => ({
    ...session, messages: session.messages.filter((message) => !message.transient),
  }))))
}

const syncConversationQueue = new Map<string, Promise<void>>()
const blockedConversationSync = new Set<string>()
const accountsClearingConversations = new Set<string>()
const syncConversation = (userId: string | undefined, session: ConversationSession) => {
  if (!userId) return
  const key = `${userId}:${session.id}`
  const blocked = () => blockedConversationSync.has(key) || accountsClearingConversations.has(userId)
  if (blocked()) return
  // Do not let a slower, older snapshot overwrite a newer reply on the server.
  const previous = syncConversationQueue.get(key) || Promise.resolve()
  const sync = previous.then(() => blocked() ? undefined : apiRequest('/api/v1/conversations/sync', 'POST', { user_id: userId, session }))
    .then(() => undefined)
    .catch((error) => console.warn('[Store] cloud conversation sync failed; local copy retained', error))
    .finally(() => { if (syncConversationQueue.get(key) === sync) syncConversationQueue.delete(key) })
  syncConversationQueue.set(key, sync)
}

const archiveCurrentConversation = (get: GetPincoState, set: SetPincoState) => {
  const state = get()
  const session = conversationSessionFrom(
    state.conversationId, state.messages, state.conversationMeta.scenario, state.conversationMeta.title,
  )
  if (!session) return
  const history = new Map([...readStoredHistory(), ...state.conversationHistory].map((item) => [item.id, item]))
  history.delete(session.id)
  const next = [session, ...history.values()].slice(0, 50)
  set({ conversationHistory: next })
  try { saveStoredHistory(next) }
  catch (error) { console.error('[Store] save conversation history failed', error) }
  syncConversation(state.userProfile?.user_id, session)
}

const beginChatRun = (get: GetPincoState, set: SetPincoState, conversationId: string, allowNavigation = true) => {
  if (activeChatRun || get().isSending) return null
  const run = { conversationId, allowNavigation }
  activeChatRun = run
  set({ isSending: true, isStreaming: true, streamingContent: '', chatConversationId: conversationId, chatPhase: 'preparing' })
  return run
}

const finishChatRun = (set: SetPincoState, run: ChatRun) => {
  if (activeChatRun !== run) return
  activeChatRun = null
  set({ isSending: false, isStreaming: false, streamingContent: '', chatConversationId: null, chatPhase: 'idle' })
}

const getTurnMessages = (state: PincoState, conversationId: string) => {
  if (state.conversationId === conversationId) return state.messages
  return (state.conversationHistory.find((item) => item.id === conversationId)
    || readStoredHistory().find((item) => item.id === conversationId))?.messages || []
}

const writeChatReply = (get: GetPincoState, set: SetPincoState, turn: PendingChatRecord, reply: MessageItem) => {
  const conversationId = turn.conversationId
  if (!conversationId) return false
  const state = get()
  const messages = getTurnMessages(state, conversationId).filter((item) => item.id !== reply.id)
  const index = messages.findIndex((item) => item.id === turn.userMessageId)
  if (index < 0) return false // The original conversation was deleted, not moved.
  messages.splice(index + 1, 0, reply)
  if (conversationId === state.conversationId) {
    set({ messages })
    get().saveMessages()
  } else {
    const previous = state.conversationHistory.find((item) => item.id === conversationId)
      || readStoredHistory().find((item) => item.id === conversationId)
    if (!previous) return false
    const session = { ...previous, messages, updatedAt: Date.now() }
    const history = new Map([...readStoredHistory(), ...state.conversationHistory].map((item) => [item.id, item]))
    const next = [session, ...[...history.values()].filter((item) => item.id !== session.id)].slice(0, 50)
    if (!reply.transient) saveStoredHistory(next)
    set({ conversationHistory: next })
    if (!reply.transient) syncConversation(state.userProfile?.user_id, session)
  }
  return true
}

const pollChatReply = async (get: GetPincoState, set: SetPincoState, turn: PendingChatRecord, messages: MessageItem[], onReceipt: () => void) => {
  const userId = get().userProfile?.user_id
  if (!userId) throw new Error('SESSION_REQUIRED: 尚未连接会话服务')
  const payload = {
    user_id: userId,
    scenario: turn.scenario,
    request_id: turn.requestId,
    replace_from_message_id: turn.replaceFromMessageId,
    ...(turn.interviewMode ? { interview_mode: true, interview_round: turn.interviewRound, interview_position: turn.interviewPosition } : {}),
    messages: messages.filter((item) => !item.transient && (item.role === 'user' || item.role === 'assistant'))
      .map(({ id, role, content }) => ({ id, role, content })),
  }
  const taskStartedAt = Date.now()
  const taskPath = (id: string) => `/api/v1/chat/tasks/${encodeURIComponent(id)}?user_id=${encodeURIComponent(userId)}`
  set({ chatPhase: turn.taskId ? 'queued' : 'submitting' })
  let taskState = turn.taskId
    ? await requestChatTaskState(taskPath(turn.taskId), 'GET', undefined, taskStartedAt)
    : await requestChatTaskState('/api/v1/chat/tasks', 'POST', payload, taskStartedAt)
  if (taskState?.task_id) {
    onReceipt()
    if (taskState.task_id !== turn.taskId) writePendingChat({ ...turn, taskId: String(taskState.task_id) })
  }
  while (taskState?.status === 'queued' || taskState?.status === 'running') {
    if (!taskState.task_id || Date.now() - taskStartedAt > 180000) throw new Error('CHAT_TASK_TIMEOUT: 等待模型回复超时')
    const content = String(taskState.content || '')
    if (taskState.status !== get().chatPhase || content !== get().streamingContent) {
      set({ chatPhase: taskState.status, streamingContent: content })
    }
    await new Promise((resolve) => setTimeout(resolve, 450))
    taskState = await requestChatTaskState(taskPath(taskState.task_id), 'GET', undefined, taskStartedAt)
  }
  if (taskState?.status !== 'completed' || typeof taskState.result?.response !== 'string' || !taskState.result.response.trim()) {
    throw new Error(`${taskState?.error?.code || 'CHAT_TASK_FAILED'}: ${taskState?.error?.message || '本次对话没有完成'}`)
  }
  return taskState.result
}

const runChatReply = async (get: GetPincoState, set: SetPincoState, turn: PendingChatRecord, messages: MessageItem[], recovering = false) => {
  const assistantId = `assistant-${turn.requestId}`
  const origin = messages.find((item) => item.id === turn.userMessageId)
  if (!origin) return
  let acknowledged = Boolean(turn.taskId)
  try {
    const result = await pollChatReply(get, set, turn, messages.slice(0, messages.indexOf(origin) + 1), () => { acknowledged = true })
    writeChatReply(get, set, turn, {
      id: assistantId, role: 'assistant', content: result.response, type: origin.type === 'interview' ? 'interview' : 'text',
      createdAt: Date.now(), agentNextAction: normalizeAgentNextAction(result.agent?.next_action),
      guide: result.agent?.guide, awaitingAnswer: Boolean(result.agent?.clarification_field),
    })
    set({ serviceHealth: { ...get().serviceHealth, online: true, mockMode: false, summary: '模型服务正常' } })
    if (get().conversationId === turn.conversationId) {
      if (Array.isArray(result.search_results)) set({ jobSearchResults: result.search_results })
      const suggestion = result.progress_suggestion
      if (suggestion?.company && suggestion?.position && suggestion?.status in statusLabels) {
        const status = suggestion.status as JobStatus
        set({ pendingJobEvent: { id: `agent-progress-${Date.now()}`, company: suggestion.company,
          position: suggestion.position, status, statusLabel: statusLabels[status],
          date: new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }),
          confidence: 1, rawText: suggestion.prompt || origin.content } })
      }
      if (get().interviewState?.active && (get().interviewState?.round || 0) >= 5) set({ interviewState: null })
    }
    trackProductEvent(recovering ? 'chat.send.recovered' : 'chat.send.succeeded', get().userProfile?.user_id, { scenario: turn.scenario, mode: 'call_container_polling' })
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error)
    const statusCode = Number((error as { statusCode?: number })?.statusCode || 0)
    const rejected = statusCode >= 400 && statusCode < 500 && ![408, 429].includes(statusCode)
    const reason = !acknowledged ? (rejected ? '服务端未接受这条消息。' : '暂未确认这条消息是否送达。')
      : /SESSION_REQUIRED|用户会话已过期/i.test(detail) ? '登录状态未能恢复。'
      : /LLM_AUTH_FAILED|LLM_INSUFFICIENT_BALANCE|余额不足/i.test(detail) ? '模型服务配置或余额异常。'
      : /429|rate limit|quota|限流|额度/i.test(detail) ? '模型请求暂时受到限流。'
      : '这次回复没有及时返回。'
    const partial = get().streamingContent
    writeChatReply(get, set, turn, {
      id: assistantId, role: 'assistant', type: 'text', createdAt: Date.now(), transient: true,
      content: `${partial ? `${partial}\n\n（回复未完成）\n\n` : ''}${reason}你的原消息已保留，可点击“重试上一问”。`,
      quickActions: [{ kind: 'retry_chat', label: '重试上一问', prompt: origin.content, requestId: turn.requestId,
        replaceFromMessageId: turn.replaceFromMessageId, retryUserMessageId: origin.id }],
    })
    trackProductEvent('chat.send.failed', get().userProfile?.user_id, { scenario: turn.scenario })
  } finally {
    if (readPendingChat()?.requestId === turn.requestId) writePendingChat(null)
  }
}

const statusLabels: Record<JobStatus, string> = {
  saved: '已收藏',
  applied: '已投递',
  written: '笔试中',
  interview1: '一面',
  interview2: '二面',
  hr: 'HR 面',
  offer: 'Offer',
  rejected: '已挂'
}

const statusNextActions: Record<JobStatus, string> = {
  saved: '补全 JD 和真实证据，再决定是否投递',
  applied: '3-5 天未回复可准备跟进话术',
  written: '先整理题型和截止时间',
  interview1: '建议做一轮岗位模拟面试',
  interview2: '复盘一面问题，补齐岗位案例',
  hr: '准备薪资锚点和到岗时间',
  offer: '对比薪资、成长和团队风险',
  rejected: '沉淀复盘，提炼下一轮改法'
}

const saveJobProgress = (items: JobProgressItem[]) => {
  try {
    Taro.setStorageSync(JOB_STORAGE_KEY, JSON.stringify(items))
  } catch (e) {
    console.error('[Store] save job progress failed', e)
  }
}

const loadJobProgressFromStorage = (): JobProgressItem[] => {
  try {
    const raw = Taro.getStorageSync(JOB_STORAGE_KEY)
    if (raw) return JSON.parse(raw) as JobProgressItem[]
  } catch (e) {
    console.error('[Store] load job progress failed', e)
  }
  return []
}

const workspaceJobsToProgress = (jobs: WorkspaceJob[] = []): JobProgressItem[] => jobs.map((job) => {
  const status = (job.status in statusLabels ? job.status : 'saved') as JobStatus
  return {
    id: job.id,
    company: job.company,
    position: job.title,
    status,
    statusLabel: statusLabels[status],
    date: (job.updated_at || job.created_at || '').slice(5, 10) || '云端',
    nextAction: statusNextActions[status],
    source: job.source === 'manual' ? 'manual' : 'ai',
    materials: {
      resumeBound: Boolean(job.materials?.resume_bullets?.length),
      jdBound: Boolean(job.jd_text),
      reviewBound: Boolean(job.materials?.interview_stories?.length),
    },
    updatedAt: Date.parse(job.updated_at || job.created_at) || Date.now(),
  }
})

const defaultRuntimeInfo: MiniappRuntimeInfo = getMiniappRuntimeInfo(false)

const defaultHealth: ServiceHealth = {
  online: false,
  model: 'claude-sonnet-4-20250514',
  provider: 'backend',
  mockMode: false,
  summary: '正在检查服务状态...'
}

const welcomeMessage: MessageItem = {
  id: 'welcome',
  role: 'assistant',
  content: '嗨！我是 Pinco，你的温柔学姐。👋\n\n职场前五年是生存到突破的关键期。今天遇到了什么难题？\n\n你可以直接打字问我，或者点击下方卡片快速开始 👇',
  type: 'text',
  createdAt: Date.now(),
}

let bootstrapPromise: Promise<void> | null = null

// Booking and notification reads advance independently. A completed mutation
// is authoritative over any list request started before or during that action.
const newBookingSync = (userId: string) => ({ userId, issued: 0, applied: 0, noticeIssued: 0, noticeApplied: 0, mutations: 0 })
let bookingSync = newBookingSync('')
const bookingSyncFor = (userId: string) => {
  if (bookingSync.userId !== userId) bookingSync = newBookingSync(userId)
  return bookingSync
}
const beginBookingMutation = (sync: typeof bookingSync) => {
  sync.mutations += 1
  sync.applied = ++sync.issued
}
const endBookingMutation = (sync: typeof bookingSync) => {
  sync.mutations -= 1
  sync.applied = ++sync.issued
}

export const usePincoStore = create<PincoState>((set, get) => ({
  userProfile: null,
  wechatReady: false,
  launchScene: '',
  miniappReadiness: null,
  runtimeInfo: defaultRuntimeInfo,
  messages: [welcomeMessage],
  conversationId: getCurrentConversationId(),
  chatConversationId: null,
  chatPhase: 'idle',
  bookings: [],
  notifications: [],
  serviceTimeline: [],
  conversationMeta: {
    title: '专属会话',
    subtitle: '把问题交给学姐一起拆',
    scenario: 'general'
  },
  serviceHealth: defaultHealth,
  isSending: false,
  isStreaming: false,
  streamingContent: '',
  interviewState: null,
  jobProgress: [],
  careerReminders: [],
  pendingJobEvent: null,
  todayTasks: [],
  jobSearchResults: [],
  membership: null,
  supportDueFollowUps: [],
  supportFeedbackCheckInId: null,
  conversationHistory: [],
  composerDrafts: readComposerDrafts(),

  setComposerDraft: (sessionId, value, editingMessageId) => {
    if (!sessionId) return
    const drafts = get().composerDrafts
    const previous = drafts[sessionId]
    const bounded = value.length > 6000 ? value.slice(0, 6000).replace(/[\uD800-\uDBFF]$/, '') : value
    if (bounded ? previous?.value === bounded && previous.editingMessageId === editingMessageId : !previous) return
    const next = { ...drafts }
    if (bounded) next[sessionId] = { value: bounded, editingMessageId, updatedAt: Date.now() }
    else delete next[sessionId]
    composerDraftsDirty = true
    set({ composerDrafts: next })
    if (!composerDraftWrite) composerDraftWrite = setTimeout(() => get().flushComposerDrafts(), 300)
  },

  flushComposerDrafts: () => {
    if (composerDraftWrite) clearTimeout(composerDraftWrite)
    composerDraftWrite = undefined
    if (!composerDraftsDirty) return true
    try {
      const entries = Object.entries(get().composerDrafts)
      if (entries.length) Taro.setStorageSync(COMPOSER_DRAFTS_KEY, JSON.stringify(entries))
      else Taro.removeStorageSync(COMPOSER_DRAFTS_KEY)
      composerDraftsDirty = false
      return true
    } catch {
      // Keep the in-memory draft editable if device storage is unavailable.
      return false
    }
  },

  clearComposerDrafts: () => {
    composerDraftsDirty = true
    set({ composerDrafts: {} })
    get().flushComposerDrafts()
  },

  loadMessages: () => {
    try {
      const raw = Taro.getStorageSync(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as MessageItem[]
        if (parsed.length > 0) {
          set({ messages: parsed })
          return
        }
      }
    } catch (e) {
      console.error('[Store] load messages failed', e)
    }
    set({ messages: [welcomeMessage] })
  },

  saveMessages: () => {
    try {
      const state = get()
      Taro.setStorageSync(STORAGE_KEY, JSON.stringify(state.messages.filter((message) => !message.transient)))
      const userId = state.userProfile?.user_id
      const session = conversationSessionFrom(
        state.conversationId, state.messages, state.conversationMeta.scenario, state.conversationMeta.title,
      )
      if (session) syncConversation(userId, session)
    } catch (e) {
      console.error('[Store] save messages failed', e)
    }
  },

  clearMessages: async () => {
    if (get().isSending) throw new Error('正在处理一条消息，请结束后再清空对话')
    const userId = get().userProfile?.user_id
    if (!userId) throw new Error('用户身份尚未准备好')
    accountsClearingConversations.add(userId)
    set({ isSending: true })
    try {
      await Promise.all([...syncConversationQueue].filter(([key]) => key.startsWith(`${userId}:`)).map(([, sync]) => sync))
      const result = await apiRequest<{ messages: MessageItem[] }>('/api/v1/account/messages/clear', 'POST', { user_id: userId })
      get().clearComposerDrafts()
      const conversationId = setCurrentConversationId()
      set({ conversationId, messages: result.messages, conversationHistory: [], interviewState: null, pendingJobEvent: null })
      try {
        Taro.removeStorageSync(STORAGE_KEY)
        Taro.removeStorageSync(HISTORY_STORAGE_KEY)
        writePendingChat(null)
      } catch (e) { console.error('[Store] clear messages failed', e) }
    } finally {
      accountsClearingConversations.delete(userId)
      set({ isSending: false })
    }
  },

  loadTodayTasks: () => {
    try {
      const raw = Taro.getStorageSync(TASKS_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as TodayTask[]
        if (parsed.length > 0) {
          set({ todayTasks: parsed.filter((t) => t.title && t.desc && !['seed-1', 'seed-2', 'seed-3'].includes(t.id)) })
          return
        }
      }
    } catch (e) {
      console.error('[Store] load today tasks failed', e)
    }
    set({ todayTasks: [] })
  },

  saveTodayTasks: () => {
    try {
      Taro.setStorageSync(TASKS_STORAGE_KEY, JSON.stringify(get().todayTasks))
    } catch (e) {
      console.error('[Store] save today tasks failed', e)
    }
  },

  toggleTodayTask: (id) => {
    const next = get().todayTasks.map((item) => item.id === id
      ? { ...item, done: !item.done, completedAt: !item.done ? Date.now() : undefined }
      : item)
    set({ todayTasks: next })
    try {
      Taro.setStorageSync(TASKS_STORAGE_KEY, JSON.stringify(next))
    } catch (e) {
      console.error('[Store] save today tasks failed', e)
    }
  },

  buildTaskCompletionPrompt: (task) => {
    const sourceLabel: Record<TodayTaskSource, string> = {
      triage: '今日规划',
      job_progress: '求职进度',
      resume: '简历优化',
      jd: 'JD 解读',
      interview: '面试练习',
    }
    const actionHint = task.prompt
      ? `这条任务原本的行动提示是：${task.prompt}`
      : '如果还缺关键信息，请只问我 1 个最必要的问题。'
    return [
      `我刚完成了一个${sourceLabel[task.source] || '求职'}任务：${task.title}。`,
      `任务说明：${task.desc}`,
      actionHint,
      '请不要表扬或泛泛鼓励。帮我做三件事：1）判断这一步是否足够推进求职；2）指出下一步最小动作；3）如果适合沉淀到求职进度或证据库，请告诉我该记录什么。'
    ].join('\n')
  },

  clearDoneTasks: () => {
    const next = get().todayTasks.filter((item) => !item.done)
    set({ todayTasks: next })
    try {
      Taro.setStorageSync(TASKS_STORAGE_KEY, JSON.stringify(next))
    } catch (e) {
      console.error('[Store] save today tasks failed', e)
    }
  },

  addTodayTasks: (tasks) => {
    const next = [...tasks, ...get().todayTasks].slice(0, 12)
    set({ todayTasks: next })
    try {
      Taro.setStorageSync(TASKS_STORAGE_KEY, JSON.stringify(next))
    } catch (e) {
      console.error('[Store] save today tasks failed', e)
    }
  },

  generateTasksFromTriage: (stage, role, time, materials, anxiety) => {
    const target = role.trim() || '目标岗位'
    const hasJD = materials.includes('JD')
    const hasResume = materials.includes('简历')
    const now = Date.now()
    const createTask = (
      title: string,
      desc: string,
      source: TodayTask['source'],
      action?: TodayTask['action'],
      prompt?: string
    ): TodayTask => ({
      id: `task-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      desc,
      done: false,
      source,
      action,
      prompt,
      createdAt: now,
    })

    if (stage === 'interview') {
      return [
        createTask('复盘最近一次被追问的问题', `用5句话写下问题、你的回答、卡住点。可用时间：${time}`, 'interview', 'send_chat', '我刚面完/最近一次面试被追问了几个问题，帮我做一次结构化复盘。'),
        createTask(`准备1个${target}项目深挖故事`, '按STAR写出背景、目标、动作、结果，各不超过2行。', 'interview', 'send_chat', `帮我为${target}准备一个可被深挖15分钟的STAR项目故事。`),
        createTask(
          '做10分钟模拟面试',
          '让Pinco只追问一个项目，结束后把复盘归档。',
          'interview',
          'open_interview',
          `围绕${target}开始一轮10分钟结构化模拟面试，重点追问项目深挖。`
        ),
      ]
    }
    if (stage === 'offer') {
      return [
        createTask('列Offer决策三栏', '薪资福利/成长空间/风险红线，每栏至少3条。', 'job_progress', 'send_chat', '帮我做一个Offer决策三栏表：薪资福利、成长空间、风险红线。'),
        createTask('生成谈薪话术', `围绕${target}的市场价和个人筹码，准备2套说法。`, 'job_progress', 'send_chat', `帮我围绕${target}准备2套谈薪话术。`),
        createTask('确认最晚回复时间', '把HR截止日期记到进度里，避免被动。', 'job_progress', 'view_progress'),
      ]
    }
    if (stage === 'starting') {
      return [
        createTask(`确定${target}的10个目标公司`, '先按行业/城市/岗位匹配度筛，不要一上来海投。', 'triage', 'send_chat', `帮我按行业、城市、岗位匹配度筛出${target}的10个目标公司。`),
        createTask(hasResume ? '把简历改成目标岗位版本' : '先补一版基础简历', '只改标题、项目亮点和关键词三处，今天先能投出去。', 'resume', 'open_resume'),
        createTask(hasJD ? '从JD提取8个关键词' : '找3条真实JD粘给Pinco', `焦虑点：${anxiety}。先用证据决定投什么。`, 'jd', 'open_jd'),
      ]
    }
    return [
      createTask(hasJD ? '拆1份最高匹配JD' : '粘贴1份最想投的JD', `目标是找出${target}的5个高频关键词。`, 'jd', 'open_jd'),
      createTask(hasResume ? '用JD对齐简历首屏' : '上传简历做一次诊断', '只优化最影响回复率的摘要、项目标题、成果数字。', 'resume', 'open_resume'),
      createTask('精准补投5个岗位', `不要补投50个。今天${time}只追求5个高匹配。`, 'triage', 'send_chat', `基于我的目标岗位${target}，帮我制定今天精准补投5个岗位的筛选标准。`),
    ]
  },

  bootstrap: async () => {
    if (bootstrapPromise) return bootstrapPromise
    bootstrapPromise = (async () => {
    const launchedConversationId = get().conversationId
    const initialBookingSync = bookingSyncFor(get().userProfile?.user_id || '')
    const initialBookingRequest = ++initialBookingSync.issued
    const initialNoticeRequest = ++initialBookingSync.noticeIssued
    let runtimeInfo = defaultRuntimeInfo
    try {
      let payload = await getBootstrapPayload()
      runtimeInfo = getMiniappRuntimeInfo(Boolean(payload.code))
      let data: Awaited<ReturnType<typeof bootstrapMiniapp>>
      const delays = [1800, 5500]
      for (let attempt = 0; ; attempt++) {
        try {
          data = await bootstrapMiniapp(payload)
          break
        } catch (error: any) {
          const status = Number(error?.statusCode || 0)
          const timedOut = !status && /timeout|timed out|超时/i.test(error?.errMsg || error?.message || '')
          if (attempt >= delays.length || (timedOut ? attempt > 0 : ![502, 503, 504].includes(status))) throw error
          const owner = get().userProfile?.user_id
          await new Promise(resolve => setTimeout(resolve, delays[attempt]))
          // Never resend a consumed WeChat code, or downgrade a login to device-only.
          const fresh = await getBootstrapPayload()
          if (owner !== get().userProfile?.user_id || !fresh.device_id || fresh.device_id !== payload.device_id ||
            (payload.code && (!fresh.code || fresh.code === payload.code))) throw error
          payload = fresh
          runtimeInfo = getMiniappRuntimeInfo(Boolean(payload.code))
        }
      }
      setApiSessionToken(data.session_token)

      // Bootstrap's legacy messages are not scoped to a session. Never merge
      // them into a known local conversation (including a newly opened empty one).
      let localMessages: MessageItem[] = []
      try {
        const raw = Taro.getStorageSync(STORAGE_KEY)
        if (raw) {
          const parsed = JSON.parse(raw) as MessageItem[]
          if (parsed.length > 0) localMessages = parsed.filter((message) => !message.transient)
        }
      } catch {}

      const differentBookingUser = (get().userProfile?.user_id || '') !== data.user.user_id
      const sync = bookingSyncFor(data.user.user_id)
      const bookingRequest = differentBookingUser ? ++sync.issued : initialBookingRequest
      const noticeRequest = differentBookingUser ? ++sync.noticeIssued : initialNoticeRequest
      const useBookings = differentBookingUser || (sync === initialBookingSync && !sync.mutations && bookingRequest >= sync.applied)
      const useNotices = differentBookingUser || (sync === initialBookingSync && noticeRequest >= sync.noticeApplied)
      if (useBookings) sync.applied = bookingRequest
      if (useNotices) sync.noticeApplied = noticeRequest
      set({
        userProfile: data.user,
        wechatReady: data.wechat_ready,
        miniappReadiness: data.miniapp_readiness,
        runtimeInfo,
        ...(get().conversationId === launchedConversationId && get().messages.every((item) => item.id === 'welcome')
          ? { messages: localMessages.length ? localMessages : mergeMessages([], data.messages?.length > 0 ? data.messages : [welcomeMessage]) }
          : {}),
        ...(useBookings ? { bookings: data.bookings, serviceTimeline: data.service_timeline } : {}),
        ...(useNotices ? { notifications: data.notifications || [] } : {}),
        serviceHealth: data.service_health,
        membership: data.membership || null,
        supportDueFollowUps: data.support_due || [],
        jobProgress: data.workspace?.jobs?.length ? workspaceJobsToProgress(data.workspace.jobs) : loadJobProgressFromStorage(),
        todayTasks: (() => {
          try {
            const raw = Taro.getStorageSync(TASKS_STORAGE_KEY)
            if (raw) {
              const parsed = JSON.parse(raw) as TodayTask[]
              return parsed.filter((t) => t.title && t.desc)
            }
          } catch {}
          return []
        })()
      })
      get().refreshCareerReminders().catch((error) => console.warn('[Store] load career reminders failed', error))
      trackProductEvent('app.bootstrap.succeeded', data.user.user_id, {
        wechat_bound: data.user.wechat_bound,
        durable_ready: data.miniapp_readiness?.items?.find((item) => item.key === 'durable_state')?.ready || false,
      })
    } catch (error) {
      console.error('[Store] bootstrap failed', error)
      set({
        serviceHealth: {
          online: false,
          model: '未知',
          provider: 'backend',
          mockMode: false,
          // Bootstrap may fail because of session, persistence, or transport errors;
          // do not report that as an LLM outage unless the model endpoint was checked.
          summary: '启动服务连接失败：本地记录可用，模型状态未确认'
        },
        runtimeInfo,
        messages: (() => {
          try {
            const raw = Taro.getStorageSync(STORAGE_KEY)
            if (raw) {
              const parsed = JSON.parse(raw) as MessageItem[]
              if (parsed.length > 0) return parsed
            }
          } catch {}
          return get().messages.length > 0 ? get().messages : [welcomeMessage]
        })(),
        jobProgress: loadJobProgressFromStorage(),
        todayTasks: (() => {
          try {
            const raw = Taro.getStorageSync(TASKS_STORAGE_KEY)
            if (raw) {
              const parsed = JSON.parse(raw) as TodayTask[]
              return parsed.filter((t) => t.title && t.desc)
            }
          } catch {}
          return []
        })()
      })
      trackProductEvent('app.bootstrap.failed', undefined, { stage: 'bootstrap' })
    }
    })()
    try {
      await bootstrapPromise
    } finally {
      bootstrapPromise = null
    }
  },

  refreshServiceHealth: async () => {
    await get().bootstrap()
  },

  recoverPendingChat: async () => {
    const pending = readPendingChat()
    if (!pending || activeChatRun) return
    const state = get()
    // Legacy pending records can be resolved by the exact user-message ID,
    // but never by a generic assistant message in the currently open session.
    const savedHistory = [...state.conversationHistory, ...readStoredHistory()]
    const local = readStoredMessages(STORAGE_KEY)
    const localMessages = Array.isArray(local) ? local as MessageItem[] : []
    const conversationId = pending.conversationId
      || ([...state.messages, ...localMessages].some((item) => item.id === pending.userMessageId)
        ? state.conversationId
        : savedHistory.find((item) => item.messages.some((message) => message.id === pending.userMessageId))?.id)
    if (!conversationId) { writePendingChat(null); return }
    if (conversationId === state.conversationId && !state.messages.some((item) => item.id === pending.userMessageId)) {
      if (localMessages.some((item) => item.id === pending.userMessageId)) set({ messages: localMessages })
    }
    const messages = getTurnMessages(get(), conversationId)
    if (!messages.some((item) => item.id === pending.userMessageId)
      || messages.some((item) => item.id === `assistant-${pending.requestId}` && !item.transient)) {
      writePendingChat(null)
      return
    }
    const run = beginChatRun(get, set, conversationId)
    if (!run) return
    try {
      if (!get().userProfile?.user_id) {
        await get().bootstrap()
      }
      // Leave the pending turn intact if startup could not authenticate.
      if (!get().userProfile?.user_id) {
        Taro.showToast({ title: '暂未连上服务，原消息已保留', icon: 'none' })
        return
      }
      await runChatReply(get, set, { ...pending, conversationId }, messages, true)
    } finally {
      finishChatRun(set, run)
    }
  },

  setLaunchScene: (scene) => set({ launchScene: scene }),

  openConversation: (scenario = 'general', subtitle) => {
    if (get().isSending) return
    set({
      conversationMeta: {
        title: buildConversationTitle(scenario),
        subtitle: subtitle || '把问题交给学姐一起拆',
        scenario
      }
    })
  },

  sendMessage: async (content, type = 'text', media, options) => {
    const trimmed = content.trim()
    if (!trimmed || get().isSending) return
    if (readPendingChat()) {
      void get().recoverPendingChat()
      return
    }
    const conversationId = get().conversationId
    const run = beginChatRun(get, set, conversationId, !get().interviewState?.sessionId)
    if (!run) return

    try {
      if (!get().userProfile?.user_id) {
        await get().bootstrap()
      }
      if (!get().userProfile?.user_id) {
        Taro.showToast({ title: '暂未连上服务，文字已保留，请重试', icon: 'none' })
        return
      }
      if (get().conversationId !== conversationId) return

      const now = Date.now()
      const current = get().messages
      const targetId = options?.retryUserMessageId || options?.replaceFromMessageId
      const targetIndex = targetId ? current.findIndex((item) => item.id === targetId && item.role === 'user') : -1
      if (targetId && targetIndex < 0 && !options?.requestId) return
      const retryMessage = options?.retryUserMessageId && targetIndex >= 0 ? current[targetIndex] : undefined
      const userMessage: MessageItem = retryMessage || {
        id: `user-${now}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user', content: trimmed, type, ...media, createdAt: now,
      }
      const requestId = options?.requestId || `chat-${userMessage.id}`
      const nextMessages = retryMessage
        ? current.filter((item) => item.id !== `assistant-${requestId}` || !item.transient)
        : [...(targetIndex >= 0 ? current.slice(0, targetIndex) : current), userMessage]
      const interview = get().interviewState
      const turn: PendingChatRecord = {
        requestId, userMessageId: userMessage.id, conversationId,
        scenario: get().conversationMeta.scenario, replaceFromMessageId: options?.replaceFromMessageId,
        interviewMode: Boolean(interview?.active), interviewRound: interview?.round,
        interviewPosition: interview?.position, startedAt: now,
      }

      // Acknowledge the composer only after the turn can survive app restart.
      if (!interview?.sessionId) writePendingChat(turn, true)
      try {
        Taro.setStorageSync(STORAGE_KEY, JSON.stringify(nextMessages.filter((item) => !item.transient)))
      } catch (error) {
        if (readPendingChat()?.requestId === requestId) writePendingChat(null)
        throw error
      }
      set({ messages: nextMessages, jobSearchResults: [], chatPhase: 'submitting' })
      options?.onAccepted?.()
      get().saveMessages()
      trackProductEvent('chat.send.started', get().userProfile?.user_id, { scenario: turn.scenario, input_type: type })

      if (interview?.active && interview.sessionId) {
        try {
          const result = await apiRequest<any>(`/api/v1/interview/practice/${interview.sessionId}/answer`, 'POST', {
            user_id: get().userProfile?.user_id,
            answer: trimmed,
          })
          const scores = result.scores || {}
          const scoreLine = `内容 ${scores.content ?? '-'} · 结构 ${scores.structure ?? '-'} · 证据 ${scores.evidence ?? '-'} · 匹配 ${scores.role_fit ?? '-'} · 清晰 ${scores.clarity ?? '-'} · 应变 ${scores.adaptability ?? '-'}`
          const report = result.report
          const comparison = result.comparison
          const comparisonLine = comparison
            ? `\n\n**和上一次回答相比**：平均分 ${comparison.average_delta >= 0 ? '+' : ''}${comparison.average_delta}（${comparison.previous_average} → ${comparison.current_average}）\n评分只用于本轮纵向比较。`
            : ''
          const dimensions = report?.dimension_scores || {}
          const dimensionLine = `内容 ${dimensions.content ?? '-'} · 结构 ${dimensions.structure ?? '-'} · 证据 ${dimensions.evidence ?? '-'} · 匹配 ${dimensions.role_fit ?? '-'} · 清晰 ${dimensions.clarity ?? '-'} · 应变 ${dimensions.adaptability ?? '-'}`
          const content = result.completed
            ? `✅ **本轮练习完成**\n\n**本题反馈**：${result.feedback}\n\n**回答改进框架**：${result.better_answer}\n\n**本题评分**：${scoreLine}${comparisonLine}\n\n**整轮得分**：${report?.overall_score ?? '-'}\n\n**六维汇总**：${dimensionLine}\n\n**做得好的**\n${(report?.strengths || []).map((item: string) => `- ${item}`).join('\n')}\n\n**优先改进**\n${(report?.improvements || []).map((item: string) => `- ${item}`).join('\n')}\n\n**下一次练习**：${report?.next_drill || '从本轮最低分维度开始'} `
            : `**即时反馈**：${result.feedback}\n\n**回答改进框架**：${result.better_answer}\n\n**本题评分**：${scoreLine}${comparisonLine}\n\n---\n**第 ${interview.round + 1}/${interview.totalQuestions} 题**\n${result.next_question}`
          set({
            messages: [...get().messages, {
              id: `assistant-${Date.now()}`,
              role: 'assistant',
              content,
              type: 'interview',
              createdAt: Date.now(),
            }],
            interviewState: result.completed ? null : { ...interview, round: interview.round + 1 },
            isStreaming: false,
            streamingContent: '',
          })
          get().saveMessages()
          trackProductEvent(result.completed ? 'interview.practice.completed' : 'interview.practice.answer_succeeded', get().userProfile?.user_id, {
            duration_minutes: interview.durationMinutes || 10,
            question_index: interview.round,
          })
        } catch (error) {
          console.error('[Store] interview practice answer failed', error)
          set({
            messages: [...get().messages, {
              id: `assistant-${Date.now()}`,
              role: 'assistant',
              content: '这次回答没有完成评分，我已经保留你的原回答，也没有生成固定点评。请稍后点“重试本题”。',
              type: 'interview',
              createdAt: Date.now(),
              quickActions: [
                { label: '给我救场框架', kind: 'retry_chat', prompt: '我刚才这题回答评分失败了。先不要推进下一题，请根据我上一条回答给一个三步救场框架。' },
              ],
            }],
            isStreaming: false,
            streamingContent: '',
          })
          get().saveMessages()
          trackProductEvent('interview.practice.answer_failed', get().userProfile?.user_id, {
            duration_minutes: interview.durationMinutes || 10,
            question_index: interview.round,
          })
        }
        return
      }

      if (interview?.active && interview.round < 5) {
        set({ interviewState: { ...interview, round: interview.round + 1 } })
      }
      await runChatReply(get, set, turn, nextMessages)
    } catch (error) {
      console.warn('[Store] chat could not be submitted', error)
      Taro.showToast({ title: '暂时无法发送，请稍后重试', icon: 'none' })
    } finally {
      finishChatRun(set, run)
    }
  },

  editAndResendMessage: async (messageId, content, onAccepted) => {
    await get().sendMessage(content, 'text', undefined, { replaceFromMessageId: messageId, onAccepted })
  },

  regenerateMessage: async (messageId) => {
    if (get().isSending) throw new Error('正在生成上一条回答，请稍候')
    const currentMessages = get().messages
    const targetIndex = currentMessages.findIndex((message) => message.id === messageId && message.role === 'assistant')
    if (targetIndex < 0) throw new Error('没有找到这条回答')
    const target = currentMessages[targetIndex]
    if (target.type === 'interview') {
      throw new Error('模拟面试反馈会影响练习进度，暂不支持重新生成')
    }
    const previousUserIndex = currentMessages
      .slice(0, targetIndex)
      .map((message, index) => ({ message, index }))
      .reverse()
      .find((item) => item.message.role === 'user')?.index
    if (previousUserIndex === undefined) throw new Error('没有找到对应的问题')

    const contextMessages = currentMessages
      .slice(0, targetIndex)
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => ({ role: message.role, content: message.content }))

    set({ isSending: true, isStreaming: true, streamingContent: '' })
    trackProductEvent('chat.regenerate.started', get().userProfile?.user_id, {
      scenario: get().conversationMeta.scenario,
      message_id: messageId,
    })
    try {
      const result = await apiRequest<any>('/api/v1/chat', 'POST', {
        user_id: get().userProfile?.user_id,
        scenario: get().conversationMeta.scenario,
        messages: contextMessages,
      })
      const content = String(result?.response || '').trim()
      if (!content) throw new Error('模型没有返回有效内容')
      const nextMessages = currentMessages.map((message) => message.id === messageId
        ? { ...message, content, createdAt: Date.now() }
        : message)
      set({
        messages: nextMessages,
        serviceHealth: {
          ...get().serviceHealth,
          online: true,
          mockMode: false,
          summary: '模型服务正常（重新生成）',
        },
      })
      get().saveMessages()
      trackProductEvent('chat.regenerate.succeeded', get().userProfile?.user_id, {
        scenario: get().conversationMeta.scenario,
        message_id: messageId,
      })
    } catch (error) {
      console.error('[Store] regenerate failed', error)
      trackProductEvent('chat.regenerate.failed', get().userProfile?.user_id, {
        scenario: get().conversationMeta.scenario,
        message_id: messageId,
      })
      throw error
    } finally {
      set({ isSending: false, isStreaming: false, streamingContent: '' })
    }
  },

  seedConversation: async (scenario, prompt, subtitle) => {
    if (get().isSending) return
    get().openConversation(scenario, subtitle)
    await get().sendMessage(prompt, scenario === 'interview' ? 'interview' : 'text')
  },

  startInterview: async (position, durationMinutes = 10, setup = {}) => {
    if (!position.trim() || get().isSending) return
    set({
      interviewState: { active: true, round: 0, position },
      isSending: true,
    })
    const now = Date.now()
    const userMessage: MessageItem = {
      id: `user-${now}`,
      role: 'user',
      content: `🎤 我想模拟面试：${position}`,
      type: 'interview',
      createdAt: now,
    }
    set({ messages: [...get().messages, userMessage] })
    trackProductEvent('interview.start.started', get().userProfile?.user_id, { position })

    try {
      const data = await apiRequest<any>('/api/v1/interview/practice/start', 'POST', {
        user_id: get().userProfile?.user_id,
        position,
        duration_minutes: durationMinutes,
        company: setup.company || '',
        interview_round: setup.interviewRound || '',
        interview_date: setup.interviewDate || '',
        anxiety_focus: setup.anxietyFocus || '',
        practice_style: setup.practiceStyle || 'real',
        job_id: setup.jobId || undefined,
        source_post_id: setup.sourcePostId || undefined,
        jd_text: setup.jdText || undefined,
        focus_areas: setup.anxietyFocus ? [setup.anxietyFocus] : [],
      })

      const content = `🎤 **${durationMinutes} 分钟${data.mode || '面试前练习'}开始**\n\n**本轮重点**：${data.plan_summary}\n\n**第 1/${data.total_questions} 题**\n${data.question}\n\n**评分维度**\n${(data.focus || []).map((f: string) => `- ${f}`).join('\n')}\n\n---\n请直接打字或按住麦克风回答；每题都会给即时反馈，最后生成六维报告。`

      set({
        messages: [
          ...get().messages,
          {
            id: `assistant-${Date.now()}`,
            role: 'assistant',
            content,
            type: 'interview',
            createdAt: Date.now(),
          }
        ],
        interviewState: {
          active: true,
          round: 1,
          position,
          sessionId: data.session_id,
          durationMinutes,
          totalQuestions: data.total_questions,
          jobId: data.job_id,
          sourcePostId: data.source_post_id,
        },
      })
      get().saveMessages()
      trackProductEvent('interview.start.succeeded', get().userProfile?.user_id, { position, duration_minutes: durationMinutes })
    } catch (error) {
      console.error('[Store] start interview failed', error)
      set({
        interviewState: null,
        messages: [
          ...get().messages,
          {
            id: `assistant-${Date.now()}`,
            role: 'assistant',
            content: `模拟面试没有启动成功，我没有生成本地固定题冒充真实面试。\n\n你的目标岗位「${position}」已保留，请检查模型服务后点击重试。`,
            type: 'interview',
            createdAt: Date.now(),
            quickActions: [
              { label: '重新开始面试', kind: 'retry_interview', position, durationMinutes, setup },
            ],
          }
        ],
      })
      get().saveMessages()
      trackProductEvent('interview.start.failed', get().userProfile?.user_id, { position })
    } finally {
      set({ isSending: false })
    }
  },

  requestInterviewRescue: async () => {
    const interview = get().interviewState
    const userId = get().userProfile?.user_id
    if (!interview?.active || !interview.sessionId || !userId || get().isSending) return
    set({ isSending: true })
    try {
      const result = await apiRequest<any>(`/api/v1/interview/practice/${interview.sessionId}/rescue`, 'POST', {
        user_id: userId,
      })
      set({
        messages: [...get().messages, {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content: `先不推进下一题，也不替你编答案。\n\n**三步救场框架**：${result.framework}\n\n**先想一个真实细节**：${result.first_prompt}`,
          type: 'interview',
          createdAt: Date.now(),
        }],
      })
      get().saveMessages()
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '救场框架暂时不可用', icon: 'none' })
    } finally {
      set({ isSending: false })
    }
  },

  endInterview: () => {
    get().sendMessage('【结束面试】请给出本次模拟面试的综合评分和详细反馈，并总结 3 条下次可直接复用的改进话术。', 'interview')
    set({ interviewState: null })
  },

  resumeUpload: async (filePath: string, fileName: string) => {
    if (get().isSending) return
    const now = Date.now()
    set({
      isSending: true,
      messages: [...get().messages, {
        id: `user-${now}`,
        role: 'user',
        content: `📄 上传了简历: ${fileName}`,
        type: 'resume',
        createdAt: now,
      }]
    })
    trackProductEvent('resume.analyze.started', get().userProfile?.user_id, {
      extension: fileName.split('.').pop() || '',
    })

    try {
      const analysis = await apiUploadFile<any>('/api/v1/resume/upload', filePath, fileName, {
        user_id: get().userProfile?.user_id || '',
      })

      const content = `✅ **简历诊断完成！**\n\n📄 **文件**: ${analysis.filename || fileName}\n📊 **初步评分**: ${analysis.score}/100\n\n**一句话总结**: ${analysis.summary}`

      set({
        messages: [...get().messages, {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content,
          type: 'analysis',
          createdAt: Date.now(),
          quickActions: [
            { label: '从旧简历提炼真实证据', kind: 'build_evidence' },
          ],
        }],
      })
      get().saveMessages()
      trackProductEvent('resume.analyze.succeeded', get().userProfile?.user_id, { score: analysis.score || 0 })
    } catch (error) {
      console.error('[Store] resume upload failed', error)
      set({
        messages: [...get().messages, {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content: `📄 **我暂时没法直接解析这个文件，但会话不中断。**\n\n你可以把简历里的「个人摘要 / 项目经历 / 实习经历」直接粘贴过来，我会继续按这个格式帮你改：\n\n- 原文问题\n- 优化版\n- 为什么这样改\n- 还能补哪些量化数据\n\n先粘一段最想改的项目经历就行。`,
          type: 'resume',
          createdAt: Date.now(),
          quickActions: [
            { label: '粘贴简历片段', kind: 'paste_resume', prompt: '请帮我优化这段简历经历，按“原文问题 / 优化版 / 为什么这样改 / 还能补哪些量化数据”的格式反馈：\n\n' },
          ],
        }],
      })
      get().saveMessages()
      trackProductEvent('resume.analyze.failed', get().userProfile?.user_id)
    } finally {
      set({ isSending: false })
    }
  },

  jdAnalyze: async (jdText: string) => {
    if (!jdText.trim() || get().isSending) return
    const now = Date.now()

    // 先设置 conversationMeta，确保页面标题和推荐内容正确
    get().openConversation('jd', '解读岗位描述')

    // 截断过长的 JD 文本用于显示
    const displayText = jdText.length > 200 ? jdText.slice(0, 200) + '...' : jdText

    set({
      isSending: true,
      jobSearchResults: [],
      messages: [...get().messages, {
        id: `user-${now}`,
        role: 'user',
        content: `📝 请帮我分析这份 JD：\n${displayText}`,
        type: 'jd',
        createdAt: now,
      }]
    })
    trackProductEvent('jd.analyze.started', get().userProfile?.user_id, {
      length_bucket: jdText.length > 2000 ? 'long' : jdText.length > 800 ? 'medium' : 'short',
    })

    try {
      const data = await apiRequest<any>('/api/v1/jd/analyze', 'POST', { jd_text: jdText, user_id: get().userProfile?.user_id })

      const content = `🎯 **JD 解读报告**\n\n**岗位画像**: ${data.summary}\n\n✅ **核心要求**:\n${(data.core_requirements || []).map((r: string) => `- ${r}`).join('\n')}\n\n🔍 **隐性要求**:\n${(data.hidden_requirements || []).map((r: string) => `- ${r}`).join('\n')}\n\n🎤 **面试重点**:\n${(data.interview_focus || []).map((f: string) => `- ${f}`).join('\n')}\n\n💰 **谈薪建议**:\n${(data.salary_negotiation_tips || []).map((t: string) => `- ${t}`).join('\n')}`

      set({
        messages: [...get().messages, {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content,
          guide: data.guide,
          type: 'jd',
          createdAt: Date.now(),
        }],
      })
      get().saveMessages()
      trackProductEvent('jd.analyze.succeeded', get().userProfile?.user_id)
    } catch (error) {
      console.error('[Store] JD analyze failed', error)
      set({
        messages: [...get().messages, {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content: 'JD 解读没有完成，我没有用通用模板冒充针对这份岗位的分析。\n\n完整 JD 已保留在会话中；模型服务恢复后，请点击“重新分析 JD”。',
          type: 'jd',
          createdAt: Date.now(),
          quickActions: [
            { label: '重新分析 JD', kind: 'retry_jd', jdText },
          ],
        }],
      })
      get().saveMessages()
      trackProductEvent('jd.analyze.failed', get().userProfile?.user_id)
    } finally {
      set({ isSending: false })
    }
  },


  confirmPendingJobEvent: async () => {
    const pending = get().pendingJobEvent
    if (!pending) return
    const userId = get().userProfile?.user_id
    if (!userId) return
    let nextItem: JobProgressItem
    try {
      const response = await apiRequest<any>('/api/v1/workspace/jobs', 'POST', {
        user_id: userId,
        company: pending.company,
        title: pending.position,
        source: 'manual',
        status: pending.status,
        jd_text: '',
      })
      nextItem = workspaceJobsToProgress([response.job])[0]
    } catch (error) {
      console.error('[Store] cloud job confirmation failed', error)
      Taro.showToast({ title: '云端记录失败，内容仍待确认', icon: 'none' })
      return
    }
    const next = [nextItem, ...get().jobProgress.filter((item) => item.id !== nextItem.id && !(item.company === nextItem.company && item.position === nextItem.position))]
    let nextTasks = get().todayTasks
    if (pending.status === 'rejected') {
      const supportTask: TodayTask = {
        id: `support-${Date.now()}`,
        title: '先照顾状态，再做复盘',
        desc: `${pending.company} 的结果不等于你的价值。先选希望学姐怎么陪你，再只复盘一个最关键卡点。`,
        done: false,
        source: 'job_progress',
        relatedJobId: nextItem.id,
        action: 'send_chat',
        scenario: 'emotion',
        prompt: `我刚收到 ${pending.company} ${pending.position} 的拒绝结果。请先按我的陪伴偏好接住情绪，再问我是否现在适合复盘；如果我说不适合，就只陪我把状态稳住。`,
        createdAt: Date.now(),
      }
      nextTasks = [supportTask, ...nextTasks.filter((task) => task.relatedJobId !== nextItem.id || task.scenario !== 'emotion')].slice(0, 12)
      try { Taro.setStorageSync(TASKS_STORAGE_KEY, JSON.stringify(nextTasks)) } catch {}
    }
    set({ jobProgress: next, pendingJobEvent: null, todayTasks: nextTasks })
    saveJobProgress(next)
    Taro.showToast({ title: '已记录到求职进度', icon: 'none' })
  },

  dismissPendingJobEvent: () => {
    set({ pendingJobEvent: null })
  },

  bindLatestMaterialToJob: (jobId, material) => {
    const next = get().jobProgress.map((item) => {
      if (item.id !== jobId) return item
      return {
        ...item,
        materials: {
          ...item.materials,
          [material]: true
        },
        updatedAt: Date.now()
      }
    })
    set({ jobProgress: next })
    saveJobProgress(next)
    Taro.showToast({ title: '已绑定到此岗位', icon: 'none' })
  },

  updateJobStatus: async (jobId, status) => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    try {
      const response = await apiRequest<any>(`/api/v1/workspace/jobs/${jobId}/status`, 'POST', {
        user_id: userId,
        status,
      })
      const cloudItem = workspaceJobsToProgress([response.job])[0]
      const next = get().jobProgress.map((item) => item.id === jobId ? cloudItem : item)
      set({ jobProgress: next })
      saveJobProgress(next)
      if (response.support_action) {
        const action = response.support_action
        const result = await Taro.showModal({
          title: action.title,
          content: action.message,
          confirmText: action.action_label,
          cancelText: '先不用',
        })
        if (result.confirm) {
          get().openConversation('emotion', '先接住状态，再决定是否复盘')
          Taro.switchTab({ url: '/pages/conversation/index' })
          get().seedConversation('emotion', action.prompt, '先接住状态，再决定是否复盘')
        }
      } else {
        Taro.showToast({ title: '进度已同步云端', icon: 'none' })
      }
    } catch (error) {
      console.error('[Store] cloud status update failed', error)
      Taro.showToast({ title: '进度更新失败，请重试', icon: 'none' })
    }
  },

  refreshCareerReminders: async () => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    const data = await apiRequest<{ reminders: CareerReminder[] }>(`/api/v1/workspace/reminders?user_id=${encodeURIComponent(userId)}`)
    set({ careerReminders: data.reminders || [] })
  },

  createCareerReminder: async (jobId, dueAt, note = '') => {
    const userId = get().userProfile?.user_id
    if (!userId) throw new Error('用户身份尚未准备好')
    await apiRequest('/api/v1/workspace/reminders', 'POST', { user_id: userId, job_id: jobId, due_at: dueAt, note })
    await get().refreshCareerReminders()
  },

  updateCareerReminderStatus: async (reminderId, status) => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    await apiRequest(`/api/v1/workspace/reminders/${reminderId}/status`, 'POST', { user_id: userId, status })
    await get().refreshCareerReminders()
  },

  createBookingOrder: async ({ expert_id, expert_name, topic, slot, desc, consultation_type, contact_wechat, share_contact_with_expert, job_id, share_context_with_expert }) => {
    if (!get().userProfile?.user_id) await get().bootstrap()
    const userProfile = get().userProfile
    if (!userProfile) {
      throw new Error('身份初始化失败，请检查网络后重试')
    }
    const sync = bookingSyncFor(userProfile.user_id)
    beginBookingMutation(sync)
    try {
      const result = await createBooking({
        user_id: userProfile.user_id,
        expert_id,
        expert_name,
        topic,
        slot,
        desc,
        consultation_type,
        contact_wechat,
        share_contact_with_expert,
        job_id,
        share_context_with_expert,
      })
      if (bookingSync === sync && get().userProfile?.user_id === userProfile.user_id) {
        set({ bookings: result.bookings, serviceTimeline: result.service_timeline })
      }
    } finally { endBookingMutation(sync) }
  },

  cancelBookingOrder: async (bookingId) => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    const sync = bookingSyncFor(userId)
    beginBookingMutation(sync)
    try {
      const result = await apiRequest<any>(`/api/v1/bookings/${bookingId}/cancel`, 'POST', {
        user_id: userId,
        reason: '用户主动取消',
      })
      if (bookingSync === sync && get().userProfile?.user_id === userId) {
        set({ bookings: get().bookings.map((item) => item.id === bookingId ? result.booking : item) })
      }
    } finally { endBookingMutation(sync) }
  },

  refreshBookings: async () => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    const sync = bookingSyncFor(userId)
    const request = ++sync.issued
    const noticeRequest = ++sync.noticeIssued
    const isCurrent = () => bookingSync === sync && get().userProfile?.user_id === userId
    const bookingRead = apiRequest<{ bookings: BookingItem[] }>(`/api/v1/bookings?user_id=${encodeURIComponent(userId)}`).then((result) => {
      if (!Array.isArray(result.bookings)) throw new Error('预约列表返回格式无效')
      if (isCurrent() && !sync.mutations && request >= sync.applied) {
        sync.applied = request
        set({ bookings: result.bookings })
      }
    })
    const noticeRead = apiRequest<{ notifications: PincoNotification[] }>(`/api/v1/notifications?user_id=${encodeURIComponent(userId)}`).then((result) => {
      if (!Array.isArray(result.notifications)) throw new Error('预约通知返回格式无效')
      if (isCurrent() && noticeRequest >= sync.noticeApplied) {
        sync.noticeApplied = noticeRequest
        set({ notifications: result.notifications })
      }
    }).catch((error) => { if (isCurrent()) console.warn('[Store] refresh booking notifications failed', error) })
    await Promise.all([bookingRead, noticeRead])
  },

  checkInEmotion: async (intensity, eventType = 'daily', note) => {
    const userId = get().userProfile?.user_id
    if (!userId) {
      Taro.showToast({ title: '正在建立你的用户状态，请稍后重试', icon: 'none' })
      return
    }
    const labels: Record<number, string> = { 1: '快撑不住了', 2: '很累', 3: '有点绷', 4: '还可以', 5: '有力量' }
    trackProductEvent('emotion.checkin.started', userId, { intensity, event_type: eventType })
    try {
      const data = await apiRequest<any>('/api/v1/support/check-ins', 'POST', {
        user_id: userId,
        intensity,
        event_type: eventType,
        note,
      })
      const timestamp = Date.now()
      set({
        conversationMeta: {
          title: '情感树洞',
          subtitle: '先把状态扶稳，再决定下一步',
          scenario: 'emotion',
        },
        messages: [...get().messages,
          {
            id: `user-${timestamp}`,
            role: 'user',
            content: `今日状态打卡：${labels[intensity]}（${intensity}/5）${note ? `\n${note}` : ''}`,
            type: 'text',
            createdAt: timestamp,
          },
          {
            id: `assistant-${timestamp + 1}`,
            role: 'assistant',
            content: data.response,
            type: 'text',
            createdAt: timestamp + 1,
          },
        ],
      })
      get().saveMessages()
      trackProductEvent('emotion.checkin.succeeded', userId, {
        intensity,
        crisis: Boolean(data.check_in?.crisis),
        follow_up_scheduled: Boolean(data.check_in?.follow_up_due_at),
      })
      set({ supportFeedbackCheckInId: data.check_in?.id || null })
      return data
    } catch (error) {
      console.error('[Store] emotion check-in failed', error)
      trackProductEvent('emotion.checkin.failed', userId, { intensity })
      throw error
    }
  },

  submitSupportFeedback: async (helpful, understoodScore) => {
    const userId = get().userProfile?.user_id
    const checkInId = get().supportFeedbackCheckInId
    if (!userId || !checkInId) return
    try {
      await apiRequest(`/api/v1/support/check-ins/${checkInId}/feedback`, 'POST', {
        user_id: userId,
        helpful,
        understood_score: understoodScore,
      })
      set({ supportFeedbackCheckInId: null })
      Taro.showToast({ title: helpful ? '谢谢你告诉我' : '收到，我会少些套路', icon: 'none' })
    } catch (error) {
      console.error('[Store] support feedback failed', error)
      Taro.showToast({ title: '反馈暂未保存，请重试', icon: 'none' })
    }
  },

  respondSupportFollowUp: async (checkInId, intensity, microActionCompleted) => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    await get().checkInEmotion(intensity, 'follow_up')
    await apiRequest(`/api/v1/support/follow-ups/${checkInId}/respond`, 'POST', {
      user_id: userId,
      current_intensity: intensity,
      micro_action_completed: microActionCompleted,
    })
    set({ supportDueFollowUps: get().supportDueFollowUps.filter((item) => item.check_in_id !== checkInId) })
  },

  searchJobs: async (query, city) => {
    set({ jobSearchResults: [] })
    try {
      Taro.showLoading({ title: '正在搜索...' })
      const result = await apiSearchJobs({ query, city, limit: 8 })
      const verifiedJobs = result.jobs.filter((job) => job.verified_source && Boolean(job.url))
      set({ jobSearchResults: verifiedJobs })
      return { ok: true }
    } catch (error) {
      const { statusCode, errMsg, message } = (error || {}) as { statusCode?: number; errMsg?: string; message?: string }
      const detail = typeof errMsg === 'string' ? errMsg : typeof message === 'string' ? message : ''
      const errorMessage = statusCode === 408 || statusCode === 504 || /timeout|timed out|超时/i.test(detail)
        ? '请求超时，请稍后重试。'
        : statusCode && statusCode >= 500 ? '岗位搜索服务暂时不可用，请稍后重试。'
        : /request:fail|network|网络|连接/i.test(detail) ? '网络连接异常，请检查网络后重试。'
        : '搜索失败，请稍后重试'
      Taro.showToast({ title: errorMessage, icon: 'none' })
      return { ok: false, errorMessage }
    } finally {
      Taro.hideLoading()
    }
  },

  loadMembership: async () => {
    const userId = get().userProfile?.user_id
    if (!userId) return
    try {
      const status = await apiFetchMembershipStatus(userId)
      set({ membership: status })
    } catch (e) {
      console.error('[Store] load membership failed', e)
    }
  },

  loadConversationHistory: async () => {
    let localSessions: ConversationSession[] = []
    try {
      const raw = Taro.getStorageSync(HISTORY_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as ConversationSession[]
        localSessions = parsed.filter((s) => s.id && s.messages?.length > 0)
      }
    } catch (e) {
      console.error('[Store] load conversation history failed', e)
    }
    const userId = get().userProfile?.user_id
    if (!userId) {
      set({ conversationHistory: localSessions })
      return
    }
    try {
      const result = await apiRequest<{ sessions?: ConversationSession[] }>(
        `/api/v1/conversations?user_id=${encodeURIComponent(userId)}`,
      )
      const byId = new Map<string, ConversationSession>()
      for (const session of [...(result.sessions || []), ...localSessions, ...readStoredHistory(), ...get().conversationHistory]) {
        if (session?.id && session.messages?.length && !blockedConversationSync.has(`${userId}:${session.id}`)) byId.set(session.id, session)
      }
      const currentId = get().conversationId
      const merged = [...byId.values()]
        .filter((session) => session.id !== currentId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 50)
      set({ conversationHistory: merged })
      Taro.setStorageSync(HISTORY_STORAGE_KEY, JSON.stringify(merged))
    } catch (error) {
      console.warn('[Store] cloud conversation history unavailable; using local copy', error)
      const currentId = get().conversationId
      set({ conversationHistory: [...new Map([...readStoredHistory(), ...get().conversationHistory]
        .filter((session) => session.id !== currentId).map((session) => [session.id, session])).values()]
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50) })
    }
  },

  createNewConversation: () => {
    if (get().isSending && !activeChatRun?.allowNavigation) {
      Taro.showToast({ title: '当前操作还在处理，请稍候', icon: 'none' })
      return
    }
    archiveCurrentConversation(get, set)
    // Reset current conversation
    set({
      conversationId: setCurrentConversationId(),
      messages: [welcomeMessage],
      conversationMeta: {
        title: '专属会话',
        subtitle: '把问题交给学姐一起拆',
        scenario: 'general'
      },
      interviewState: null,
      pendingJobEvent: null,
      jobSearchResults: [],
    })
    try {
      Taro.setStorageSync(STORAGE_KEY, JSON.stringify([welcomeMessage]))
    } catch (e) {
      console.error('[Store] reset messages failed', e)
    }
    Taro.showToast({ title: '已新建对话', icon: 'success' })
  },

  switchToConversation: (sessionId) => {
    if (sessionId === get().conversationId) return
    if (get().isSending && !activeChatRun?.allowNavigation) {
      Taro.showToast({ title: '当前操作还在处理，请稍候', icon: 'none' })
      return
    }
    const session = get().conversationHistory.find((s) => s.id === sessionId)
      || readStoredHistory().find((s) => s.id === sessionId)
    if (!session && !get().composerDrafts[sessionId]?.value) {
      Taro.showToast({ title: '会话不存在', icon: 'none' })
      return
    }
    // Save current conversation to history first
    archiveCurrentConversation(get, set)
    const messages = session?.messages || [welcomeMessage]
    // Load the selected session
    set({
      conversationId: setCurrentConversationId(sessionId),
      messages,
      conversationMeta: {
        title: session?.title || '专属会话',
        subtitle: session ? '继续和学姐往下聊' : '把问题交给学姐一起拆',
        scenario: session?.scenario || 'general',
      },
      interviewState: null,
      pendingJobEvent: null,
      jobSearchResults: [],
    })
    try {
      Taro.setStorageSync(STORAGE_KEY, JSON.stringify(messages.filter((message) => !message.transient)))
    } catch (e) {
      console.error('[Store] switch conversation failed', e)
    }
    Taro.showToast({ title: '已切换对话', icon: 'success' })
  },

  deleteConversation: (sessionId) => {
    const isDraftOnly = !get().conversationHistory.some((session) => session.id === sessionId)
      && !readStoredHistory().some((session) => session.id === sessionId)
    get().setComposerDraft(sessionId, '', null)
    get().flushComposerDrafts()
    if (isDraftOnly) return
    const userId = get().userProfile?.user_id
    const key = `${userId}:${sessionId}`
    if (userId) blockedConversationSync.add(key)
    const history = new Map([...readStoredHistory(), ...get().conversationHistory].map((item) => [item.id, item]))
    const next = [...history.values()].filter((s) => s.id !== sessionId)
    set({ conversationHistory: next })
    try {
      saveStoredHistory(next)
    } catch (e) {
      console.error('[Store] delete conversation failed', e)
    }
    if (userId) void (syncConversationQueue.get(key) || Promise.resolve())
      .then(() => apiRequest(`/api/v1/conversations/${encodeURIComponent(sessionId)}?user_id=${encodeURIComponent(userId)}`, 'DELETE'))
      .catch((error) => console.warn('[Store] cloud conversation delete failed', error))
  }
}))

// Developer Tools only: inject non-persistent synthetic tasks for repeatable UI regression.
// Trial and production builds never expose this hook.
try {
  const envVersion = typeof wx !== 'undefined'
    ? wx.getAccountInfoSync?.()?.miniProgram?.envVersion
    : ''
  if (envVersion === 'develop') {
    wx.__pincoSetTodayTasksForTest = (tasks: TodayTask[]) => {
      const safeTasks = Array.isArray(tasks)
        ? tasks.filter((task) => task?.id && task?.title && task?.desc).slice(0, 5)
        : []
      usePincoStore.setState({ todayTasks: safeTasks })
      return safeTasks.length
    }
    wx.__pincoSetMessagesForTest = (messages: MessageItem[]) => {
      const safeMessages = Array.isArray(messages)
        ? messages.filter((message) => message?.id && ['user', 'assistant'].includes(message?.role)).slice(0, 5)
        : []
      usePincoStore.setState({ messages: safeMessages, isSending: false, isStreaming: false, streamingContent: '' })
      return safeMessages.length
    }
  }
} catch (error) {
  console.warn('[Tasks] devtools test hook unavailable', error)
}

// 云托管容器重启或会话过期时，当前页面不能要求用户手动清缓存。
// API 层会等待这次恢复完成，并用新身份把原请求安全地重试一次。
setApiSessionRecoveryHandler(async () => {
  const previousUserId = usePincoStore.getState().userProfile?.user_id
  const payload = await getBootstrapPayload()
  const data = await bootstrapMiniapp(payload)
  setApiSessionToken(data.session_token)
  usePincoStore.setState({
    userProfile: data.user,
    wechatReady: data.wechat_ready,
    miniappReadiness: data.miniapp_readiness,
    runtimeInfo: getMiniappRuntimeInfo(Boolean(payload.code)),
    serviceHealth: data.service_health,
    membership: data.membership || null,
    supportDueFollowUps: data.support_due || [],
  })
  console.info('[Session] recovered automatically', previousUserId === data.user.user_id ? 'same-user' : 'new-user')
  Taro.showToast({ title: '登录状态已恢复', icon: 'none' })
  return { previousUserId, userId: data.user.user_id }
})
