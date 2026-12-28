import Taro from '@tarojs/taro'
import { apiRequest } from './api'
import { gardenArticles } from '@/data/articles'
import { GardenArticle } from '@/types/pinco'

// Public IDs only; never persist private profile or admin information.
const KEY = 'pinco-official-article-visibility-v1'
type Visibility = { listed: string[] | null; unavailable: string[] }
let visibility: Visibility = { listed: null, unavailable: [] }
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(value)
try {
  const saved = Taro.getStorageSync(KEY)
  if (saved && (saved.listed === null || (Array.isArray(saved.listed) && saved.listed.every(validId))) &&
      Array.isArray(saved.unavailable) && saved.unavailable.every(validId)) {
    visibility = { listed: saved.listed === null ? null : [...saved.listed], unavailable: [...saved.unavailable] }
  }
} catch {}
let ticket = 0
let applied = 0
const persist = () => { try { Taro.setStorageSync(KEY, visibility) } catch {} }
const record = (number: number, update: () => Visibility) => {
  if (number < applied) return
  applied = number
  visibility = update()
  persist()
}
const allowed = (id: string) => !visibility.unavailable.includes(id) && (visibility.listed === null || visibility.listed.includes(id))
const validArticle = (article: any): article is GardenArticle =>
  !!article && validId(article.id) && typeof article.title === 'string' &&
  typeof article.category === 'string' && typeof article.subtitle === 'string' &&
  typeof article.highlight === 'string' && typeof article.reads === 'string' &&
  (article.content === undefined || (Array.isArray(article.content) && article.content.every((x: unknown) => typeof x === 'string'))) &&
  (article.sections === undefined || (Array.isArray(article.sections) && article.sections.every((x: any) =>
    x && typeof x.heading === 'string' && typeof x.body === 'string' &&
    (x.bullets === undefined || (Array.isArray(x.bullets) && x.bullets.every((b: unknown) => typeof b === 'string'))) &&
    (x.practice === undefined || typeof x.practice === 'string'))))
export const offlineArticles = () => gardenArticles.filter(article => allowed(article.id))

export async function loadArticleCatalog() {
  const n = ++ticket
  try {
    const result = await apiRequest<{ articles: GardenArticle[] }>('/api/v1/articles')
    if (!Array.isArray(result.articles) || !result.articles.every(validArticle) ||
        new Set(result.articles.map(a => a.id)).size !== result.articles.length) throw Error('invalid catalog')
    const ids = result.articles.map(a => a.id)
    record(n, () => ({ listed: ids, unavailable: visibility.unavailable.filter(id => !ids.includes(id)) }))
    return { articles: result.articles.filter(a => allowed(a.id)), offline: false }
  } catch {
    return { articles: offlineArticles(), offline: true }
  }
}
export async function loadArticleDetail(id: string): Promise<{ article: GardenArticle | null; offline: boolean; unavailable: boolean }> {
  if (!validId(id)) return { article: null, offline: false, unavailable: true }
  const n = ++ticket
  try {
    const result = await apiRequest<{ article: GardenArticle }>('/api/v1/articles/'+encodeURIComponent(id))
    if (!validArticle(result.article) || result.article.id !== id) throw Error('invalid article')
    if (n < applied && !allowed(id)) return { article: null, offline: false, unavailable: true }
    record(n, () => ({
      listed: visibility.listed === null ? null : Array.from(new Set([...visibility.listed, id])),
      unavailable: visibility.unavailable.filter(x => x !== id)
    }))
    return { article: result.article, offline: false, unavailable: false }
  } catch (error: any) {
    if (error?.statusCode === 404) {
      record(n, () => ({
        listed: visibility.listed === null ? null : visibility.listed.filter(x => x !== id),
        unavailable: Array.from(new Set([...visibility.unavailable, id]))
      }))
      return { article: null, offline: false, unavailable: true }
    }
    const article = offlineArticles().find(a => a.id === id) || null
    return { article, offline: true, unavailable: !article }
  }
}
