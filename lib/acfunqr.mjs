/**
 * lib/acfunqr.mjs —— A站 扫码登录（宿主侧）
 * ============================================================================
 * 参考 dsh-fish 的 `lib/biliqr.js`（B站 那套：宿主生成码 → 轮询 → 确认才落盘）。
 *
 * 🔴 A站 和 B站 不一样：它是**三步握手**，少一步都拿不到 cookie。
 *    这段流程不是我猜的，是**读 A站 自己的登录页 JS** 反推出来的
 *    （`static/login/widget/login/login.04639ab64d920e2fc818.js`，2026-12-08）：
 *
 *      this.url        = 'https://scan.acfun.cn/rest/pc-direct/qr/start'
 *      this.checkurl   = 'https://scan.acfun.cn/rest/pc-direct/qr/scanResult'
 *      this.accepturl  = 'https://scan.acfun.cn/rest/pc-direct/qr/acceptResult'
 *
 *      createcode: GET start?type=WEB_LOGIN      （xhrFields.withCredentials = true）
 *                  → imageData 直接就是 base64 PNG
 *                  → 拿 qrLoginToken + qrLoginSignature
 *      checkstatus: GET scanResult?qrLoginToken=…&qrLoginSignature=…   timeout 120000
 *                  result === 0            → 扫到了（**这时还没登录完**）
 *                  result === 100400002    → 码过期了
 *                  其它                    → 失败
 *      checkaccept: GET acceptResult?qrLoginToken=…&qrLoginSignature=…  timeout 120000
 *                  result === 0            → **这才是登录成功**，cookie 在这一步下发
 *
 * ⚠️ 两个实测出来的坑：
 *   1. `scanResult` 是**长轮询**：没人扫码时它**挂满 120 秒才回** `100400002`。
 *      实测响应头要 120.18 秒才到 —— 所以超时时间必须 ≥ 120 秒，
 *      用 8 秒超时去问会一直「超时」，看着像接口坏了，其实只是没扫码。
 *   2. 一定要带 `withCredentials`（cookie 要跟着走），
 *      并且 `start` 要带 `?type=WEB_LOGIN`。
 *
 * 三条安全约定（照抄 B站 那套，比功能本身重要）：
 *   1. **cookie 只活在内存里**。没点「确认」之前不落盘、不进日志、不回给页面。
 *      页面拿到的只有「登的是谁」（昵称 + uid）。
 *   2. **确认才写盘**。
 *   3. **过期就不认**。
 * ============================================================================
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36'

const BASE = 'https://scan.acfun.cn/rest/pc-direct/qr'
const START_URL = `${BASE}/start?type=WEB_LOGIN`
const scanUrl = (tok, sig) => `${BASE}/scanResult?qrLoginToken=${encodeURIComponent(tok)}&qrLoginSignature=${encodeURIComponent(sig)}`
const acceptUrl = (tok, sig) => `${BASE}/acceptResult?qrLoginToken=${encodeURIComponent(tok)}&qrLoginSignature=${encodeURIComponent(sig)}`

/** A站 的码有效期是 120 秒（start 返回的 expireTime 实测就是 120000） */
export const QR_TTL_MS = 120_000
/** 长轮询本身要挂满 120 秒才回，所以单次请求的超时必须比它长 */
const POLL_TIMEOUT_MS = 130_000
const FORGET_MS = QR_TTL_MS + 120_000
const MAX_PENDING = 3
const MIN_START_GAP_MS = 1_200

/** A站 登录相关的 cookie 键（实测下发的是这几个；多留几个不亏） */
const WANT = [
  'acPass_ticket', 'acPasstoken', 'ac_username', 'ac_userid', 'auth_key',
  'acPlatform', 'acSecurity', 'ac_origin', 'userId', '_did',
]

/** 把 Set-Cookie 那几行里我们要的键抠出来 */
function pickCookies(headers) {
  let lines = []
  try {
    if (typeof headers?.getSetCookie === 'function') lines = headers.getSetCookie() ?? []
  } catch { lines = [] }
  if (!lines.length) {
    const raw = headers?.get?.('set-cookie') ?? ''
    if (raw) lines = String(raw).split(/,(?=\s*[A-Za-z0-9_]+=)/)
  }
  const got = {}
  for (const line of lines) {
    const head = String(line).split(';')[0]
    const i = head.indexOf('=')
    if (i <= 0) continue
    const name = head.slice(0, i).trim()
    const value = head.slice(i + 1).trim()
    if (WANT.includes(name) && value) got[name] = value
  }
  return got
}

