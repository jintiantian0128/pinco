import React, { useEffect, useState } from 'react'
import { Picker, ScrollView, Text, Textarea, View } from '@tarojs/components'
import Taro, { useLoad, useDidShow, usePullDownRefresh } from '@tarojs/taro'
import { apiRequest } from '@/services/api'
import { usePincoStore } from '@/store/usePincoStore'
import { emptyBriefText, savedCandidate } from '@/utils/job-search'
import { CareerAgentTask, CareerWorkspace, WorkspaceJob, MarketBriefing, JobSearchResult, MarketExample } from '@/types/pinco'
import styles from './index.module.scss'
import { usePageAnalytics } from '@/hooks/usePageAnalytics'

const emptyWorkspace: CareerWorkspace = {
  career_profile: { target_roles: [], years_experience: 0, cities: [], strengths: [] },
  career_memory: {},
  conversation_profile: { fields: {}, confirmed_facts: [], assumptions: [], open_questions: [], user_declined_to_answer: [] },
  evidence: [],
  jobs: [],
  agent_tasks: [],
  interview_sessions: [],
  resume_analyses: [],
  capability_radar: { dimensions: [], disclaimer: '' },
}

const jobStatuses = [
  ['saved', '已收藏'], ['applied', '已投递'], ['written', '笔试'], ['interview1', '一面'],
  ['interview2', '二面'], ['hr', 'HR面'], ['offer', 'Offer'], ['rejected', '未通过'],
] as const

const interviewDimensionLabels: Record<string, string> = {
  content: '内容', structure: '结构', evidence: '证据', role_fit: '岗位匹配', clarity: '表达清晰', adaptability: '临场应变',
}

const seekerLabels: Record<string, string> = {
  interests: '喜欢的活动', drainers: '不喜欢的任务', work_values: '工作取舍',
  campus_experience: '校园与生活经历', constraints: '求职限制',
  explored_roles: '探索过的方向', trial_feedback: '职业体验感受',
}
type RoleCard = { family: string; name: string; daily: string; tradeoff: string; trial: string; growth?: string; exercise?: string; examples?: string[]; sources: string[] }
type Catalog = { roles: RoleCard[]; sources: Record<string, { name: string; url: string } & Partial<MarketExample>> }
const memoryLabels: Record<string, string> = {
  ...seekerLabels,
  target_role: '目标岗位', years_experience: '工作年限', target_city: '目标城市',
  current_role: '当前岗位', current_company: '当前公司', key_skills: '关键技能',
  salary_expectation: '期望薪资', job_search_stage: '求职阶段', preferred_industry: '目标行业',
  education: '学历', graduation_year: '毕业年份', work_preference: '工作偏好',
  interview_preference: '面试偏好', current_status: '当前状态', industry_or_background: '行业/背景',
}

const conversationProfileLabels: Record<string, string> = {
  target_role: '目标岗位', years_of_experience: '工作年限', current_status: '当前状态',
  need_type: '本轮需求', city: '目标城市', industry_or_background: '行业/背景',
  expected_salary_range: '期望薪资', resume_content: '简历材料', interview_round: '面试轮次',
  job_description: '目标 JD', offer_details: 'Offer 条件',
}

const agentTaskStatusLabels: Record<string, string> = {
  awaiting_confirmation: '等待你确认',
  awaiting_input: '等待补充信息',
  running: '执行中',
  failed: '暂时失败，可恢复',
  completed: '已完成',
  no_results: '暂无可用结果',
}

