import type { JobSearchResult, JobSearchResponse, MarketBriefing } from '@/types/pinco'

export const savedCandidate = (job: JobSearchResult) => ({
  title: job.title, company: job.company, location: job.location,
  source: job.source || job.platform || '网络', source_url: job.url,
  summary: job.summary, requirements: job.requirements, jd_description: job.jd_description,
  salary_range: job.salary_range || job.salary, retrieved_at: job.retrieved_at,
  status: 'saved', jd_text: '',
})

export const buildJobSearchPrompt = (query = '') => {
  const normalized = query.trim()
  if (normalized) {
    return `请帮我实时搜索“${normalized}”相关岗位。结合你记得的职业背景说明匹配点和缺口；只引用本次搜索返回的职位、来源和链接，明确这是待核验候选，不保证仍在招聘。没有结果就直接说没有找到，不要编造。若城市或年限会显著影响结果且我没说，再先问我一个关键问题。`
  }
  return '我想找适合自己的真实岗位。请先结合你记得的职业信息，只问我最关键的缺失条件（岗位方向、城市或工作年限）；信息足够后再查找带原始来源链接的岗位，并说明匹配点和缺口。搜索无结果就直说，不要编造职位或招聘状态。'
}


export function emptyBriefText(brief: MarketBriefing): string {
  switch (brief.empty_reason) {
    case 'no_details': return '近 48 小时内，所选地区还没有可核验的岗位详情。可以补搜公开来源。'
    case 'no_match': return '近 48 小时收录了所选地区的岗位，暂时没有匹配这个方向的详情。'
    case 'experience': return '找到的相关岗位与档案里的工作年限或校招要求不符。可以核对档案，或在搜索页临时调整年限。'
    case 'saved': return '符合条件的岗位都已保存，可到岗位辅导继续准备。'
    case 'conflict': return '其余岗位的硬性要求与档案有冲突，可核对学历等条件。'
    default: return '暂时没有新的推荐。可补搜公开来源，或粘贴你已有的岗位描述。'
  }
}

export function searchFeedback(analysis: JobSearchResponse['query_analysis'], hasResults: boolean) {
  if (!hasResults && analysis?.status === 'sources_unavailable') return analysis.message || '公开岗位来源暂不可用，本次检索未完成，请稍后重试。'
  if (!hasResults && analysis?.status === 'partial_no_qualified_candidates') return analysis.message || '部分来源暂不可用，本次未获得可核验候选，请稍后重试。'
  const sources = (analysis?.providers || []).filter(p => p.provider !== 'daily_index')
  const failed = sources.filter(p => !p.ok).length
  if (failed && failed === sources.length) {
    return hasResults ? '公开搜索暂不可用，以下仅展示已收录的岗位。' : '公开搜索暂不可用，已收录的岗位中暂无匹配。'
  }
  if (failed) return '部分来源暂不可用，搜索结果可能不完整。'
  if (!hasResults && analysis?.index_experience_filtered) {
    return '已收录的相关岗位与当前工作年限或校招要求不符，可临时调整工作经验。'
  }
  return ''
}

export function routeValue(value?: string): string {
  if (!value) return ''
  try { return decodeURIComponent(value).trim() } catch { return value.trim() }
}
