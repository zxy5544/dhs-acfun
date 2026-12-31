/**
 * lib/store.mjs —— 插件自己的家
 * ============================================================================
 * 规矩：**配置、日报、判重表、日志都放插件自己的家**
 *   `$DSH_HOME/acfun-duty/`，绝不写进插件包目录（装进 node_modules 后可能只读、
 *   升级也会被覆盖）。
 *
 * 家里有什么：
 *   config.json      使用者填的设置（设置页读写它）
 *   out/<日期>.md     每天一份日报
 *   seen.json        判重表：哪个 ac 号哪天看过
 *   duty.log         这一轮干了什么（出错也写在这儿）
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, statSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** 本地小工具（这个文件里到处要用，别从别处引） */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** A站 的谷时窗口是**不存在**的 —— 它不按 token 计费。这里的窗口只用来避开深夜打扰。 */
export const WINDOWS = {
  noon: { label: '中午', start: '12:00', end: '14:00' },
  night: { label: '晚上', start: '20:00', end: '23:00' },
}

export const DEFAULTS = {
  /** 每天自动跑几次（0 = 只手动） */
  perDay: 1,
  /** 自动跑的窗口开关 */
  peakValley: false,
  noon: true,
  night: true,
  /** 这一轮最多挑几条写进日报 */
  pickPerRound: 3,
  /** 关注关键词（空了就用内置那几组） */
  keywords: [],
  /** 排除词：标题/简介/标签里出现就整条跳过 */
  excludeWords: ['带货', '擦边', '标题党', '代打', '代肝'],
  /** 刷哪里：rank=榜单 / search=关键词搜索 / both */
  source: 'both',
  /** 榜单频道 id（见 lib/acfun.mjs 的 CHANNELS）—— 兼容旧配置，取第一个 */
  channelId: 0,
  /**
   * 一次看几个分区（v0.3.0）。空数组 = 用 channelId 那一个。
   *
   * 为什么要这个：A站 榜单**每个频道每个周期固定 10 条，page/pageSize 都不生效**
   * （实测过），所以想多看几个区，唯一有效的办法就是**多打几个频道**。
   * 10 个分区 ≈ 100 条候选，一轮的请求数也还在几十次以内。
   */
  channelIds: [],
  /** 榜单周期 DAY / THREE_DAYS / WEEK */
  rankPeriod: 'DAY',
  /** 搜索排序（见 SEARCH_SORTS） */
  searchSort: 5,
  /** 搜索翻几页 */
  searchPages: 1,
  /** 这一轮最多细看几条（读详情 + 评论） */
  fetchPerRound: 8,
  /** 给几条搜索候选补真实互动数（搜索不给赞/蕉，不补就永远打不过榜单） */
  enrichPerRound: 12,
  /** 同一个 UP 在一轮里多出现一条扣多少分（0 = 不降权）——防止日报天天是同一批人 */
  upDiversity: 8,
  /** 自动评论并 @ 你（默认关 —— 会拿你的号说话） */
  autoComment: false,
  /** 每轮最多发几条评论 */
  commentPerRound: 1,
  /**
   * 每天最多发几条评论（v0.3.0）。
   * ⚠️ 这是**第二道闸**，和 commentPerRound 不重复：一轮的限额防手滑，
   *    一天的限额防"跑了好几轮、每轮都发一条"。两处都卡，才谈得上不刷屏。
   */
  commentPerDay: 3,
  /** 要 @ 谁（A站 昵称，写进评论正文） */
  mentionName: '',
  /** 评论长度 short / medium / long */
  commentLength: 'medium',
  /** 日报形态 full / brief / off */
  reportLevel: 'full',
  /**
   * 模型那轮失败时，用已抓到的候选写一份兜底日报（v0.4.1，默认开）。
   * 实测 2026-12-21：模型连续 12 天因余额不足挂掉，日报全空 —— 白刷。
   * 兜底版只用已有数据，不额外抓站、不调模型，且如实标明"没有模型判断"。
   */
  fallbackOnFailure: true,
  /** 兜底日报最多写几条 */
  fallbackPicks: 3,
  /**
   * 兜底日报里补上「评论 + 弹幕热度」（v0.4.4，默认开）。
   * 走接口（评论 list + 弹幕 new-danmaku/list），快、全量、不花钱、不开浏览器。
   * 关掉 = 只写标题/简介/互动数据（v0.4.1 的纯数据版）。
   */
  fallbackEnrich: true,
  /** 登录 cookie（整串 'k=v; k2=v2'）—— 只有要发评论才需要 */
  cookie: '',
  /** 你的 A站 昵称（日报里用来称呼你） */
  ownerName: '',
  /** 人设提示词：想让它怎么说话 */
  personaPrompt: '',
  /** 一轮最多跑多久（分钟） */
  runTimeoutMinutes: 20,
  /** 两次手动之间至少隔几分钟 */
  manualCooldownMin: 3,
  /** dsh 的 bin.js 路径（自动找不到时手填） */
  dshBin: '',
  /** 起一轮用哪个 profile */
  headlessProfile: 'headless',
  /** 这一轮用哪个模型（provider）—— 留空 = 跟随当前会话；overlay 会用账号那条兜底 */
  modelProvider: '',
  /** 这一轮用哪个模型（model id）—— 留空 = 跟随当前会话 */
  modelName: '',
}