const CareerPage: React.FC = () => {
  usePageAnalytics('career')
  const userId = usePincoStore((state) => state.userProfile?.user_id)
  const bootstrap = usePincoStore((state) => state.bootstrap)
  const openConversation = usePincoStore((state) => state.openConversation)
  const seedConversation = usePincoStore((state) => state.seedConversation)
  const startInterview = usePincoStore((state) => state.startInterview)
  const practicePending = React.useRef(false)
  const [openingPractice, setOpeningPractice] = useState('')
  const [workspace, setWorkspace] = useState<CareerWorkspace>(emptyWorkspace)
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [family, setFamily] = useState('产品')
  const [memoryKey, setMemoryKey] = useState('')
  const [memoryValue, setMemoryValue] = useState('')
  const [reviewBusy, setReviewBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [workspaceError, setWorkspaceError] = useState(false)
  const workspaceRequest = React.useRef(0)
  const [targetRoles, setTargetRoles] = useState('')
  const [years, setYears] = useState('')
  const [brief, setBrief] = useState<MarketBriefing | null>(null)
  const [briefError, setBriefError] = useState(false)
  const [anchor, setAnchor] = useState('')
  const [selectedJob, setSelectedJob] = useState('')
  const [jdDrafts, setJdDrafts] = useState<Record<string, string>>({})
  const pendingJD = React.useRef(new Set<string>())
  const [savingJD, setSavingJD] = useState(new Set<string>())
  const [editingJD, setEditingJD] = useState('')
  const requestNo = React.useRef(0)
  const jump = (to: string) => {
    setAnchor('')
    Taro.nextTick(() => setAnchor(to))
  }
  const [manualJD, setManualJD] = useState(false)
  useLoad(opts => {
    if (opts?.job) setSelectedJob(decodeURIComponent(opts.job))
    else if (opts?.entry === 'manual-jd') setManualJD(true)
  })
  useEffect(() => {
    if (manualJD && (workspace !== emptyWorkspace || workspaceError)) {
      jump('coaching')
      setManualJD(false)
    }
  }, [manualJD, workspace, workspaceError])
  const refreshBrief = async () => {
    const n = ++requestNo.current
    if (!userId) return
    try {
      const next = await apiRequest<MarketBriefing>('/api/v1/workspace/briefing?user_id=' + encodeURIComponent(userId))
      if (n === requestNo.current && userId === usePincoStore.getState().userProfile?.user_id) {
        setBrief(next)
        setBriefError(false)
      }
    } catch {
      if (n === requestNo.current) { setBrief(null); setBriefError(true) }
    }
  }
  const saveFromBrief = async (job: JobSearchResult) => {
    if (!userId || !job.url) return
    try {
      const result = await apiRequest<{job: WorkspaceJob}>('/api/v1/workspace/jobs', 'POST', {user_id: userId, ...savedCandidate(job)})
      setWorkspace(current => ({...current, jobs: [result.job, ...current.jobs.filter(j => j.id !== result.job.id)]}))
      setSelectedJob(result.job.id)
      jump('coaching')
    } catch { Taro.showToast({title: '保存失败，请重试', icon: 'none'}) }
  }
  const completeJD = async (job: WorkspaceJob) => {
    const pending = pendingJD.current
    const text = jdDrafts[job.id] || ''
    if (!userId || pending.has(job.id)) return
    if (!text.trim()) {
      Taro.showToast({ title: '请先粘贴职位描述和任职要求', icon: 'none' })
      return
    }
    pending.add(job.id)
    setSavingJD(new Set(pending))
    const currentUser = () => pendingJD.current === pending && usePincoStore.getState().userProfile?.user_id === userId
    try {
      const res = await apiRequest<{job: WorkspaceJob}>('/api/v1/workspace/jobs/' + job.id + '/jd', 'PUT', {user_id: userId, jd_text: text})
      if (!currentUser()) return
      if (res.job?.id !== job.id) throw new Error('岗位信息不一致，请重试')
      setWorkspace(current => ({...current, jobs: current.jobs.map(j => j.id === job.id ? res.job : j)}))
      setEditingJD(id => id === job.id ? '' : id)
      setJdDrafts(current => {
        const next = {...current}
        delete next[job.id]
        return next
      })
    } catch (err: any) {
      if (currentUser()) Taro.showToast({ title: err?.message || '补充失败，请重试', icon: 'none' })
    } finally {
      pending.delete(job.id)
      if (currentUser()) setSavingJD(new Set(pending))
    }
  }
  const [cities, setCities] = useState('')
  const [strengths, setStrengths] = useState('')
  const [jobSearchDeadline, setJobSearchDeadline] = useState('')
  const [evidenceTitle, setEvidenceTitle] = useState('')
  const [evidenceSituation, setEvidenceSituation] = useState('')
  const [evidenceAction, setEvidenceAction] = useState('')
  const [evidenceResult, setEvidenceResult] = useState('')
  const [evidenceMetrics, setEvidenceMetrics] = useState('')
  const [evidenceSkills, setEvidenceSkills] = useState('')
  const [jobCompany, setJobCompany] = useState('')
  const [jobTitle, setJobTitle] = useState('')
  const [jobJd, setJobJd] = useState('')
  const [generatingJobId, setGeneratingJobId] = useState('')
  const [editingJobId, setEditingJobId] = useState('')
  const [editBullets, setEditBullets] = useState('')
  const [editOutreach, setEditOutreach] = useState('')

  const splitItems = (value: string) => value.split(/[，,、\n]/).map((item) => item.trim()).filter(Boolean)

  const [searchRole, setSearchRole] = useState('')
  const [searchCity, setSearchCity] = useState('')
  const roleOptions = brief?.roles || []
  const cityOptions = splitItems(brief?.cities || '')
  const roleIndex = Math.max(0, roleOptions.indexOf(searchRole))
  const cityIndex = Math.max(0, cityOptions.indexOf(searchCity))
  const searchPublic = () => {
    const role = roleOptions[roleIndex]
    if (!role) return
    const city = cityOptions[cityIndex] || '不限'
    Taro.navigateTo({url: '/pages/job-search/index?q=' + encodeURIComponent(role) + '&city=' + encodeURIComponent(city) + '&refresh=1'})
  }

  const ensureUserId = async () => {
    const existing = usePincoStore.getState().userProfile?.user_id
    if (existing) return existing
    await bootstrap()
    const recovered = usePincoStore.getState().userProfile?.user_id
    if (!recovered) {
      Taro.showToast({ title: '身份初始化失败，请检查网络后重试', icon: 'none', duration: 3000 })
      return ''
    }
    return recovered
  }

  const loadWorkspace = async () => {
    const n = ++workspaceRequest.current
    setLoading(true)
    setWorkspaceError(false)
    try {
      if (!userId) {
        if (!await ensureUserId() && n === workspaceRequest.current) setWorkspaceError(true)
        return
      }
      const data = await apiRequest<CareerWorkspace>(`/api/v1/workspace?user_id=${encodeURIComponent(userId)}`)
      if (n !== workspaceRequest.current || usePincoStore.getState().userProfile?.user_id !== userId) return
      setWorkspace(data)
      setTargetRoles(data.career_profile.target_roles.join('、'))
      setYears(data.career_profile.years_confirmed || data.career_profile.years_experience ? String(data.career_profile.years_experience) : '')
      setCities(data.career_profile.cities.join('、'))
      setStrengths(data.career_profile.strengths.join('、'))
      setJobSearchDeadline(data.career_profile.job_search_deadline || '')
    } catch {
      if (n === workspaceRequest.current) setWorkspaceError(true)
    } finally {
      if (n === workspaceRequest.current) setLoading(false)
    }
  }

  useEffect(() => {
    setBrief(null)
    setBriefError(false)
    setWorkspace(emptyWorkspace)
    setEditingJD('')
    setJdDrafts({})
    setSavingJD(new Set())
    setSearchCity('')
    setSearchRole('')
    loadWorkspace()
    return () => { workspaceRequest.current++; requestNo.current++; pendingJD.current = new Set() }
  }, [userId])
  useEffect(() => { if (workspace !== emptyWorkspace) refreshBrief() }, [workspace])
  useDidShow(() => { if (workspace !== emptyWorkspace) refreshBrief() })
  useEffect(() => {
    if (selectedJob && workspace.jobs.some(job => job.id === selectedJob)) jump('coaching')
  }, [selectedJob, workspace.jobs.length])
  usePullDownRefresh(() => loadWorkspace().finally(() => Taro.stopPullDownRefresh()))

  const saveProfile = async () => {
    const activeUserId = await ensureUserId()
    if (!activeUserId) return
    if (years.trim() && (!Number.isFinite(Number(years)) || Number(years) < 0 || Number(years) > 50)) {
      Taro.showToast({ title: '请输入有效工作年限', icon: 'none' })
      return
    }
    try {
      const response = await apiRequest<any>('/api/v1/workspace/profile', 'POST', {
        user_id: activeUserId,
        target_roles: splitItems(targetRoles),
        years_experience: Number(years) || 0,
        years_confirmed: !!years.trim(),
        cities: splitItems(cities),
        strengths: splitItems(strengths),
        job_search_deadline: jobSearchDeadline.trim(),
      })
      setWorkspace((current) => ({
        ...current,
        career_profile: response.career_profile,
        career_memory: response.career_memory || current.career_memory,
      }))
      Taro.showToast({ title: '目标画像已保存', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存失败', icon: 'none' })
    }
  }

  const loadCatalog = async () => {
    try {
      setCatalog(await apiRequest<Catalog>('/api/v1/careers/catalog', 'GET'))
    } catch {
      Taro.showToast({ title: '职业资料暂不可用，点击重试', icon: 'none' })
    }
  }

  const reviewMemory = async (key: string, dismiss = false) => {
    if (!userId || reviewBusy) return
    setReviewBusy(true)
    try {
      const data = await apiRequest<CareerWorkspace>('/api/v1/workspace/memory/review', 'POST', {
        user_id: userId, key, value: dismiss ? '' : memoryValue.trim(), dismiss,
      })
      setWorkspace(data)
      setMemoryKey('')
      setMemoryValue('')
      Taro.showToast({ title: dismiss ? '已忽略' : '已更新跨对话记忆', icon: 'none' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '更新失败，请重试', icon: 'none' })
    } finally { setReviewBusy(false) }
  }

  const tryRole = async (role?: RoleCard) => {
    const prompt = role
      ? '我想做一次职业体验，方向是' + role.name + '。任务：' + role.trial + ' 请给我少量模拟材料，让我自己先做。等我回答再反馈，并了解我的感受。'
      : '我想做职业探索，还不知道自己适合什么。请先从我做过的具体小事聊起，每次只问一个好回答的问题，再一起比较可能方向。'
    openConversation('general', '探索职业方向')
    await Taro.switchTab({ url: '/pages/conversation/index' })
    await seedConversation('general', prompt, role?.name || '从一次经历开始')
  }

  const forgetMemory = async (key: string) => {
    if (!userId) return
    const label = memoryLabels[key] || key
    const confirmed = await Taro.showModal({
      title: `忘记“${label}”？`,
      content: '删除后，学姐不会再用这条信息回答；如果它也在目标画像里，对应字段会一并清空。',
      confirmText: '确认忘记',
      cancelText: '保留',
    })
    if (!confirmed.confirm) return
    try {
      const response = await apiRequest<any>('/api/v1/workspace/memory/forget', 'POST', {
        user_id: userId,
        key,
      })
      setWorkspace((current) => ({
        ...current,
        career_memory: response.career_memory,
        memory_proposals: response.memory_proposals,
        career_profile: response.career_profile,
        conversation_profile: response.conversation_profile || current.conversation_profile,
      }))
      setTargetRoles(response.career_profile.target_roles.join('、'))
      setYears(response.career_profile.years_confirmed || response.career_profile.years_experience ? String(response.career_profile.years_experience) : '')
      setCities(response.career_profile.cities.join('、'))
      setStrengths(response.career_profile.strengths.join('、'))
      Taro.showToast({ title: response.removed ? '已忘记这条信息' : '这条信息已不存在', icon: 'none' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '暂时无法删除，请重试', icon: 'none' })
    }
  }

  const addEvidence = async () => {
    const activeUserId = await ensureUserId()
    if (!activeUserId) return
    const validationError = evidenceTitle.trim().length < 2 ? '证据标题至少填写 2 个字'
      : evidenceAction.trim().length < 5 ? '“你具体做了什么”至少填写 5 个字'
      : evidenceResult.trim().length < 2 ? '请填写结果；没有数字可以写可验证的现象'
      : ''
    if (validationError) {
      Taro.showToast({ title: validationError, icon: 'none', duration: 3000 })
      return
    }
    try {
      const response = await apiRequest<any>('/api/v1/workspace/evidence', 'POST', {
        user_id: activeUserId,
        title: evidenceTitle,
        situation: evidenceSituation,
        action: evidenceAction,
        result: evidenceResult,
        metrics: evidenceMetrics,
        skills: splitItems(evidenceSkills),
      })
      setWorkspace((current) => ({ ...current, evidence: [response.evidence, ...current.evidence] }))
      setEvidenceTitle(''); setEvidenceSituation(''); setEvidenceAction(''); setEvidenceResult(''); setEvidenceMetrics(''); setEvidenceSkills('')
      Taro.showToast({ title: '真实证据已保存', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '请补全证据', icon: 'none' })
    }
  }

  const addJob = async () => {
    const activeUserId = await ensureUserId()
    if (!activeUserId) return
    if (!jobCompany.trim() || !jobTitle.trim()) {
      Taro.showToast({ title: '请填写公司和岗位名称', icon: 'none' })
      return
    }
    try {
      const response = await apiRequest<any>('/api/v1/workspace/jobs', 'POST', {
        user_id: activeUserId,
        company: jobCompany,
        title: jobTitle,
        jd_text: jobJd,
        source: 'manual',
        status: 'saved',
      })
      setWorkspace((current) => ({ ...current, jobs: [response.job, ...current.jobs.filter((job) => job.id !== response.job.id)] }))
      setJobCompany(''); setJobTitle(''); setJobJd('')
      Taro.showToast({ title: '岗位已加入工作区', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存岗位失败', icon: 'none' })
    }
  }

  const generateMaterials = async (job: WorkspaceJob) => {
    if (!userId || generatingJobId) return
    setGeneratingJobId(job.id)
    try {
      const response = await apiRequest<any>(`/api/v1/workspace/jobs/${job.id}/materials`, 'POST', {
        user_id: userId,
        evidence_ids: workspace.evidence.map((item) => item.id),
      })
      setWorkspace((current) => ({
        ...current,
        jobs: current.jobs.map((item) => item.id === job.id ? { ...item, materials: response.materials } : item),
      }))
      Taro.showToast({ title: '定制材料已生成', icon: 'success' })
    } catch (error: any) {
      Taro.showModal({ title: '没有生成材料', content: error?.message || '请确认已填写完整 JD 和真实证据', showCancel: false })
    } finally {
      setGeneratingJobId('')
    }
  }

  const updateJobStatus = async (job: WorkspaceJob, status: string) => {
    if (!userId) return
    try {
      const response = await apiRequest<any>(`/api/v1/workspace/jobs/${job.id}/status`, 'POST', {
        user_id: userId,
        status,
      })
      setWorkspace((current) => ({
        ...current,
        jobs: current.jobs.map((item) => item.id === job.id ? response.job : item),
      }))
      if (response.support_action) {
        const action = response.support_action
        const result = await Taro.showModal({
          title: action.title,
          content: action.message,
          confirmText: action.action_label,
          cancelText: '先不用',
        })
        if (result.confirm) {
          openConversation('emotion', '先接住状态，再决定是否复盘')
          Taro.switchTab({ url: '/pages/conversation/index' })
          seedConversation('emotion', action.prompt, '先接住状态，再决定是否复盘')
        }
      } else {
        Taro.showToast({ title: '进度已同步云端', icon: 'none' })
      }
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '更新进度失败', icon: 'none' })
    }
  }

  const beginEditMaterials = (job: WorkspaceJob) => {
    setEditingJobId(job.id)
    setEditBullets((job.materials?.resume_bullets || []).join('\n'))
    setEditOutreach(job.materials?.outreach_message || '')
  }

  const saveMaterials = async (job: WorkspaceJob) => {
    if (!userId) return
    try {
      const response = await apiRequest<any>(`/api/v1/workspace/jobs/${job.id}/materials`, 'PUT', {
        user_id: userId,
        resume_bullets: editBullets.split('\n').map((item) => item.trim()).filter(Boolean),
        outreach_message: editOutreach.trim(),
      })
      setWorkspace((current) => ({
        ...current,
        jobs: current.jobs.map((item) => item.id === job.id ? { ...item, materials: response.materials } : item),
      }))
      setEditingJobId('')
      Taro.showToast({ title: '修改已保存到云端', icon: 'success' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '保存失败', icon: 'none' })
    }
  }

  const copyMaterials = async (job: WorkspaceJob) => {
    const materials = job.materials || {}
    const text = [
      `${job.company} · ${job.title}`,
      materials.match_summary ? `匹配判断：${materials.match_summary}` : '',
      ...(materials.resume_bullets || []).map((item: string) => `• ${item}`),
      materials.outreach_message ? `投递话术：${materials.outreach_message}` : '',
      (materials.gaps || []).length ? `待补证据：${materials.gaps.join('、')}` : '',
    ].filter(Boolean).join('\n')
    try {
      await Taro.setClipboardData({ data: text })
      const verified = await Taro.getClipboardData()
      if (verified.data !== text) throw new Error('CLIPBOARD_VERIFY_FAILED')
      Taro.showToast({ title: '岗位材料已复制', icon: 'success' })
    } catch (error) {
      console.error('[Career] copy materials failed', error)
      Taro.showToast({ title: '复制失败，请稍后重试', icon: 'none' })
    }
  }

  const submitMaterialFeedback = async (job: WorkspaceJob, rating: 'direct_use' | 'minor_edit' | 'major_rework' | 'fabricated') => {
    if (!userId) return
    const labels = { direct_use: '可直接用', minor_edit: '小改可用', major_rework: '需要重做', fabricated: '发现疑似编造' }
    try {
      const response = await apiRequest<any>(`/api/v1/workspace/jobs/${job.id}/materials/feedback`, 'POST', {
        user_id: userId,
        rating,
      })
      setWorkspace((current) => ({
        ...current,
        jobs: current.jobs.map((item) => item.id === job.id ? {
          ...item,
          materials: { ...item.materials, user_feedback: response.feedback },
        } : item),
      }))
      Taro.showToast({ title: `已记录：${labels[rating]}`, icon: 'none' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '反馈保存失败', icon: 'none' })
    }
  }

  const canPractice = () => {
    const state = usePincoStore.getState()
    if (!userId || state.userProfile?.user_id !== userId) {
      Taro.showToast({ title: '登录状态已变化，请重新打开求职进展', icon: 'none' })
      return false
    }
    if (state.isSending) {
      Taro.showToast({ title: '会话正在处理中，请稍后再试', icon: 'none' })
      return false
    }
    return true
  }

  const openPracticeTab = async () => {
    try {
      await Taro.switchTab({ url: '/pages/conversation/index' })
      return true
    } catch {
      Taro.showToast({ title: '没能打开会话，请再点一次', icon: 'none' })
      return false
    }
  }

  const practiceAgain = async (key: string, position: string, job?: WorkspaceJob) => {
    if (practicePending.current || !canPractice()) return
    const setup = { company: job?.company, jobId: job?.id, jdText: job?.jd_text }
    practicePending.current = true
    setOpeningPractice(key)
    try {
      if (!await openPracticeTab() || !canPractice()) return
      openConversation('interview', '围绕真实岗位做 10 分钟练习')
      await startInterview(position, 10, setup)
    } finally {
      practicePending.current = false
      setOpeningPractice('')
    }
  }

  const continueAgentTask = async (task: CareerAgentTask) => {
    if (task.status === 'awaiting_confirmation') {
      const reply = await Taro.showModal({
        title: task.title || '确认执行计划',
        content: task.steps.map((step, index) => (index + 1) + '. ' + step.title).join('\n') +
          (task.type === 'job_recommendation' ? '\n条件不变，最多检索 3 次。' : '\n仅生成草稿，不覆盖原简历。'),
        confirmText: '确认开始',
        cancelText: '暂不执行',
      })
      if (!reply.confirm) return
    }
    const prompt = task.status === 'awaiting_confirmation'
      ? '确认开始'
      : task.status === 'failed' ? '重试' : '继续任务'
    Taro.switchTab({ url: '/pages/conversation/index' })
    seedConversation('general', task.plan_code ? prompt + '（计划 ' + task.plan_code + '）' : prompt, `继续：${task.title}`)
  }

  const toggleLearningDay = async (day: number, completed: boolean) => {
    if (!userId || !workspace.learning_plan) return
    try {
      const response = await apiRequest<any>('/api/v1/workspace/learning-plan/progress', 'POST', {
        user_id: userId,
        plan_id: workspace.learning_plan.id,
        day,
        completed,
      })
      setWorkspace((current) => ({ ...current, learning_plan: response.learning_plan }))
      Taro.showToast({ title: completed ? '已记录今天的推进' : '已取消完成', icon: 'none' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '计划状态保存失败，请刷新重试', icon: 'none' })
    }
  }

  const publishInterviewReport = async (session: any) => {
    if (!userId || session.community_post_id) return
    const confirmed = await Taro.showModal({
      title: '匿名发布练习复盘？',
      content: '只发布结构化分数、做得好的、优先改进和下一次练习；不会公开你的原始回答、姓名或会话全文。',
      confirmText: '匿名发布',
      cancelText: '先不发',
    })
    if (!confirmed.confirm) return
    try {
      const response = await apiRequest<any>(`/api/v1/interview/practice/${session.id}/publish`, 'POST', { user_id: userId })
      setWorkspace((current) => ({
        ...current,
        interview_sessions: current.interview_sessions.map((item) => item.id === session.id ? {
          ...item,
          community_post_id: response.post.id,
        } : item),
      }))
      Taro.showToast({ title: response.created ? '匿名复盘已发布' : '这条复盘已经发布过', icon: 'none' })
    } catch (error: any) {
      Taro.showToast({ title: error?.message || '发布失败，报告仍保留', icon: 'none' })
    }
  }

  const completedSessions = workspace.interview_sessions.filter((item) => item.status === 'completed' && item.report)
  const latestScore = Number(completedSessions[0]?.report?.overall_score || 0)
  const previousScore = Number(completedSessions[1]?.report?.overall_score || 0)
  const sortedAgentTasks = [...(workspace.agent_tasks || [])]
    .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
  const activeAgentTask = sortedAgentTasks.find((task) => ['awaiting_confirmation', 'awaiting_input', 'running', 'failed'].includes(task.status))
  const visibleAgentTasks = [
    ...(activeAgentTask ? [activeAgentTask] : []),
    ...sortedAgentTasks.filter((task) => ['completed', 'no_results'].includes(task.status)).slice(0, 3),
  ]

  const displayedJobs = [...workspace.jobs].sort((a,b) => Number(b.id === selectedJob) - Number(a.id === selectedJob))
  return (
    <ScrollView className={styles.page} scrollY scrollIntoView={anchor || undefined}>
      <View className={styles.body}>
      <View className={styles.hero}>
        <Text className={styles.heroTitle}>我的求职进展</Text>
        <Text className={styles.heroDesc}>从第一份工作到下一次成长。选一个方向，看市场需要什么，再用你的经历练习。</Text>
        <View className={styles.steps}>
          <Text onClick={() => { jump('explore'); if (!catalog) loadCatalog() }}>职业探索</Text>
          <Text onClick={() => Taro.navigateTo({url: '/pages/job-search/index'})}>岗位匹配</Text>
          <Text onClick={() => jump('coaching')}>岗位辅导</Text>
        </View>
      </View>
      <View className={styles.card}>
        <Text className={styles.title}>你的下一步</Text>
        {brief && <View className={styles.secondaryButton} onClick={async () => {
          try {
            await apiRequest('/api/v1/workspace/briefing', 'POST', {user_id: userId, watch: brief.watch === false})
            await refreshBrief()
          } catch { Taro.showToast({title: '更新失败，请重试', icon: 'none'}) }
        }}><Text>{brief.watch === false ? '开启会话内岗位与进度提醒' : '关闭会话内岗位与进度提醒'}</Text></View>}
        <Text className={styles.desc}>只在小程序内显示。手动设置的到期提醒单独保留。</Text>
        {workspaceError && <View className={styles.secondaryButton} onClick={loadWorkspace}><Text>工作台同步失败，点此重试</Text></View>}
        {briefError && <Text className={styles.taskFailure} onClick={refreshBrief}>未能获取岗位动态，点击重试</Text>}
        {brief?.next && <View className={styles.next} onClick={() => { setSelectedJob(brief.next!.job_id); jump('coaching') }}>
          <Text className={styles.itemTitle}>{brief.next.title} · {jobStatuses.find(s => s[0] === brief.next?.status)?.[1]}</Text>
          <Text className={styles.itemText}>{brief.next.conflicts[0] || brief.next.exercise}</Text>
          <Text className={styles.taskStep}>继续这个岗位 →</Text>
        </View>}
        {brief && <Text className={styles.desc}>你记录过的岗位 · 投递 {brief.progress.applied}　面试 {brief.progress.interview}　Offer {brief.progress.offer}　未通过 {brief.progress.rejected}</Text>}
        {brief && brief.roles.length === 0 && <Text className={styles.itemText}>还没定目标，可以先试做一项任务。保存方向后，每次打开都会按你的条件查找机会。</Text>}
        {brief && brief.roles.length > 0 && <View>
          <Text className={styles.itemTitle}>{brief.roles.join('、')} · {brief.cities || '不限城市'}</Text>
          {brief.sample_size > 0 && <Text className={styles.desc}>近 48 小时收录 {brief.sample_size} 条相关详情，包含已保存的岗位。关键词次数仅代表这批样本。</Text>}
          <View className={styles.signals}>{brief.signals.map(x => <Text key={x.term}>{x.term} · {x.count}</Text>)}</View>
          {brief.candidates.map(job => <View key={job.url} className={styles.item}>
            <Text className={styles.itemTitle}>{job.title}</Text>
            <Text className={styles.desc}>{job.company} · {job.location} · {job.retrieved_at?.slice(0,10)} · 在招待核</Text>
            <Text className={styles.itemText}>{job.summary}</Text>
            {!!job.assessment?.evidence_links.length && <Text className={styles.taskStep}>你的经历也提到 {job.assessment.evidence_links.map(x => x.term).join('、')}</Text>}
            {!!job.assessment?.check.length && <Text className={styles.taskNotice}>需核实 · {job.assessment.check.join('；')}</Text>}
            {job.url && <Text className={styles.taskStep} onClick={() => Taro.setClipboardData({ data: job.url! })}>复制原始岗位链接</Text>}
            <View className={styles.secondaryButton} onClick={() => saveFromBrief(job)}><Text>保存并进入岗位辅导</Text></View>
          </View>)}
          {!brief.candidates.length && <View className={styles.matchEmpty}>
            <Text className={styles.itemText}>{emptyBriefText(brief)}</Text>
            {roleOptions.length > 1 && <Picker mode="selector" range={roleOptions} value={roleIndex}
              onChange={e => setSearchRole(roleOptions[Number(e.detail.value)])}>
              <Text className={styles.choice}>补搜方向 · {roleOptions[roleIndex]} ▾</Text>
            </Picker>}
            {cityOptions.length > 1 && <Picker mode="selector" range={cityOptions} value={cityIndex}
              onChange={e => setSearchCity(cityOptions[Number(e.detail.value)])}>
              <Text className={styles.choice}>补搜城市 · {cityOptions[cityIndex]} ▾</Text>
            </Picker>}
            <View className={styles.button} onClick={searchPublic}><Text>补搜公开岗位 · {cityOptions[cityIndex] || '不限城市'} {roleOptions[roleIndex]}</Text></View>
            <View className={styles.matchActions}>
              <Text onClick={() => jump('profile')}>调整求职条件</Text>
              <Text onClick={() => jump('coaching')}>{brief.empty_reason === 'saved' ? '查看已保存岗位' : '粘贴已有 JD'}</Text>
            </View>
          </View>}
          {brief.examples.map(ex => <View className={styles.item} key={ex.url} onClick={() => Taro.setClipboardData({data: ex.url})}>
            <Text className={styles.itemTitle}>历史参考 · {ex.title}</Text>
            <Text className={styles.itemText}>{ex.company} · {ex.location} · {ex.requirements}</Text>
            <Text className={styles.desc}>仅供对照，在招状态未知。点击复制原始链接</Text>
          </View>)}
        </View>}
        <View className={styles.secondaryButton} onClick={() => jump('profile')}><Text>设置方向、城市和经验 →</Text></View>
      </View>
      <View id="explore" className={styles.card}>
        <Text className={styles.title}>职业探索 · AI 方向体验</Text>
        <Text className={styles.desc}>不需要实习经历。这里展示典型任务，不代表公司正在招人。</Text>
        <View className={styles.button} onClick={() => tryRole()}><Text>还没方向，从我的经历聊起</Text></View>
        {!catalog && <View className={styles.secondaryButton} onClick={loadCatalog}><Text>看产品、运营、算法和研发岗位</Text></View>}
        {catalog && <View className={styles.statusRow}>
          {['产品', '运营', '算法', '研发'].map(f => <View key={f} className={styles.secondaryButton} onClick={() => setFamily(f)}><Text>{family === f ? '✓ ' : ''}{f}</Text></View>)}
        </View>}
        {catalog?.roles.filter(r => r.family === family).map(role => (
          <View key={role.name} className={styles.item}>
            <Text className={styles.itemTitle}>{role.name}</Text>
            <Text className={styles.itemText}>{role.daily}</Text>
            <Text className={styles.desc}>{role.tradeoff}</Text>
            {role.growth && <Text className={styles.itemText}>成长方向 · {role.growth}。{role.exercise}</Text>}
            {role.examples?.map(id => <Text key={id} className={styles.itemText} onClick={() => Taro.setClipboardData({data: catalog.sources[id].url})}>
              社招案例 · {catalog.sources[id].name} · {catalog.sources[id].requirements}（点此复制来源）
            </Text>)}
            <Text className={styles.itemText}>试一试 · {role.trial}</Text>
            <View className={styles.secondaryButton} onClick={() => tryRole(role)}><Text>开始模拟任务</Text></View>
            <View className={styles.secondaryButton} onClick={() => Taro.navigateTo({ url: '/pages/job-search/index?q=' + encodeURIComponent(role.name) })}><Text>查看相关招聘</Text></View>
            {role.sources.map(id => <View key={id} onClick={() => Taro.setClipboardData({ data: catalog.sources[id].url })}>
              <Text className={styles.desc}>复制来源 · {catalog.sources[id].name}</Text>
            </View>)}
          </View>
        ))}
      </View>
      <View className={styles.card}>
        <Text className={styles.title}>求职 Agent 任务</Text>
        <Text className={styles.desc}>计划、执行进度和待补信息会保存在这里；离开页面后也可以继续。</Text>
        {visibleAgentTasks.length === 0 && (
          <View className={styles.taskEmpty}>
            <Text className={styles.itemText}>还没有保存的多步任务。可以先让 Pinco 按你的背景推荐岗位，再一起筛选投递优先级。</Text>
            <View className={styles.secondaryButton} onClick={() => {
              Taro.switchTab({ url: '/pages/conversation/index' })
              seedConversation('general', '请按我的背景推荐岗位并给出投递优先级。', '开始岗位推荐计划')
            }}><Text>开始岗位推荐计划</Text></View>
          </View>
        )}
        {visibleAgentTasks.map((task) => {
          const steps = task.steps || []
          const completedSteps = steps.filter((step) => step.status === 'completed').length
          const canResume = !['completed', 'no_results'].includes(task.status)
          return (
            <View key={task.id} className={styles.taskItem}>
              <View className={styles.taskHeading}>
                <Text className={styles.itemTitle}>{task.title || '求职任务'}</Text>
                <Text className={`${styles.taskStatus} ${task.status === 'failed' ? styles.taskStatusFailed : ''}`}>
                  {task.outcome === 'partial' ? '部分达成' : agentTaskStatusLabels[task.status] || task.status}
                </Text>
              </View>
              {task.plan_source === 'fixed_recovery_plan' && <Text className={styles.taskNotice}>个性化规划暂不可用；当前使用受限标准计划，执行仍会逐步校验。</Text>}
              {steps.length > 0 && <Text className={styles.itemText}>步骤进度：{completedSteps}/{steps.length} 完成</Text>}
              {steps.filter((step) => step.status === 'completed').slice(-3).map((step) => (
                <Text key={step.id} className={styles.taskStep}>✓ {step.title}</Text>
              ))}
              {task.status === 'no_results' && <Text className={styles.taskNotice}>{task.type === 'jd_resume' ? '没有通过核验的简历要点，请补充经历后重新发起。' : '没有符合条件的可核验岗位，可调整目标后重新发起。'}</Text>}
              {task.missing_inputs?.length ? <Text className={styles.taskNotice}>待补充：{task.missing_inputs.join('、')}</Text> : null}
              {task.failure?.message && <Text className={styles.taskFailure}>上次未完成：{task.failure.message}</Text>}
              {canResume && <View className={styles.secondaryButton} onClick={() => continueAgentTask(task)}>
                <Text>{task.status === 'awaiting_confirmation' ? '查看计划并确认' : task.status === 'failed' ? '重试此任务' : task.status === 'awaiting_input' ? '查看待补信息' : '继续此任务'}</Text>
              </View>}
            </View>
          )
        })}
      </View>

      <View id="profile" className={styles.card}>
        <Text className={styles.title}>目标画像</Text>
        <Textarea className={styles.input} value={targetRoles} onInput={(e) => setTargetRoles(e.detail.value)} placeholder="目标岗位可暂不填，多个方向用逗号分隔" autoHeight />
        <Textarea className={styles.input} value={years} onInput={(e) => setYears(e.detail.value)} placeholder="工作年限，0 表示应届，留空表示未知" autoHeight />
        <Textarea className={styles.input} value={cities} onInput={(e) => setCities(e.detail.value)} placeholder="目标城市" autoHeight />
        <Textarea className={styles.input} value={strengths} onInput={(e) => setStrengths(e.detail.value)} placeholder="已验证的优势/技能" autoHeight />
        <Textarea className={styles.input} value={jobSearchDeadline} onInput={(e) => setJobSearchDeadline(e.detail.value)} placeholder="希望多久进入下一轮/拿到 Offer，例如：30 天内" maxlength={40} autoHeight />
        <View className={styles.button} onClick={saveProfile}><Text>保存目标画像</Text></View>
      </View>

      <View className={styles.card}>
        <Text className={styles.title}>学姐记住的职业信息</Text>
        <Text className={styles.desc}>只保存求职有用的非敏感信息。你可以随时查看和删除；目标画像是更高优先级的明确设置。</Text>
        <Text className={styles.desc}>以下待确认内容不会用于新对话。保存后可跨对话使用，修改会替换同一项。忘记不会删除聊天原文。</Text>
        {Object.entries(workspace.memory_proposals || {}).map(([key, proposal]) => (
          <View key={key} className={styles.item}>
            <Text className={styles.itemTitle}>待确认 · {memoryLabels[key]}</Text>
            <Text className={styles.itemText}>{proposal.value}</Text>
            {workspace.career_memory?.[key] && <Text className={styles.desc}>原记录：{workspace.career_memory[key].value}</Text>}
            <View className={styles.statusRow}>
              <View className={styles.secondaryButton} onClick={() => { setMemoryKey(key); setMemoryValue(proposal.value) }}><Text>核对原话</Text></View>
              <View className={styles.secondaryButton} onClick={() => reviewMemory(key, true)}><Text>忽略</Text></View>
            </View>
          </View>
        ))}
        <View className={styles.secondaryButton} onClick={async () => {
          const keys = Object.keys(seekerLabels)
          try {
            const { tapIndex } = await Taro.showActionSheet({ itemList: keys.slice(0, 5).map(k => seekerLabels[k]).concat('探索与体验') })
            let idx = tapIndex
            if (idx === 5) idx += (await Taro.showActionSheet({ itemList: keys.slice(5).map(k => seekerLabels[k]) })).tapIndex
            setMemoryKey(keys[idx])
            setMemoryValue(workspace.career_memory?.[keys[idx]]?.value || '')
          } catch { /* user closed selection */ }
        }}><Text>添加或修改偏好与经历</Text></View>
        {!!memoryKey && <View className={styles.item}>
          <Text className={styles.itemTitle}>{memoryLabels[memoryKey]}</Text>
          <Textarea autoHeight maxlength={180} className={styles.input} value={memoryValue} onInput={e => setMemoryValue(e.detail.value)} placeholder="仅填写职业信息，避免个人隐私" />
          <View className={styles.button} onClick={() => reviewMemory(memoryKey)}><Text>确认用于后续对话</Text></View>
          <View className={styles.secondaryButton} onClick={() => { setMemoryKey(''); setMemoryValue('') }}><Text>取消</Text></View>
        </View>}
        {Object.keys(workspace.career_memory || {}).length === 0 && <Text className={styles.itemText}>目前还没有职业记忆。</Text>}
        {Object.entries(workspace.career_memory || {}).map(([key, item]) => (
          <View key={key} className={styles.item}>
            <Text className={styles.itemTitle}>{memoryLabels[key] || key}</Text>
            <Text className={styles.itemText}>{item.value}</Text>
            <View className={styles.secondaryButton} onClick={() => forgetMemory(key)}><Text>忘记这条</Text></View>
          </View>
        ))}
        {Object.entries(workspace.conversation_profile?.fields || {}).map(([key, item]) => (
          <View key={`conversation-${key}`} className={styles.item}>
            <Text className={styles.itemTitle}>{conversationProfileLabels[key] || key} · {item.status === 'assumption' ? '学姐的假设，可纠正' : item.status === 'inferred' ? '本轮意图' : '你确认过'}</Text>
            <Text className={styles.itemText}>{item.value}</Text>
            <View className={styles.secondaryButton} onClick={() => forgetMemory(key)}><Text>忘记这条</Text></View>
          </View>
        ))}
        {(workspace.conversation_profile?.assumptions || []).length > 0 && <Text className={styles.desc}>当前假设：{workspace.conversation_profile?.assumptions?.join('；')}</Text>}
        {(workspace.conversation_profile?.user_declined_to_answer || []).length > 0 && <Text className={styles.desc}>你选择暂不回答：{workspace.conversation_profile?.user_declined_to_answer?.map((key) => conversationProfileLabels[key] || key).join('、')}；学姐不会重复追问。</Text>}
        {workspace.conversation_profile?.summary && <Text className={styles.desc}>最近对话摘要：{workspace.conversation_profile.summary}</Text>}
      </View>

      <View className={styles.card}>
        <Text className={styles.title}>AI 岗能力雷达</Text>
        <Text className={styles.desc}>{workspace.capability_radar?.disclaimer || '完成真实证据、简历诊断和面试练习后逐步形成。'}</Text>
        {workspace.capability_radar?.competency_version && <Text className={styles.itemText}>认知体系版本：{workspace.capability_radar.competency_version}</Text>}
        {workspace.capability_radar?.target_track && <Text className={styles.itemText}>当前目标方向：{workspace.capability_radar.target_track}</Text>}
        {workspace.capability_radar?.next_gap && <Text className={styles.itemText}>下一证据缺口：{workspace.capability_radar.next_gap.label} · {workspace.capability_radar.next_gap.score}分{workspace.capability_radar.next_gap.suggestion ? ` · ${workspace.capability_radar.next_gap.suggestion}` : ''}</Text>}
        {(workspace.capability_radar?.dimensions || []).map((dimension) => (
          <View key={dimension.key} className={styles.item}>
            <Text className={styles.itemTitle}>{dimension.label} · {dimension.score}</Text>
            <Text className={styles.itemText}>数据来源：{dimension.source}</Text>
          </View>
        ))}
      </View>

      {workspace.learning_plan && (
        <View className={styles.card}>
          <Text className={styles.title}>本周 7 天证据补缺</Text>
          <Text className={styles.desc}>{workspace.learning_plan.disclaimer}</Text>
          <Text className={styles.itemTitle}>目标：补强“{workspace.learning_plan.focus_dimension.label}” · 已完成 {workspace.learning_plan.completed_count}/7</Text>
          <Text className={styles.itemText}>本周产出：{workspace.learning_plan.target_output}</Text>
          <Text className={styles.itemText}>下一批岗位策略：{workspace.learning_plan.next_batch_strategy}</Text>
          {workspace.learning_plan.days.map((item) => (
            <View key={item.day} className={styles.item}>
              <Text className={styles.itemTitle}>第 {item.day} 天 · {item.title}</Text>
              <Text className={styles.itemText}>{item.action}</Text>
              <Text className={styles.itemText}>应留下：{item.evidence_output}</Text>
              <View className={`${styles.secondaryButton} ${item.completed ? styles.statusChipActive : ''}`} onClick={() => toggleLearningDay(item.day, !item.completed)}>
                <Text>{item.completed ? '✓ 已完成，点击撤销' : '完成后点这里记录'}</Text>
              </View>
            </View>
          ))}
        </View>
      )}

      <View className={styles.card}>
        <Text className={styles.title}>求职证据库 · 添加一条真实证据</Text>
        <Text className={styles.desc}>只使用你确认过的项目或校园经历。模拟任务只用于练习，Pinco 不会替你编经历。</Text>
        <Text className={styles.desc}>用简化 STAR 记录，结果不知道数字可以留空，不能猜。</Text>
        <Textarea className={styles.input} value={evidenceTitle} onInput={(e) => setEvidenceTitle(e.detail.value)} placeholder="证据标题：例如独立推动推荐页改版" autoHeight />
        <Textarea className={styles.input} value={evidenceSituation} onInput={(e) => setEvidenceSituation(e.detail.value)} placeholder="当时背景/目标" autoHeight />
        <Textarea className={styles.input} value={evidenceAction} onInput={(e) => setEvidenceAction(e.detail.value)} placeholder="你具体做了什么（必填）" autoHeight />
        <Textarea className={styles.input} value={evidenceResult} onInput={(e) => setEvidenceResult(e.detail.value)} placeholder="结果/影响（必填）" autoHeight />
        <Textarea className={styles.input} value={evidenceMetrics} onInput={(e) => setEvidenceMetrics(e.detail.value)} placeholder="可验证数字或证据链接（可空）" autoHeight />
        <Textarea className={styles.input} value={evidenceSkills} onInput={(e) => setEvidenceSkills(e.detail.value)} placeholder="体现的技能" autoHeight />
        <View className={styles.button} onClick={addEvidence}><Text>保存真实证据</Text></View>
        {workspace.evidence.map((item) => (
          <View key={item.id} className={styles.item}>
            <Text className={styles.itemTitle}>{item.title}</Text>
            <Text className={styles.itemText}>行动：{item.action}</Text>
            <Text className={styles.itemText}>结果：{item.result}{item.metrics ? ` · ${item.metrics}` : ''}</Text>
          </View>
        ))}
      </View>

      <View className={styles.card}>
        <Text className={styles.title}>简历诊断记录</Text>
        <Text className={styles.desc}>只保存诊断结构，不保存上传文件原文。模型调用失败时不会生成记录或固定分数。</Text>
        {workspace.resume_analyses.length === 0 && <Text className={styles.itemText}>还没有成功的简历诊断。</Text>}
        {workspace.resume_analyses.map((analysis) => (
          <View key={analysis.id} className={styles.item}>
            <Text className={styles.itemTitle}>{analysis.filename} · {analysis.score}分</Text>
            <Text className={styles.itemText}>{analysis.summary}</Text>
            <Text className={styles.itemText}>优先改进：{(analysis.weaknesses || []).join('、')}</Text>
          </View>
        ))}
      </View>

      <View id="coaching" className={styles.card}>
        <Text className={styles.title}>岗位辅导 · 岗位与定制材料</Text>
        <Textarea className={styles.input} value={jobCompany} onInput={(e) => setJobCompany(e.detail.value)} placeholder="公司" autoHeight />
        <Textarea className={styles.input} value={jobTitle} onInput={(e) => setJobTitle(e.detail.value)} placeholder="岗位" autoHeight />
        <Textarea className={styles.input} value={jobJd} onInput={(e) => setJobJd(e.detail.value)} placeholder="粘贴完整 JD" maxlength={10000} autoHeight />
        <View className={styles.button} onClick={addJob}><Text>加入岗位工作区</Text></View>
        {displayedJobs.map((job) => (
          <View key={job.id} className={styles.item}>
            <Text className={styles.itemTitle}>{job.company} · {job.title}</Text>
            <Text className={styles.itemText}>状态：{jobStatuses.find(x => x[0] === job.status)?.[1]} · 来源：{job.source}</Text>
            {job.source_url && <Text className={styles.taskStep} onClick={() => Taro.setClipboardData({ data: job.source_url! })}>复制原始链接 · {job.source_checked_at?.slice(0,10) || '时间未知'} · 在招待核</Text>}
            {job.summary && <Text className={styles.itemText}>来源摘要 · {job.summary}</Text>}
            {job.salary_range && <Text className={styles.itemText}>薪酬 · {job.salary_range}</Text>}
            {!!job.outcomes?.length && <Text className={styles.itemText}>{job.outcomes.map(e => jobStatuses.find(x => x[0] === e.status)?.[1]).join(' → ')}</Text>}
            {(!job.jd_text || (!!job.source_url && job.jd_kind !== 'user_text')) && <View>
              <Text className={styles.taskNotice}>请核对岗位原文。摘要仅供初筛，补全后可生成材料和练习。</Text>
              {editingJD !== job.id ? <View className={styles.secondaryButton} onClick={() => setEditingJD(job.id)}><Text>补充完整 JD</Text></View> : <View>
                <Textarea className={styles.input} value={jdDrafts[job.id] || ''} disabled={savingJD.has(job.id)}
                  onInput={e => {
                    const value = e.detail.value
                    if (!pendingJD.current.has(job.id)) setJdDrafts(current => ({...current, [job.id]: value}))
                  }} maxlength={12000} placeholder="粘贴职位描述和任职要求" autoHeight />
                <View className={styles.button} onClick={() => completeJD(job)}><Text>{savingJD.has(job.id) ? '正在保存…' : '确认原文'}</Text></View>
              </View>}
            </View>}
            <ScrollView className={styles.statusScroller} scrollX>
              <View className={styles.statusRow}>
                {jobStatuses.map(([status, label]) => (
                  <View key={status} className={`${styles.statusChip} ${job.status === status ? styles.statusChipActive : ''}`} onClick={() => updateJobStatus(job, status)}><Text>{label}</Text></View>
                ))}
              </View>
            </ScrollView>
            {!!job.jd_text && (!job.source_url || job.jd_kind === 'user_text') && <View>
            <View className={styles.secondaryButton} onClick={() => generateMaterials(job)}><Text>{generatingJobId === job.id ? '生成中...' : '用证据生成定制材料'}</Text></View>
            <View className={styles.secondaryButton} onClick={() => practiceAgain('job:' + job.id, job.title, job)}>
              <Text>{openingPractice === 'job:' + job.id ? '正在打开会话…' : '围绕这个岗位练10分钟'}</Text>
            </View>
            </View>}
            {job.materials?.match_summary && <Text className={styles.materialText}>匹配判断：{job.materials.match_summary}</Text>}
            {job.materials?.fit_decision && <Text className={styles.itemTitle}>投递建议：{job.materials.fit_decision === 'GO' ? '建议投递' : job.materials.fit_decision === 'MAYBE' ? '补关键证据后再投' : '暂不建议投递'}</Text>}
            {(job.materials?.fit_reasons || []).map((reason: string, index: number) => <Text key={`fit-${index}`} className={styles.materialText}>判断依据：{reason}</Text>)}
            {(job.materials?.resume_bullets || []).map((bullet: string, index: number) => <Text key={index} className={styles.materialText}>• {bullet}</Text>)}
            {job.materials?.outreach_message && <Text className={styles.materialText}>投递话术：{job.materials.outreach_message}</Text>}
            {(job.materials?.gaps || []).length > 0 && <Text className={styles.materialText}>待补证据：{job.materials?.gaps?.join('、')}</Text>}
            {job.materials?.match_summary && editingJobId !== job.id && (
              <View className={styles.statusRow}>
                <View className={styles.secondaryButton} onClick={() => beginEditMaterials(job)}><Text>审阅并修改</Text></View>
                <View className={styles.secondaryButton} onClick={() => copyMaterials(job)}><Text>复制导出</Text></View>
              </View>
            )}
            {job.materials?.generated_at && (
              <View className={styles.item}>
                <Text className={styles.itemText}>这份材料对你真实有多大帮助？反馈会进入 PMF 质量与编造护栏，不影响你的内容。</Text>
                <View className={styles.statusRow}>
                  {([
                    ['direct_use', '可直接用'], ['minor_edit', '小改可用'], ['major_rework', '需要重做'], ['fabricated', '疑似编造'],
                  ] as const).map(([rating, label]) => (
                    <View key={rating} className={`${styles.statusChip} ${job.materials?.user_feedback?.rating === rating ? styles.statusChipActive : ''}`} onClick={() => submitMaterialFeedback(job, rating)}><Text>{label}</Text></View>
                  ))}
                </View>
              </View>
            )}
            {editingJobId === job.id && (
              <View className={styles.item}>
                <Text className={styles.itemText}>每行一条简历要点。请删除任何你无法证明的内容。</Text>
                <Textarea className={styles.input} value={editBullets} onInput={(e) => setEditBullets(e.detail.value)} maxlength={4000} autoHeight />
                <Textarea className={styles.input} value={editOutreach} onInput={(e) => setEditOutreach(e.detail.value)} maxlength={1000} autoHeight />
                <View className={styles.button} onClick={() => saveMaterials(job)}><Text>保存修改</Text></View>
                <View className={styles.secondaryButton} onClick={() => setEditingJobId('')}><Text>取消</Text></View>
              </View>
            )}
          </View>
        ))}
      </View>

      <View className={styles.card}>
        <Text className={styles.title}>面试练习进步</Text>
        <Text className={styles.desc}>每次练习都来自真实模型评分。分数只用于纵向比较自己的表达，不代表真实录用概率。</Text>
        {completedSessions.length >= 2 && (
          <View className={styles.scoreSummary}>
            <Text className={styles.scoreValue}>{latestScore}</Text>
            <Text className={styles.scoreDelta}>{latestScore >= previousScore ? '+' : ''}{latestScore - previousScore} 较上次</Text>
          </View>
        )}
        {completedSessions.length === 0 && <Text className={styles.itemText}>还没有完成的练习报告。可从会话页选择 5/10/20/30 分钟开始。</Text>}
        {completedSessions.map((session) => (
          <View key={session.id} className={styles.item}>
            <Text className={styles.itemTitle}>{session.position} · {session.duration_minutes}分钟 · {session.report.overall_score}分</Text>
            {session.company && <Text className={styles.itemText}>{session.company}{session.interview_round ? ` · ${session.interview_round}` : ''}{session.interview_date ? ` · ${session.interview_date}` : ''}</Text>}
            {session.mode && <Text className={styles.itemText}>模式：{session.mode} · 题目来源：{(session.question_sources || []).join('、')}</Text>}
            {session.report.dimension_scores && <Text className={styles.itemText}>六维：{Object.entries(session.report.dimension_scores).map(([key, value]) => `${interviewDimensionLabels[key] || key} ${value}`).join(' · ')}</Text>}
            <Text className={styles.itemText}>做得好：{(session.report.strengths || []).join('、') || '报告未提供'}</Text>
            <Text className={styles.itemText}>下一步：{session.report.next_drill || (session.report.improvements || []).join('、')}</Text>
            <View className={styles.secondaryButton} onClick={() => practiceAgain('session:' + session.id, session.position, workspace.jobs.find((job) => job.id === session.job_id))}>
              <Text>{openingPractice === 'session:' + session.id ? '正在打开会话…' : '再练10分钟'}</Text>
            </View>
            <View className={styles.secondaryButton} onClick={() => publishInterviewReport(session)}><Text>{session.community_post_id ? '✓ 已匿名发布到学社' : '匿名发布结构化复盘'}</Text></View>
          </View>
        ))}
      </View>
      <Text className={styles.footer}>{loading ? '正在同步云端工作区...' : '岗位、证据和材料会随你的微信用户态同步'}</Text>
      </View>
    </ScrollView>
  )
}

export default CareerPage