/** 有登录态的最小判据：A站 认 acPass_ticket（网页端）/ acPasstoken（App 端） */
export function looksLoggedIn(cookie) {
  const s = String(cookie || '')
  return /(?:^|;\s*)acPass_?[Tt]icket=/.test(s) || /(?:^|[;\s])acPasstoken=/.test(s)
}

export function createQrLogin({ fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {} } = {}) {
  /** key(=qrLoginSignature) → 状态 */
  const pending = new Map()
  let lastStart = 0

  function sweep() {
    const t = now()
    for (const [k, e] of pending) if (t - e.createdAt > FORGET_MS) pending.delete(k)
    while (pending.size > MAX_PENDING) {
      const oldest = [...pending.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
      if (!oldest) break
      pending.delete(oldest[0])
    }
  }

  /** 一个带 cookie 的请求：withCredentials 对应到 node 就是「自己维护 cookie 罐」 */
  async function request(url, jar, timeoutMs) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
      const res = await fetchImpl(url, {
        signal: ctl.signal,
        headers: {
          'user-agent': UA,
          referer: 'https://www.acfun.cn/',
          origin: 'https://www.acfun.cn',
          accept: 'application/json, text/plain, */*',
          'accept-language': 'zh-CN,zh;q=0.9',
          ...(cookie ? { cookie } : {}),
        },
      })
      // 把响应的 Set-Cookie 收进罐子（等价于浏览器的 withCredentials）
      for (const [k, v] of Object.entries(pickCookies(res.headers))) jar.set(k, v)
      return res
    } finally {
      clearTimeout(timer)
    }
  }

  /** 生成一张新码。imageData 是 base64 PNG，直接给页面当 <img src> 用 */
  async function start() {
    sweep()
    const t = now()
    if (t - lastStart < MIN_START_GAP_MS) {
      return { ok: false, why: '刚生成过，等一秒再点。', retryAfterMs: MIN_START_GAP_MS - (t - lastStart) }
    }
    lastStart = t

    const jar = new Map()
    let res
    try {
      res = await request(START_URL, jar, 15_000)
    } catch (err) {
      return { ok: false, why: `连不上 A站：${String(err?.message ?? err).slice(0, 60)}` }
    }
    let body
    try { body = JSON.parse(await res.text()) } catch {
      return { ok: false, why: `A站 回的不是 JSON（HTTP ${res.status}）` }
    }
    const token = String(body?.qrLoginToken ?? '')
    const sig = String(body?.qrLoginSignature ?? '')
    const image = String(body?.imageData ?? '')
    if (body?.result !== 0 || !token || !sig || !image) {
      return { ok: false, why: `A站 没给码：result=${body?.result ?? '?'} ${body?.error_msg ?? ''}`.trim() }
    }
    const ttl = Number(body?.expireTime) || QR_TTL_MS
    pending.set(sig, {
      key: sig, token, createdAt: t, ttl,
      state: 'waiting', cookie: '', account: null, note: '', jar,
      lastPollAt: 0,
    })
    sweep()
    log(`A站 扫码：已生成二维码（有效期 ${Math.round(ttl / 1000)} 秒）`)
    return {
      ok: true,
      key: sig,
      image: `data:image/png;base64,${image}`,
      ttlMs: ttl,
      expiresAt: t + ttl,
    }
  }

  /**
   * 轮询一次。
   * 注意：这一步在「没人扫码」时会挂满 120 秒 —— 页面那边不要用 1 秒一次的节奏硬打，
   * 而是「一次请求挂在那儿，回来再问下一次」。
   */
  async function poll(key) {
    sweep()
    const e = pending.get(String(key ?? ''))
    if (!e) return { state: 'gone', why: '这张码已经不在了，重新点「扫码登录」。' }
    if (e.state === 'confirmed') return { state: 'confirmed', account: e.account, note: e.note }
    if (e.state === 'saved') return { state: 'saved', account: e.account }
    if (e.state === 'expired') return { state: 'expired', why: '二维码过期了，点「刷新」换一张。' }

    const t = now()
    if (t - e.createdAt > e.ttl) {
      e.state = 'expired'
      return { state: 'expired', why: '二维码过期了，点「刷新」换一张。' }
    }
    // 长轮询：上一次还没回来就别叠第二个
    if (t - e.lastPollAt < 1_000) {
      return { state: e.state, throttled: true, expiresAt: e.createdAt + e.ttl }
    }
    e.lastPollAt = t

    let res
    try {
      res = await request(scanUrl(e.token, e.key), e.jar, POLL_TIMEOUT_MS)
    } catch (err) {
      // 超时 = 还没人扫码（这是长轮询的正常表现，不是错误）
      return { state: e.state, waiting: true, expiresAt: e.createdAt + e.ttl }
    }
    let body
    const text = await res.text().catch(() => '')
    try { body = JSON.parse(text) } catch {
      return { state: e.state, why: `A站 回的不是 JSON（HTTP ${res.status}）`, expiresAt: e.createdAt + e.ttl }
    }

    const code = Number(body?.result)
    if (code === 100400002) {
      e.state = 'expired'
      return { state: 'expired', why: '二维码过期了，点「刷新」换一张。' }
    }
    if (code !== 0) {
      return { state: e.state, why: `A站：${code} ${body?.error_msg ?? ''}`.trim(), expiresAt: e.createdAt + e.ttl }
    }

    // ---- scanResult 回了 0：扫到了，但**还没登录完** ----
    // 用返回里新的 signature（A站 会在这一步换一个）
    const nextSig = String(body?.qrLoginSignature ?? e.key)
    if (nextSig && nextSig !== e.key) {
      // 换 key：把状态挪到新 key 下，页面那边还拿着旧 key 也要能问
      e.alias = e.key
      e.key = nextSig
      pending.set(nextSig, e)
    }

    // 第三步：acceptResult —— cookie 在这一步才下发
    let res2
    try {
      res2 = await request(acceptUrl(e.token, e.key), e.jar, POLL_TIMEOUT_MS)
    } catch {
      return { state: 'scanned', why: '扫到了，正在确认登录…（这一步也可能要等一会儿）', expiresAt: e.createdAt + e.ttl }
    }
    let body2
    try { body2 = JSON.parse(await res2.text()) } catch {
      return { state: 'scanned', why: '扫到了，但确认那一步没回 JSON', expiresAt: e.createdAt + e.ttl }
    }
    const code2 = Number(body2?.result)
    if (code2 === 100400002) {
      e.state = 'expired'
      return { state: 'expired', why: '二维码过期了，点「刷新」换一张。' }
    }
    if (code2 !== 0) {
      return { state: 'scanned', why: `扫到了，但 A站 还没认：${code2} ${body2?.error_msg ?? ''}`.trim(), expiresAt: e.createdAt + e.ttl }
    }

    // ---- 到这里才是登录成功 ----
    const cookie = [...e.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (!looksLoggedIn(cookie)) {
      e.state = 'error'
      e.note = 'A站 说登录成功了，但没把登录 cookie 发下来'
      log('扫码成功但没有登录 cookie，放弃这次登录')
      return { state: 'error', why: e.note }
    }
    e.cookie = cookie
    e.state = 'confirmed'
    e.account = {
      id: String(body2?.userId ?? body?.userId ?? ''),
      name: String(body2?.userName ?? body?.userName ?? ''),
    }
    log(`A站 扫码登录成功：${e.account.name || '未知账号'}${e.account.id ? `（uid ${e.account.id}）` : ''}`)
    return { state: 'confirmed', account: e.account, note: e.note }
  }

  /** 人点了「确认」才写盘 */
  function save(key) {
    sweep()
    const e = pending.get(String(key ?? ''))
    if (!e) return { ok: false, why: '这张码已经不在了，重新扫码。' }
    if (e.state !== 'confirmed') return { ok: false, why: '还没扫码确认，先别存。' }
    if (now() - e.createdAt > e.ttl) {
      e.state = 'expired'
      pending.delete(e.key)
      return { ok: false, why: '这张码过期了，重新扫码再存。' }
    }
    const cookie = e.cookie
    e.cookie = ''
    e.state = 'saved'
    return { ok: true, cookie, account: e.account, note: '存下了。' }
  }

  function drop(key) {
    const e = pending.get(String(key ?? ''))
    if (e) { e.cookie = ''; pending.delete(e.key); if (e.alias) pending.delete(e.alias) }
    return { ok: true }
  }

  function clear() {
    for (const e of pending.values()) e.cookie = ''
    pending.clear()
  }

  function peek(key) {
    const e = pending.get(String(key ?? ''))
    return e ? { state: e.state, hasCookie: Boolean(e.cookie), account: e.account } : null
  }

  return { start, poll, save, drop, clear, peek, size: () => pending.size }
}