/** 家里在哪儿 */
export function homeDir() {
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  const dir = join(base, 'acfun-duty')
  mkdirSync(join(dir, 'out'), { recursive: true })
  return dir
}

export const files = () => {
  const home = homeDir()
  return {
    home,
    config: join(home, 'config.json'),
    seen: join(home, 'seen.json'),
    log: join(home, 'duty.log'),
    out: join(home, 'out'),
    state: join(home, 'state.json'),
    comments: join(home, 'comments.json'),
  }
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  const tmp = file + '.' + process.pid + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    try { writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8') } catch { /* 放弃 */ }
    throw e
  }
}

/** 读设置（合并默认值）；坏文件不炸，退回默认 */
export function readConfig() {
  const f = files()
  const user = readJson(f.config, {}) || {}
  const out = { ...DEFAULTS }
  for (const [k, v] of Object.entries(user)) {
    if (v === undefined) continue
    // 只认默认值里有的键：防止旧版本的野字段一直堆在配置里
    if (!(k in DEFAULTS)) continue
    out[k] = v
  }
  return out
}

export function writeConfig(next) {
  const f = files()
  const clean = {}
  for (const k of Object.keys(DEFAULTS)) if (next[k] !== undefined) clean[k] = next[k]
  writeJson(f.config, clean)
  return clean
}

/** 日志：任何写日志的地方都不能抛（抛了会掀掉整个宿主） */
export function log(line) {
  try {
    const f = files()
    // ⚠️ 别用 toISOString()：那是 UTC，中国时区会整整差 8 小时，翻日志时对不上自己刚做过的事
    const d = new Date()
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
      + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    appendFileSync(f.log, `[${stamp}] ${line}\n`, 'utf8')
    // 日志别无声地长：超过 1 MB 就轮转一份
    try {
      if (statSync(f.log).size > 1024 * 1024) {
        renameSync(f.log, f.log + '.1')
      }
    } catch { /* 轮转失败无所谓 */ }
  } catch { /* 写不进去就算了 */ }
}

/** 读日志尾巴（设置页「日志」用） */
export function tailLog(maxLines = 80) {
  try {
    const f = files()
    if (!existsSync(f.log)) return ''
    const text = readFileSync(f.log, 'utf8')
    const lines = text.split(/\r?\n/).filter(Boolean)
    return lines.slice(-maxLines).join('\n')
  } catch {
    return ''
  }
}

