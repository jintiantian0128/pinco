import type { CareerGuide, ConversationScenario, MessageItem } from '@/types/pinco'

export interface Entry {
  title: string
  scenario?: ConversationScenario
  kind?: 'search' | 'target_job' | 'resume' | 'interview' | 'evidence_new' | 'evidence_direction' | 'progress' | 'jd'
  prompt?: string
}

const chat = (title: string, prompt: string, scenario: ConversationScenario = 'general'): Entry => ({ title, prompt, scenario })
const action = (title: string, kind: Entry['kind']): Entry => ({ title, kind })
const explore = action('我还不知道适合做什么', 'evidence_direction')
const student = chat('没有实习经历，怎么开始？', '我想从零开始做职业探索。请用一件校园或生活小事帮我发现可迁移的能力，先别问目标岗位。')
const change = chat('我想转行，怎么判断可行性？', '请帮我做职业转型规划，结合我的经历比较两个方向的日常工作、门槛和一次可以尝试的小任务。')
const seek = action('看看适合我的工作机会', 'search')
const jd = action('我已经有目标岗位', 'target_job')
const resume = action('从零开始写简历', 'evidence_new')
const upload = action('用现有简历做诊断', 'resume')
const growth = chat('我想在现在的工作中成长', '暂时不换工作，想梳理在岗成长路径。先了解一个具体瓶颈，用下一个项目验证成长。')
const support = chat('我想聊聊最近的困惑', '我在求职或工作中卡住了。请先听我说，暂时不用给建议。', 'emotion')
const interview = action('练一轮模拟面试', 'interview')
const review = chat('复盘刚结束的面试', '请陪我复盘面试，从一道实际问题开始，区分对方的明确反馈和我的猜测。')
const refine = chat('针对岗位改简历', '请根据上面的岗位要求和我确认过的经历，分析简历应该突出什么。缺少原文时先请我补充，不虚构经历。')
const gap = chat('分析能力差距', '对照刚才讨论的方向，列出我已有的证据、还需要核实的能力和一项能补充证据的练习。')
const plan = chat('制定成长计划', '请把刚才讨论的方向拆成一个四周成长计划，每周只做一件事，给出一个可检查的产出。')
const feedback = chat('投递没有回复怎么办？', '帮我复盘投递漏斗，区分已知事实和待验证的原因，设计下一批投递的对照尝试。')
const offer = chat('怎么比较 Offer 和谈薪？', '帮我比较 Offer 和职业成长空间，信息不足时先确认最重要的一个条件。')
const progress = action('查看我的求职进展', 'progress')
const stages: Record<string, Entry[]> = {
  start: [explore, seek, jd, growth, support],
  graduate: [student, resume, explore, seek],
  growth: [growth, change, gap, support],
  resume: [seek, refine, feedback, jd],
  target: [seek, gap, upload, plan],
  saved: [progress, refine, interview, seek],
  applied: [interview, feedback, progress, seek],
  interview: [progress, interview, review, offer],
  rejected: [review, support, gap, seek],
  offer: [offer, growth, progress],
}

export const entriesFor = (stage?: string) => stages[stage || 'start'] || stages.start

export const afterReply = (message: MessageItem, scenario: ConversationScenario, hasJobs: boolean): Entry[] => {
  if (message.role !== 'assistant' || message.id === 'welcome' || message.transient ||
      message.quickActions?.length || scenario === 'emotion' || message.awaitingAnswer) return []
  if (hasJobs) return [action('解读已有 JD', 'jd'), progress]
  const kind: CareerGuide['kind'] | undefined = message.guide?.kind
  if (kind === 'match') return [seek, jd]
  if (kind === 'growth') return [plan, gap, support]
  if (message.type === 'interview') return [review, progress]
  if (message.type === 'resume' || message.type === 'analysis') return [seek, jd]
  if (message.type === 'jd' || kind === 'coach') return [refine, interview, progress]
  if (kind === 'explore') return [gap, plan, seek]
  return []
}