/* ─────────────────────────── 日期 / 窗口 ─────────────────────────── */

const pad = (n) => String(n).padStart(2, '0')

/** 本地日期 YYYY-MM-DD（按使用者自己的日历翻页） */
export function dayKey(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim())
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

/** 现在在不在这个窗口里（支持跨零点） */
export function inWindow(now, win) {
  const start = minutesOf(win?.start)
  const end = minutesOf(win?.end)
  if (start === null || end === null) return false
  const cur = now.getHours() * 60 + now.getMinutes()
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end
}

/* ─────────────────────────── 判重表 ─────────────────────────── */

/**
 * 判重表形状：{ "2026-12-07": { "49055252": { at: 1796..., title: "..." } } }
 * 只留最近 60 天，别让它无限长。
 */
export function readSeen() {
  return readJson(files().seen, {}) || {}
}

export function markSeen(ac, title) {
  const f = files()
  const seen = readSeen()
  const day = dayKey()
  const bucket = seen[day] || (seen[day] = {})
  bucket[String(ac)] = { at: Date.now(), title: String(title || '').slice(0, 120) }
  const days = Object.keys(seen).sort()
  while (days.length > 60) delete seen[days.shift()]
  writeJson(f.seen, seen)
}

export function seenToday() {
  return readSeen()[dayKey()] || {}
}

/** 今天挑了几条（数日报里 `### ac` 那种标题行 —— 日报是事实来源） */
export function countPickedToday() {
  const text = readReport(dayKey())
  if (!text) return 0
  return (text.match(/^###\s+ac\d+/gm) || []).length
}

/* ─────────────────────────── 日报 ─────────────────────────── */

export function reportPath(day = dayKey()) {
  return join(files().out, `${day}.md`)
}

export function readReport(day = dayKey()) {
  try {
    return readFileSync(reportPath(day), 'utf8')
  } catch {
    return ''
  }
}

export function writeReport(text, day = dayKey()) {
  writeFileSync(reportPath(day), String(text ?? ''), 'utf8')
  return reportPath(day)
}

export function listReports(limit = 30) {
  const f = files()
  try {
    return readdirSync(f.out)
      .filter((n) => n.endsWith('.md'))
      .sort()
      .reverse()
      .slice(0, limit)
      .map((n) => n.replace(/\.md$/, ''))
  } catch {
    return []
  }
}

/* ─────────────────────────── 评论台账 ─────────────────────────── */

/**
 * 评论台账：`{ "2026-12-12": [{ ac, at, len, text, state, why }] }`
 *
 * 🔴 为什么要有它（v0.3.0）：`autoComment` 从 v0.1 起就写在设置页和章程里，
 *    但**没有任何工具真的去发** —— 等于承诺了做不到。补上发评论之后，
 *    "每轮几条 / 每天几条 / 同一个视频不许发第二次"这些限额就必须有地方记账，
 *    否则重跑一轮就会再发一条，同一个视频底下能刷出两三条一样的。
 *
 * ⚠️ 台账里**存评论正文**：它是"我到底说过什么"的唯一凭据，
 *    以后要复核、要防重复都靠它。所以它和 cookie 一样只留在本机。
 *    只留最近 30 天，别让它无限长。
 */
export function readComments() {
  return readJson(files().comments, {}) || {}
}

/** 今天已经发出去几条（只数 state=posted 的；被闸挡掉的不算） */
export function commentsToday() {
  const list = readComments()[dayKey()] || []
  return Array.isArray(list) ? list.filter((x) => x?.state === 'posted') : []
}

/** 今天在某条视频下发过没有（同一个视频只许一次） */
export function postedTo(ac) {
  const key = String(num(ac))
  if (!key || key === '0') return null
  for (const [day, list] of Object.entries(readComments())) {
    if (!Array.isArray(list)) continue
    const hit = list.find((x) => String(x?.ac) === key && x?.state === 'posted')
    if (hit) return { ...hit, day }
  }
  return null
}

/**
 * 记一条评论。
 * @param {{ac:number, text?:string, state?:'posted'|'blocked'|'failed', why?:string}} rec
 */
export function markComment({ ac, text = '', state = 'posted', why = '' }) {
  const f = files()
  const book = readComments()
  const day = dayKey()
  const bucket = Array.isArray(book[day]) ? book[day] : (book[day] = [])
  const rec = {
    ac: num(ac),
    at: Date.now(),
    len: charCount(text),
    text: String(text ?? '').slice(0, 500),
    state,
    why: String(why ?? '').slice(0, 200),
  }
  bucket.push(rec)
  const days = Object.keys(book).sort()
  while (days.length > 30) delete book[days.shift()]
  try { writeJson(f.comments, book) } catch { /* 记不上不该掀翻这一轮 */ }
  return rec
}

/** 给设置页看的一小段台账（最近几天，新的在前） */
export function recentComments(limit = 20) {
  const book = readComments()
  const out = []
  for (const day of Object.keys(book).sort().reverse()) {
    const list = Array.isArray(book[day]) ? book[day] : []
    for (const x of [...list].reverse()) out.push({ day, ...x })
    if (out.length >= limit) break
  }
  return out.slice(0, Math.max(1, num(limit) || 20))
}

/* ─────────────────────────── 记忆（跨天累积，超 2000 字要压缩） ─────────────────────────── */

/** 记忆上限：超过就要压缩（按 Unicode 码点算，中文一个字算一个） */
export const MEMORY_LIMIT = 2000

export function memoryPath() {
  return join(files().home, 'memory.md')
}

/** 字数（按码点，中文一字一算） */
export function charCount(text) {
  return [...String(text ?? '')].length
}

/** 读记忆全文；不存在返回空串 */
export function readMemory() {
  try {
    return readFileSync(memoryPath(), 'utf8')
  } catch {
    return ''
  }
}

/**
 * 追加一段记忆。返回 { ok, chars, limit, over }。
 * over=true 表示已超限，**调用方（模型）该压缩了** —— 这里只提醒，不替模型决定删什么。
 */
export function appendMemory(text) {
  const add = String(text ?? '').trim()
  if (!add) return { ok: false, why: '内容为空', chars: charCount(readMemory()), limit: MEMORY_LIMIT, over: false }
  try {
    const cur = readMemory()
    const next = (cur ? cur.replace(/\s+$/, '') + '\n\n' : '') + add + '\n'
    writeFileSync(memoryPath(), next, 'utf8')
    const chars = charCount(next)
    return { ok: true, chars, limit: MEMORY_LIMIT, over: chars > MEMORY_LIMIT }
  } catch (e) {
    return { ok: false, why: String(e?.message ?? e), chars: charCount(readMemory()), limit: MEMORY_LIMIT, over: false }
  }
}

/**
 * 整体重写记忆（压缩用）。宿主不判断"压得好不好"，只管写入并保证不超限。
 * 若压完还是超上限，返回 over=true 让模型再压一次。
 */
export function writeMemory(text) {
  const next = String(text ?? '').trim()
  try {
    writeFileSync(memoryPath(), next ? next + '\n' : '', 'utf8')
    const chars = charCount(next)
    return { ok: true, chars, limit: MEMORY_LIMIT, over: chars > MEMORY_LIMIT }
  } catch (e) {
    return { ok: false, why: String(e?.message ?? e), chars: 0, limit: MEMORY_LIMIT, over: false }
  }
}

/** 每轮的运行状态（今天跑过没有 / 上次跑完是什么时候） */
export function readState() {
  return readJson(files().state, {}) || {}
}

export function bumpState(patch) {
  const cur = readState()
  const next = { ...cur, ...patch }
  try { writeJson(files().state, next) } catch { /* 记不上不影响这一轮 */ }
  return next
}
