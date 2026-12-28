/**
 * EveJS 模组市场 · 评价与评分服务（Cloudflare Workers + Static Assets + D1 + KV）
 *
 * 拓扑（细节见 infra/README.md）：
 *   D1  → 权威数据（评价 / 回复 / 版本白名单 / 举报 / 限流）
 *   KV  → 定时任务算出来的只读快照，启动器读的就是它
 *   cron→ 每 10 分钟重算快照；每小时同步版本白名单
 *
 * 另有一个**只给维护者用**的名单管理接口（`/v1/admin/sponsors*`，令牌鉴权，实现在 `admin.js`）：
 * 补给线名单既不进 D1 也不锁在代码里 —— 在网页上填个名字和金额就行，写完立刻重签快照。
 *
 * 读路径是**纯静态快照**（不是按请求查库）：启动器那边是「多镜像 + 本地缓存」的读法，
 * 快照才能被边缘缓存、被镜像、被离线重算，按请求现算的接口三样都做不到。
 *
 * M1 只做读；写接口（POST /v1/reviews 等）在 M2 接上，表结构已经建好。
 */
import {
  SPONSOR_SOURCE_KEY,
  adminTokenState,
  checkAdminRequest,
  loadSponsorSource,
  removeSponsor,
  saveSponsorSource,
  sponsorView,
  upsertSponsor,
} from "./admin.js"
import { keyIdFromRaw, signDocument, verifyPayload } from "./canonical.js"
import {
  handleLotteryDraw,
  handleLotteryFeed,
  handleLotteryStatus,
} from "./lottery.js"
import { LICENSE_PATH, MAX_BODY_BYTES, issueLicense } from "./license.js"
import {
  emptyAggregate,
  SNAPSHOT_SCHEMA_VERSION,
  aggregateReviews,
  reviewShard,
  shardPath,
  sponsorSnapshot,
} from "./snapshot.js"
import {
  MAX_REPORTS_PER_DAY,
  MAX_REVIEWS_PER_DAY,
  MAX_WRITES_PER_IP_PER_HOUR,
  publicKeyMatchesKeyId,
  sanitizeCountry,
  validateReply,
  validateReplyRetract,
  validateReport,
  validateRetract,
  validateReview,
  validateStar,
} from "./write.js"

const RATINGS_KEY = "snapshot:ratings"
const REVIEWS_PREFIX = "snapshot:reviews:"
/**
 * 补给线那份名单没有 D1 表，KV 里因此放两样东西（键前缀分开，别混）：
 *   - `snapshot:sponsors`：算好并签名的快照，启动器读的就是它；
 *   - `source:sponsors`（`admin.js` 的 SPONSOR_SOURCE_KEY）：名单**本体**，管理接口写的。
 */
const SPONSORS_KEY = "snapshot:sponsors"

/** 默认索引地址：与启动器 `registry.rs` 的 DEFAULT_INDEX_URLS 同源 */
const DEFAULT_INDEX_URLS = [
  "https://diguo520.github.io/EVEjs-mods/mod-index.json",
  "https://cdn.jsdelivr.net/gh/diguo520/EVEjs-mods@main/docs/mod-index.json",
]

const CACHE_HEADERS = {
  "cache-control": "public, max-age=300, stale-while-revalidate=3600",
  "access-control-allow-origin": "*",
}

/** 写接口的响应一律不进缓存：同一个人连点两下不该看到上一次的读数 */
const NO_STORE = { "cache-control": "no-store" }

const writeEncoder = new TextEncoder()

const dateKey = (now) => new Date(now).toISOString().slice(0, 10)
const hourKey = (now) => new Date(now).toISOString().slice(0, 13)

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  })
}

/** 抽奖接口由启动器 WebView 直接 fetch，需要 CORS */
const LOTTERY_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
}

function lotteryJson(body, status = 200) {
  return json(body, status, { ...NO_STORE, ...LOTTERY_CORS })
}

const LOTTERY_DRAW_PATHS = new Set(["/lottery/draw", "/v1/lottery/draw"])
const LOTTERY_FEED_PATHS = new Set(["/lottery/feed", "/v1/lottery/feed"])
const LOTTERY_STATUS_PATHS = new Set(["/lottery/status", "/v1/lottery/status"])

/* ------------------------------ 快照 ------------------------------ */

/**
 * 签名器。没配私钥就**不发布**（fail closed）：启动器那边是「验签失败即丢弃整份」，
 * 发一份无签名快照只会让所有人读不到评分，不如让健康检查直接把配置问题喊出来。
 */
async function makeSigner(env) {
  const privateKey = String(env?.RATINGS_SIGNING_KEY ?? "").trim()
  const keyId = String(env?.RATINGS_KEY_ID ?? "").trim()
  if (!privateKey || !keyId) return null
  return (payload) => signDocument(privateKey, payload, keyId)
}

/** 评价行（含作者回复，一条评价只取最新的一条回复）——聚合与分片共用这一份 */
async function readReviewRows(env) {
  const reply = `LEFT JOIN replies p ON p.review_id = r.id
     AND p.updated_at = (SELECT MAX(updated_at) FROM replies WHERE review_id = r.id)`
  const statement = env.DB.prepare(
    `SELECT r.id, r.mod_id, r.version, r.stars, r.body, r.author_name, r.corp,
            r.country, r.key_id, r.created_at, r.updated_at, r.edited, r.hidden,
            p.body AS reply_body, p.updated_at AS reply_at, p.edited AS reply_edited
       FROM reviews r ${reply}`
  )
  const result = await statement.all()
  return result?.results ?? []
}

/**
 * 星标行（谁点了哪些星）。
 *
 * 只取三个字段：聚合要 `mod_id` 计数，分片要 `key_id` 让客户端认出自己那条，
 * 排序要 `created_at`。**不取 public_key** —— 星标名单是公开快照的一部分，
 * 多带一份公钥出去没有任何用处。
 */
async function readStarRows(env) {
  const statement = env.DB.prepare("SELECT mod_id, key_id, created_at FROM stars ORDER BY created_at, key_id")
  const result = await statement.all()
  return result?.results ?? []
}

/** 某个模组当下的星标数（写路径回包用，省得客户端再拉一次） */
async function starCount(env, modId) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS stars FROM stars WHERE mod_id = ?").bind(modId).first()
  return Number(row?.stars ?? 0)
}

/**
 * 内容指纹：把 `generatedAt` / `signature` 剔除后做**键序无关**的稳定序列化。
 *
 * 这两个字段每轮重建都会变（时间戳、签名跟着时间戳走），但它们不代表「内容变了」。
 * 拿它比对「KV 里那份」和「这一轮算出来的那份」，一样就跳过写入。
 */
function contentKey(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(contentKey).join(",")}]`
  const body = Object.keys(value)
    .filter((key) => key !== "generatedAt" && key !== "signature")
    .sort()
    .map((key) => `${JSON.stringify(key)}:${contentKey(value[key])}`)
    .join(",")
  return `{${body}}`
}

/**
 * 只在内容真的变了才写 KV，返回是否写了。
 *
 * 为什么必须这样：KV 免费额度是 **1000 次写/天**，而快照重建是每 10 分钟一轮、
 * 每轮要写「聚合 + 每个模组一份分片 + 赞助人名单」。模组一多，光定时任务就能把它顶穿
 * （2026-10-14 实测：6 个分片 → 8 次/轮 × 144 轮 = 1152 次/天，直接 429，
 * 而且当时一条评价都没人写）。改成「先读、再比对、没变就不写」之后：
 * 空闲日子写入为 0，只有真的有人写评价/回复/星标时才会落笔，
 * 代价只是每轮多几次读（读的额度是 10 万/天，比写宽 100 倍）。
 */
async function putSnapshot(env, key, payload) {
  const next = JSON.stringify(payload)
  const current = await env.SNAPSHOTS.get(key)
  if (current) {
    try {
      if (contentKey(JSON.parse(current)) === contentKey(payload)) return false
    } catch {
      // 存的那份不是合法 JSON（或已被手改）：当成内容变了，照写不误
    }
  }
  await env.SNAPSHOTS.put(key, next)
  return true
}

/** 重算全部快照：聚合一份 + 每个有评价的模组一份正文分片 */
export async function rebuildSnapshots(env, now = Date.now()) {
  const signer = await makeSigner(env)
  if (!signer) return { ok: false, reason: "缺少 RATINGS_SIGNING_KEY / RATINGS_KEY_ID，未发布快照" }

  const rows = await readReviewRows(env)
  const starRows = await readStarRows(env)
  // 写了几次 / 跳过几次：运维从 job_runs 一眼看出「这一轮有没有真的动 KV」
  const ratings = await signer({
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    generatedAt: now,
    mods: aggregateReviews(rows, starRows),
  })
  let writes = (await putSnapshot(env, RATINGS_KEY, ratings)) ? 1 : 0
  let skipped = writes === 0 ? 1 : 0

  // 只点星、没写评论的模组**也要有分片**：「我点过没有」就写在分片里，
  // 少一份分片等于那颗星在新界面上点不亮。
  const modIds = [
    ...new Set([
      ...rows.filter((row) => !row.hidden).map((row) => String(row.mod_id)),
      ...starRows.map((row) => String(row.mod_id)),
    ]),
  ]
    .filter((modId) => shardPath(modId))
    .sort()
  let shards = 0
  for (const modId of modIds) {
    const shard = await signer({
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      generatedAt: now,
      ...reviewShard(modId, rows, starRows),
    })
    if (await putSnapshot(env, REVIEWS_PREFIX + modId, shard)) writes += 1
    else skipped += 1
    shards += 1
  }

  // 过期的分片必须删掉，**不能只算不删**。
  //
  // 分片是按需生成的派生物：一个模组的最后一条评价被删掉（或被隐藏）之后，它那一轮
  // 已经不在 modIds 里了，可旧分片还躺在 KV 里 —— 启动器读到的就是「评论明明删了还在」
  // （2026-10-02 报障）。分片删了随时能重建，所以这里按前缀列一遍，只留这一轮真正有内容的那些。
  // 读接口那边（serveReviewShard）对没有分片的模组回签名空分片，两条路合起来才自洽。
  const keep = new Set(modIds.map((modId) => REVIEWS_PREFIX + modId))
  const listed = await env.SNAPSHOTS?.list?.({ prefix: REVIEWS_PREFIX })
  const stale = (listed?.keys ?? [])
    .map((item) => String(item?.name ?? ""))
    .filter((name) => name && !keep.has(name))
  for (const name of stale) await env.SNAPSHOTS.delete(name)
  // 补给线名单：与评价无关，同一次 cron 里一起重签。名单本体在 KV（管理接口写的），
  // 没写过就用代码里那份种子；不依赖 D1，所以即使一条评价都没有也照发。
  const { entries: sponsorEntries, source: sponsorsSource } = await loadSponsorSource(env)
  const sponsors = await signer(sponsorSnapshot(sponsorEntries, now))
  if (await putSnapshot(env, SPONSORS_KEY, sponsors)) writes += 1
  else skipped += 1

  return {
    ok: true,
    mods: Object.keys(ratings.mods).length,
    shards,
    // 这一轮删掉的过期分片数：运维从 job_runs 就能看出「删评论之后分片有没有跟着消失」
    removed: stale.length,
    rows: rows.length,
    stars: starRows.length,
    // 这一轮真正发出的 KV 写次数 / 因为「内容没变」被跳过的次数 —— 对账用
    writes,
    skipped,
    sponsors: sponsors.sponsors.length,
    sponsorsSource,
  }
}

/* ------------------------------ 版本白名单 ------------------------------ */

/**
 * 从市场索引同步「mod → version → sha256」。
 *
 * 索引本身是维护者签名的，这里**不验签**是刻意的：这一步只决定「哪个 sha256 允许评价」，
 * 被中间人塞进来的假 sha256 最多让人给一个自己没装的包打分——而包能不能装、装的是不是
 * 那一份，由启动器验索引签名 + 验包签名管着，轮不到这条链路。赌注不对等就没必要
 * 在这儿再引一把公钥。
 */
export async function syncModVersions(env) {
  const urls = String(env?.MOD_INDEX_URLS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  const candidates = urls.length > 0 ? urls : DEFAULT_INDEX_URLS

  const failures = []
  for (const url of candidates) {
    let index
    try {
      const response = await fetch(url, { headers: { accept: "application/json" } })
      if (!response.ok) {
        failures.push(`${url} → HTTP ${response.status}`)
        continue
      }
      index = await response.json()
    } catch (error) {
      failures.push(`${url} → ${error?.message ?? error}`)
      continue
    }
    const mods = Array.isArray(index?.mods) ? index.mods : []
    if (mods.length === 0) {
      failures.push(`${url} → 索引里没有 mods`)
      continue
    }

    const now = Date.now()
    const seen = []
    const statements = []
    for (const mod of mods) {
      const modId = String(mod?.id ?? "").trim()
      const version = String(mod?.version ?? "").trim()
      const sha = String(mod?.sha256 ?? "").trim()
      if (!modId || !version) continue
      const authorKeyId = String(mod?.author?.keyId ?? "").trim()
      seen.push([modId, version])
      statements.push(
        env.DB.prepare(
          `INSERT INTO mod_versions (mod_id, version, sha256, author_key_id, active)
           VALUES (?, ?, ?, ?, 1)
           ON CONFLICT (mod_id, version) DO UPDATE SET
             sha256 = excluded.sha256,
             author_key_id = excluded.author_key_id,
             active = 1`
        ).bind(modId, version, sha, authorKeyId)
      )
    }
    // 索引里已经没有的版本置为失效：老版本的评价不再能提交，但历史评价照旧显示
    statements.push(
      env.DB.prepare(
        `UPDATE mod_versions SET active = 0
          WHERE active = 1 AND (mod_id || '@' || version) NOT IN (${seen
            .map(() => "?")
            .join(", ") || "''"})`
      ).bind(...seen.map(([modId, version]) => `${modId}@${version}`))
    )
    await env.DB.batch(statements)
    return { ok: true, source: url, mods: mods.length, versions: seen.length, at: now }
  }
  return { ok: false, reason: failures.join("；") }
}

async function recordJob(env, job, result) {
  const ok = result?.ok ? 1 : 0
  const detail = ok ? JSON.stringify(result).slice(0, 400) : String(result?.reason ?? "").slice(0, 400)
  await env.DB.prepare(
    `INSERT INTO job_runs (job, ran_at, ok, detail) VALUES (?, ?, ?, ?)
     ON CONFLICT (job) DO UPDATE SET ran_at = excluded.ran_at, ok = excluded.ok, detail = excluded.detail`
  )
    .bind(job, Date.now(), ok, detail)
    .run()
}

/* ------------------------------ HTTP ------------------------------ */

/**
 * 探针：真的拿私钥签一次，而不是只判断「环境变量非空」。
 *
 * 只判非空踩过一次坑：secret 被塞进一段中文标签时，健康检查照样报 true，
 * 而定时任务每次都在 importKey 上炸掉、快照永远不生成 —— 两个症状互相矛盾，
 * 排查时会先怀疑 cron 没触发。这里花一次签名的代价，把「配置坏了」和「任务没跑」分开。
 */
async function signingProbe(env) {
  const signer = await makeSigner(env)
  if (!signer) return { state: "missing", reason: "缺少 RATINGS_SIGNING_KEY / RATINGS_KEY_ID" }
  try {
    await signer({ probe: true })
    return { state: "ok" }
  } catch (error) {
    return { state: "broken", reason: `签名密钥不可用：${String(error?.message ?? error)}` }
  }
}

/** 快照里有多少条赞助人：给运维一眼看出「名单发出去没有」 */
function sponsorCount(text) {
  if (!text) return 0
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.sponsors) ? parsed.sponsors.length : 0
  } catch {
    return 0
  }
}

async function health(env, request = null) {
  const [counts, jobs, sponsors, sponsorSource] = await Promise.all([
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM reviews) AS reviews,
              (SELECT COUNT(*) FROM mod_versions WHERE active = 1) AS versions,
              (SELECT COUNT(*) FROM replies) AS replies,
              (SELECT COUNT(*) FROM stars) AS stars`
    ).first(),
    env.DB.prepare(`SELECT job, ran_at, ok, detail FROM job_runs`).all(),
    env.SNAPSHOTS.get(SPONSORS_KEY),
    env.SNAPSHOTS.get(SPONSOR_SOURCE_KEY),
  ])
  const signing = await signingProbe(env)
  return {
    ok: signing.state === "ok",
    service: "evejs-mod-ratings",
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    signing: signing.state,
    signingReason: signing.reason ?? "",
    counts: { ...(counts ?? {}), sponsors: sponsorCount(sponsors) },
    // 名单归谁管：kv（管理接口写过）/ seed（还在用代码里那份种子）
    sponsorsSource: sponsorSource ? "kv" : "seed",
    // 管理接口开着没：没配令牌就是关的（fail closed）
    sponsorsAdmin: adminTokenState(env).ok ? "on" : "off",
    // 诊断用：边缘这一侧认为调用方在哪个国家 —— 「来自未知地区的玩家」就从这儿查起。
    // 只回调用方自己的信息，不含 IP，也不查别人。
    edge: {
      hasCf: Boolean(request?.cf),
      colo: request?.cf?.colo ?? "",
      country: callerCountry(request),
      headerCountry: sanitizeCountry(request?.headers?.get?.("CF-IPCountry")),
    },
    jobs: jobs?.results ?? [],
  }
}

/** `/v1/reviews/<modId>.json` → modId；形状不对返回空串 */
function reviewIdFromPath(pathname) {
  const match = /^\/v1\/reviews\/([a-z0-9][a-z0-9-]{0,63})\.json$/.exec(pathname)
  return match ? match[1] : ""
}

/**
 * 评价分片是**按需生成**的：一个模组一条评价都没有，KV 里就没有它的键。
 *
 * 这里原来回 503，启动器把「取不到」当失败，于是回退到本地缓存 —— 而那份缓存可能是演练残留
 * 或很旧的，界面就会一直显示早就该消失的评论（2026-10-02 报障：三条假评论，点回复被服务端回
 * 「reviewId 不合法」，因为假评论的编号只有 3 个字符）。
 *
 * 所以「没有评价」必须是一个**正常且签名过的空分片**：一次 Ed25519 签名换掉整条错误链。
 * 只对白名单形状的 `/v1/reviews/<modId>.json` 生效（modId 由 `reviewIdFromPath` 卡过），
 * 并且**不落 KV** —— 免得谁随便报个 modId 就能往库里塞键。
 */
async function serveReviewShard(env, modId) {
  const text = await env.SNAPSHOTS.get(REVIEWS_PREFIX + modId)
  if (text) {
    return new Response(text, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", ...CACHE_HEADERS },
    })
  }
  const signer = await makeSigner(env)
  if (!signer) {
    return json(
      { ok: false, reason: "快照还没生成（定时任务未跑过，或缺少签名密钥）" },
      503,
      { "cache-control": "no-store" }
    )
  }
  const empty = await signer({
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    generatedAt: Date.now(),
    modId,
    reviews: [],
  })
  return new Response(JSON.stringify(empty), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CACHE_HEADERS,
      // 比别的快照短一点：第一条评价写进来最多 1 分钟就能看见
      "cache-control": "public, max-age=60, stale-while-revalidate=300",
    },
  })
}

async function serveSnapshot(env, key) {
  const text = await env.SNAPSHOTS.get(key)
  if (!text) {
    return json(
      { ok: false, reason: "快照还没生成（定时任务未跑过，或缺少签名密钥）" },
      503,
      { "cache-control": "no-store" }
    )
  }
  return new Response(text, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...CACHE_HEADERS },
  })
}

/**
 * 一次性验签。两道都要过：
 *   1) 客户端自称的 keyId 必须真是这把公钥的指纹（否则一把钥匙能冒充任何 keyId，白名单就形同虚设）；
 *   2) 签名覆盖的必须正好是 validate* 给出的那份 payload。
 * 写路径上放过的每一条都会进别人的启动器，所以这里一律「拒掉」而不是「尽力而为」。
 */
async function verifySignedWrite(input, payload) {
  const signature = input?.signature
  if (!signature || signature.alg !== "ed25519" || typeof signature.sig !== "string" || !signature.sig) {
    return { ok: false, reason: "缺少 signature（写操作必须由本机身份签名）" }
  }
  if (!(await publicKeyMatchesKeyId(payload.publicKey, signature.keyId))) {
    return { ok: false, reason: "keyId 与公钥对不上" }
  }
  if (!(await verifyPayload(payload.publicKey, { ...payload, signature }))) {
    return { ok: false, reason: "签名不匹配" }
  }
  return { ok: true, keyId: String(signature.keyId) }
}

/** 计数式限流：bucket 是主键，撞上上限就返回 false。窗口靠 bucket 串里的日期/小时自然后移。 */
async function consumeQuota(env, bucket, limit) {
  if (!bucket) return true
  const row = await env.DB.prepare("SELECT used FROM rate_limits WHERE bucket = ?").bind(bucket).first()
  if (Number(row?.used ?? 0) >= limit) return false
  await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, used) VALUES (?, 1)
     ON CONFLICT (bucket) DO UPDATE SET used = used + 1`
  )
    .bind(bucket)
    .run()
  return true
}

/**
 * 按 IP 限流的桶键。原始 IP **在这一刻就变成 HMAC**，既不落库也不进日志：
 * IPv4 只有 2^32 个，裸 sha256 反查等于明文存 IP；带一把密钥的 HMAC 就没法反查了。
 * 密钥借用签名私钥（一把随机密钥、永不外泄），不再多要一个 secret。
 *
 * `prefix` 让不同用途各用各的桶：评价写用默认的 `i:`，名单管理用 `a:` ——
 * 共用一个桶的话，正常打分会把维护者那点额度吃光。
 */
async function ipBucket(request, env, now, prefix = "i:") {
  const ip = String(request.headers.get("CF-Connecting-IP") ?? "").trim()
  if (!ip) return ""
  const secret = String(env?.RATINGS_SIGNING_KEY ?? "") || "evejs-mod-ratings"
  const key = await crypto.subtle.importKey("raw", writeEncoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, writeEncoder.encode(ip)))
  const digest = [...mac.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  return prefix + digest + ":" + hourKey(now)
}

/** 这几个字段只喂给 aggregateReviews，字段名与它读的一致 */
const FRESH_REVIEW_SQL = `SELECT mod_id, body, hidden, country FROM reviews WHERE mod_id = ?`

/** 写成功后回给客户端的那份聚合：星标表与评论表各查一次，口径与快照完全一致 */
async function reviewAggregate(env, modId) {
  const rows = await env.DB.prepare(FRESH_REVIEW_SQL).bind(modId).all()
  const stars = await env.DB.prepare("SELECT mod_id, key_id, created_at FROM stars WHERE mod_id = ?")
    .bind(modId)
    .all()
  return aggregateReviews(rows?.results ?? [], stars?.results ?? [])[modId] ?? emptyAggregate()
}

/** 加星：幂等，同一个人对同一个模组只留一条 */
async function addStar(env, { modId, keyId, identityId, publicKey, at }) {
  await env.DB.prepare(
    `INSERT INTO stars (mod_id, public_key, key_id, identity_id, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (mod_id, public_key) DO NOTHING`
  )
    .bind(modId, publicKey, keyId, identityId, at)
    .run()
}

/**
 * 星标写路径：`star.add` / `star.remove`。
 *
 * 门槛比评价低一档 —— 点星不需要「装过」的凭据（GitHub 上点星也不用装什么），
 * 只要求这个模组确实在市场名单里（`mod_versions` 有行），免得凭空给不存在的 id 刷星。
 * 取消不看名单：模组下架了，用户也该能把自己的星收回去。
 */
async function upsertStar(request, env, input) {
  const checked = validateStar(input)
  if (!checked.ok) return json({ ok: false, reason: checked.reason }, 400, NO_STORE)
  const payload = checked.payload
  const verified = await verifySignedWrite(input, payload)
  if (!verified.ok) return json({ ok: false, reason: verified.reason }, 403, NO_STORE)

  if (payload.action === "star.add") {
    const listed = await env.DB.prepare("SELECT 1 AS hit FROM mod_versions WHERE mod_id = ? LIMIT 1")
      .bind(payload.modId)
      .first()
    if (!listed?.hit) return json({ ok: false, reason: "这个模组不在市场名单里" }, 403, NO_STORE)
  }

  // 星标是廉价动作，不吃「每天 N 条」那个人头额度；但每 IP 每小时的写额度照算 ——
  // 每次写成功都会重算一遍快照，连点就是在拿服务端的 CPU 打点。
  const now = Date.now()
  if (!(await consumeQuota(env, await ipBucket(request, env, now), MAX_WRITES_PER_IP_PER_HOUR))) {
    return json({ ok: false, reason: "这个网络写得太频繁了，过一会儿再试" }, 429, NO_STORE)
  }

  if (payload.action === "star.remove") {
    await env.DB.prepare("DELETE FROM stars WHERE mod_id = ? AND public_key = ?")
      .bind(payload.modId, payload.publicKey)
      .run()
  } else {
    await addStar(env, {
      modId: payload.modId,
      keyId: verified.keyId,
      identityId: payload.identityId,
      publicKey: payload.publicKey,
      at: payload.at,
    })
  }
  return json(
    {
      ok: true,
      modId: payload.modId,
      starred: payload.action === "star.add",
      stars: await starCount(env, payload.modId),
    },
    200,
    NO_STORE
  )
}

/**
 * 写评价的那条 SQL（2026-10-29 抽成常量：测试要拿**真 SQL** 在真 SQLite 上验冲突语义）。
 */
const REVIEW_UPSERT_SQL = `INSERT INTO reviews (id, mod_id, version, pkg_sha256, stars, body, author_name, corp, country,
                          identity_id, key_id, public_key, sig, created_at, updated_at, edited, hidden, hide_reason)
     VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, 0, 0, '')
     ON CONFLICT (id) DO UPDATE SET
       version = excluded.version,
       pkg_sha256 = excluded.pkg_sha256,
       stars = excluded.stars,
       body = excluded.body,
       country = excluded.country,
       identity_id = excluded.identity_id,
       key_id = excluded.key_id,
       sig = excluded.sig,
       updated_at = excluded.updated_at,
       edited = 1,
       hidden = 0,
       hide_reason = ''
     WHERE reviews.public_key = excluded.public_key`

/**
 * 写评价：**可以写多条**，编辑按评价 id 原地覆盖（2026-10-29 放开，原先是「一人一票」）。
 *
 * 冲突目标从 `(mod_id, public_key)` 改成 `id`：客户端带新 id 就插入新行；带自己那条的 id
 * 就当成编辑（`edited = 1`）。`WHERE reviews.public_key = excluded.public_key` 是**作者守卫** ——
 * 没有它，拿到别人的 reviewId 就能改别人的正文。
 */
async function upsertReview(request, env, input, country) {
  const checked = validateReview(input)
  if (!checked.ok) return json({ ok: false, reason: checked.reason }, 400, NO_STORE)
  const payload = checked.payload
  const verified = await verifySignedWrite(input, payload)
  if (!verified.ok) return json({ ok: false, reason: verified.reason }, 403, NO_STORE)

  // 「装过才能评」的唯一凭据：报上来的包 sha256 必须命中白名单里当前有效的版本
  const installed = await env.DB.prepare(
    "SELECT 1 AS hit FROM mod_versions WHERE mod_id = ? AND sha256 = ? AND active = 1"
  )
    .bind(payload.modId, payload.pkgSha256)
    .first()
  if (!installed?.hit) {
    return json({ ok: false, reason: "这个安装包对不上市场记录 —— 装过该版本之后再来评价" }, 403, NO_STORE)
  }

  const now = Date.now()
  if (!(await consumeQuota(env, "k:" + verified.keyId + ":" + dateKey(now), MAX_REVIEWS_PER_DAY))) {
    return json({ ok: false, reason: "今天写的次数用完了，明天再来" }, 429, NO_STORE)
  }
  if (!(await consumeQuota(env, await ipBucket(request, env, now), MAX_WRITES_PER_IP_PER_HOUR))) {
    return json({ ok: false, reason: "这个网络写得太频繁了，过一会儿再试" }, 429, NO_STORE)
  }

  // 评论不再带分值：`reviews.stars` 退化成历史列（CHECK 还在，只能写 1..5）。
  // 老客户端发来的分值原样留着（老客户端读分片时按它渲染），新写的评论一律记 5。
  const legacyScore = Number.isInteger(payload.stars) ? payload.stars : 5
  await env.DB.prepare(REVIEW_UPSERT_SQL)
    .bind(
      payload.reviewId,
      payload.modId,
      payload.version,
      payload.pkgSha256,
      legacyScore,
      payload.body,
      country,
      payload.identityId,
      verified.keyId,
      payload.publicKey,
      String(input.signature.sig),
      payload.createdAt,
      payload.createdAt
    )
    .run()

  // 老客户端的「打分」就是新口径里的一颗星：分值不再进聚合，但这一票必须折算成星标，
  // 否则 0.3.x–0.4.x 的用户打完分在星标口径里什么也没发生。
  if (Number.isInteger(payload.stars)) {
    await addStar(env, {
      modId: payload.modId,
      keyId: verified.keyId,
      identityId: payload.identityId,
      publicKey: payload.publicKey,
      at: payload.createdAt,
    })
  }

  const aggregate = await reviewAggregate(env, payload.modId)
  return json({ ok: true, modId: payload.modId, country, ...aggregate }, 200, NO_STORE)
}

/** 撤回自己那条评价：删就删，不留隐藏位（隐藏是给举报用的） */
async function retractReview(env, input) {
  const checked = validateRetract(input)
  if (!checked.ok) return json({ ok: false, reason: checked.reason }, 400, NO_STORE)
  const payload = checked.payload
  const verified = await verifySignedWrite(input, payload)
  if (!verified.ok) return json({ ok: false, reason: verified.reason }, 403, NO_STORE)
  // 回复是挂在评论上的：评论没了，回复就成了孤儿（既不显示、也撤不掉，还会一直占着行数）。
  //
  // 2026-10-29：一人一条不再成立，所以**按 id 删**（客户端在负载里带上要撤的那条，并核对作者）。
  // 老客户端不带 reviewId —— 它是按「一人一条」设计的，退回旧口径：删掉自己在这个模组下的全部评价。
  const wanted = typeof payload.reviewId === "string" ? payload.reviewId.trim() : ""
  let reviewIds = []
  if (wanted) {
    const owned = await env.DB.prepare(
      "SELECT id FROM reviews WHERE id = ? AND mod_id = ? AND public_key = ?"
    )
      .bind(wanted, payload.modId, payload.publicKey)
      .first()
    if (!owned?.id) {
      return json({ ok: false, reason: "这条评价已经不在了（或是别人写的）" }, 404, NO_STORE)
    }
    reviewIds = [wanted]
  } else {
    const removed = await env.DB.prepare("SELECT id FROM reviews WHERE mod_id = ? AND public_key = ?")
      .bind(payload.modId, payload.publicKey)
      .all()
    reviewIds = (removed?.results ?? []).map((row) => String(row.id ?? "")).filter(Boolean)
  }
  if (reviewIds.length > 0) {
    const holes = reviewIds.map(() => "?").join(", ")
    await env.DB.prepare(`DELETE FROM replies WHERE review_id IN (${holes})`)
      .bind(...reviewIds)
      .run()
    await env.DB.prepare(`DELETE FROM reviews WHERE id IN (${holes})`)
      .bind(...reviewIds)
      .run()
  }
  const aggregate = await reviewAggregate(env, payload.modId)
  return json({ ok: true, modId: payload.modId, retracted: true, ...aggregate }, 200, NO_STORE)
}

/** 作者回复：服务端必须自己核对「签名的人就是这个模组的作者」，光靠客户端自称不算数 */
async function upsertReply(env, input) {
  const checked = validateReply(input)
  if (!checked.ok) return json({ ok: false, reason: checked.reason }, 400, NO_STORE)
  const payload = checked.payload
  const verified = await verifySignedWrite(input, payload)
  if (!verified.ok) return json({ ok: false, reason: verified.reason }, 403, NO_STORE)

  const authors = await env.DB.prepare("SELECT DISTINCT author_key_id FROM mod_versions WHERE mod_id = ? AND author_key_id <> ''")
    .bind(payload.modId)
    .all()
  const allowed = (authors?.results ?? []).map((row) => String(row.author_key_id))
  if (!allowed.includes(verified.keyId)) {
    return json({ ok: false, reason: "只有这个模组的作者能回复" }, 403, NO_STORE)
  }

  const review = await env.DB.prepare("SELECT 1 AS hit FROM reviews WHERE id = ? AND mod_id = ?")
    .bind(payload.reviewId, payload.modId)
    .first()
  if (!review?.hit) return json({ ok: false, reason: "这条评价已经不在了" }, 404, NO_STORE)

  await env.DB.prepare(
    `INSERT INTO replies (review_id, body, key_id, public_key, sig, updated_at, edited)
     VALUES (?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT (review_id, key_id) DO UPDATE SET
       body = excluded.body,
       sig = excluded.sig,
       updated_at = excluded.updated_at,
       edited = 1`
  )
    .bind(payload.reviewId, payload.body, verified.keyId, payload.publicKey, String(input.signature.sig), payload.at)
    .run()
  return json({ ok: true, reviewId: payload.reviewId, modId: payload.modId }, 200, NO_STORE)
}

async function retractReply(env, input) {
  const checked = validateReplyRetract(input)
  if (!checked.ok) return json({ ok: false, reason: checked.reason }, 400, NO_STORE)
  const payload = checked.payload
  const verified = await verifySignedWrite(input, payload)
  if (!verified.ok) return json({ ok: false, reason: verified.reason }, 403, NO_STORE)
  await env.DB.prepare("DELETE FROM replies WHERE review_id = ? AND key_id = ?")
    .bind(payload.reviewId, verified.keyId)
    .run()
  return json({ ok: true, reviewId: payload.reviewId, modId: payload.modId, retracted: true }, 200, NO_STORE)
}

/** 举报先只入库：自动处置的规则还没定，宁可攒着人工看，也不要随手机器审掉一条正常评价 */
async function createReport(request, env, input) {
  const checked = validateReport(input)
  if (!checked.ok) return json({ ok: false, reason: checked.reason }, 400, NO_STORE)
  const payload = checked.payload
  const verified = await verifySignedWrite(input, payload)
  if (!verified.ok) return json({ ok: false, reason: verified.reason }, 403, NO_STORE)

  const now = Date.now()
  if (!(await consumeQuota(env, "r:" + verified.keyId + ":" + dateKey(now), MAX_REPORTS_PER_DAY))) {
    return json({ ok: false, reason: "今天举报的次数用完了" }, 429, NO_STORE)
  }
  const id = "rp-" + [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")
  await env.DB.prepare(
    "INSERT OR REPLACE INTO reports (id, review_id, reason, reporter, created_at, handled) VALUES (?, ?, ?, ?, ?, 0)"
  )
    .bind(id, payload.reviewId, payload.reason, verified.keyId, now)
    .run()
  return json({ ok: true, reportId: id }, 200, NO_STORE)
}

/* ------------------------------ 补给线名单管理（只给维护者） ------------------------------ */

/** 管理接口的限流：猜令牌也该有个上限。一小时 60 次，正常维护碰不到 */
const MAX_ADMIN_PER_HOUR = 60

/** GET /v1/admin/sponsors：把当前名单回给管理页 —— 归一化后的视图，看到的就是启动器最终显示的 */
async function listSponsors(request, env) {
  const auth = checkAdminRequest(request, env)
  if (!auth.ok) return json({ ok: false, reason: auth.reason }, auth.status, NO_STORE)
  const { entries, source } = await loadSponsorSource(env)
  return json({ ok: true, source, sponsors: sponsorView(entries) }, 200, NO_STORE)
}

/**
 * POST /v1/admin/sponsors        { name, amount, currency? }  加或改（同名改金额，位置不动）
 * POST /v1/admin/sponsors/remove { name } 或 { id }           删
 * POST /v1/admin/sponsors/reset  {}                           清掉 KV 那份，退回代码里的种子
 *
 * 成功的写由 handleWrite 统一触发一次重算快照，所以启动器那边最多再等它自己的 10 分钟缓存。
 */
async function handleAdminWrite(pathname, request, env, input) {
  const auth = checkAdminRequest(request, env)
  if (!auth.ok) return json({ ok: false, reason: auth.reason }, auth.status, NO_STORE)

  const now = Date.now()
  if (!(await consumeQuota(env, await ipBucket(request, env, now, "a:"), MAX_ADMIN_PER_HOUR))) {
    return json({ ok: false, reason: "这个网络一小时内改得太频繁了" }, 429, NO_STORE)
  }

  const { entries } = await loadSponsorSource(env)

  if (pathname === "/v1/admin/sponsors/reset") {
    await env.SNAPSHOTS.delete(SPONSOR_SOURCE_KEY)
    const restored = await loadSponsorSource(env)
    return json(
      { ok: true, action: "reset", source: restored.source, sponsors: sponsorView(restored.entries) },
      200,
      NO_STORE
    )
  }

  if (pathname === "/v1/admin/sponsors/remove") {
    const result = removeSponsor(entries, input)
    if (!result.ok) return json({ ok: false, reason: result.reason }, 400, NO_STORE)
    if (result.removed) await saveSponsorSource(env, result.entries)
    return json(
      // source 直接给 "kv"：只要这条路径写成功，名单本体就一定在 KV 里了（管理页据此显示「线上」）
      { ok: true, action: "remove", source: "kv", removed: result.removed, sponsors: sponsorView(result.entries) },
      200,
      NO_STORE
    )
  }

  if (pathname === "/v1/admin/sponsors") {
    const result = upsertSponsor(entries, input)
    if (!result.ok) return json({ ok: false, reason: result.reason }, 400, NO_STORE)
    await saveSponsorSource(env, result.entries)
    return json(
      { ok: true, action: result.mode, source: "kv", sponsors: sponsorView(result.entries) },
      200,
      NO_STORE
    )
  }

  return json({ ok: false, reason: "没有这个管理接口" }, 404, NO_STORE)
}

/** 请求体上限：2000 字的正文加上签名和各种 id，16KB 绰绰有余 */
const MAX_WRITE_BODY_BYTES = 16 * 1024

/**
 * 调用方的两字母地区码。优先用边缘填好的 `request.cf.country`；本地 `wrangler dev`
 * 和某些经过中转的入口拿不到 cf 对象，就用 Cloudflare 一律会加上的 `CF-IPCountry` 头兜底。
 * 两边都没有就当「未知地区」—— 宁可显示地球图标，也不要猜一面国旗出来。
 */
function callerCountry(request) {
  const fromCf = sanitizeCountry(request.cf?.country)
  if (fromCf) return fromCf
  return sanitizeCountry(request.headers?.get?.("CF-IPCountry"))
}

/**
 * 写请求 → 处理器名。**路径优先，但 `/v1/reviews` 兼收按 action 分派**。
 *
 * 为什么要有这条兼容：0.3.0 的启动器只有一个写地址（Rust 侧 `DEFAULT_REVIEW_WRITE_URLS`），
 * 打分 / 撤回 / 回复 / 举报五个动作**全都**发到 `/v1/reviews`，于是「作者回复」撞进
 * `validateReview`，回一句「version 不合法」（2026-10-02 报障）。
 * 照 body 里的 action 分派不算「信客户端自称」：action 本来就在签名负载里
 * （`canonical.js` 的 canonicalJson 覆盖全部顶层键），每个 handler 照样先验签、
 * 再拿 payload 跟请求体核对，签名不对一律 403。
 */
const ACTION_ROUTES = {
  "review.upsert": "review",
  "review.retract": "review-retract",
  "reply.upsert": "reply",
  "reply.retract": "reply-retract",
  "report.create": "report",
  "star.add": "star-add",
  "star.remove": "star-remove",
}

function writeRoute(pathname, input) {
  if (pathname === "/v1/reviews/retract") return "review-retract"
  if (pathname === "/v1/replies") return "reply"
  if (pathname === "/v1/replies/retract") return "reply-retract"
  if (pathname === "/v1/reports") return "report"
  if (pathname === "/v1/stars") return "star-add"
  if (pathname === "/v1/stars/remove") return "star-remove"
  if (pathname === "/v1/reviews") {
    const action = typeof input?.action === "string" ? input.action : ""
    // 认不出的 action（包括老客户端压根没带 action）一律按评价处理：形状不对时
    // validateReview 会带着原因拒掉，比 404「没有这个写接口」好排查得多。
    return ACTION_ROUTES[action] ?? "review"
  }
  return ""
}

async function handleWrite(pathname, request, env, ctx) {
  const raw = await request.text()
  if (raw.length > MAX_WRITE_BODY_BYTES) {
    return json({ ok: false, reason: "请求体太大" }, 413, NO_STORE)
  }
  let input
  try {
    input = JSON.parse(raw)
  } catch {
    return json({ ok: false, reason: "请求体不是合法 JSON" }, 400, NO_STORE)
  }
  const country = callerCountry(request)
  const route = writeRoute(pathname, input)
  const respond = pathname.startsWith("/v1/admin/")
    ? await handleAdminWrite(pathname, request, env, input)
    : route === "review"
      ? await upsertReview(request, env, input, country)
      : route === "review-retract"
        ? await retractReview(env, input)
        : route === "reply"
          ? await upsertReply(env, input)
          : route === "reply-retract"
            ? await retractReply(env, input)
            : route === "report"
              ? await createReport(request, env, input)
              : route === "star-add" || route === "star-remove"
                ? await upsertStar(request, env, input)
                : json({ ok: false, reason: "没有这个写接口" }, 404, NO_STORE)
  // 写成功就顺手把快照重算一遍：读路径是静态快照，不重算的话作者自己都要等下一个 cron 才看得到
  if (respond?.status === 200) ctx?.waitUntil?.(rebuildSnapshots(env))
  return respond
}

async function handle(request, env, ctx) {
  const { pathname } = new URL(request.url)

  const isLotteryGet =
    LOTTERY_FEED_PATHS.has(pathname) || LOTTERY_STATUS_PATHS.has(pathname)
  if (
    request.method === "OPTIONS" &&
    (LOTTERY_DRAW_PATHS.has(pathname) || isLotteryGet)
  ) {
    return new Response(null, { status: 204, headers: LOTTERY_CORS })
  }

  if (request.method === "POST" && LOTTERY_DRAW_PATHS.has(pathname)) {
    const raw = await request.text()
    if (raw.length > MAX_BODY_BYTES) {
      return lotteryJson({ ok: false, reason: "请求体太大" }, 413)
    }
    let input
    try {
      input = JSON.parse(raw)
    } catch {
      return lotteryJson({ ok: false, reason: "请求体不是合法 JSON" }, 400)
    }
    const result = await handleLotteryDraw(env, input)
    return lotteryJson(result.body, result.status)
  }

  if ((request.method === "GET" || request.method === "HEAD") && LOTTERY_FEED_PATHS.has(pathname)) {
    const limit = new URL(request.url).searchParams.get("limit") ?? undefined
    return lotteryJson(await handleLotteryFeed(env, limit), 200)
  }

  if ((request.method === "GET" || request.method === "HEAD") && LOTTERY_STATUS_PATHS.has(pathname)) {
    const deviceId = new URL(request.url).searchParams.get("deviceId") ?? ""
    const result = await handleLotteryStatus(env, deviceId)
    return lotteryJson(result.body, result.status)
  }

  // 写路径一律 POST + JSON + 本机身份签名；返回体不进缓存（同一个人连点两下不该看到上一次的读数）
  if (request.method === "POST") {
    // 启动器许可签发**单独分流**：请求形状与写接口不同（没有本机身份签名，
    // 只有 installId / machineHash / launcherVersion），不该走 handleWrite 的校验链。
    // 它是 fail closed 的：Worker 里没配 LICENSE_SIGNING_KEY 就 503（见 license.js）。
    if (pathname === LICENSE_PATH) {
      const raw = await request.text()
      if (raw.length > MAX_BODY_BYTES) {
        return json({ ok: false, reason: "请求体太大" }, 413, NO_STORE)
      }
      let input
      try {
        input = JSON.parse(raw)
      } catch {
        return json({ ok: false, reason: "请求体不是合法 JSON" }, 400, NO_STORE)
      }
      const result = await issueLicense(env, input)
      return json(result.body, result.status, NO_STORE)
    }
    if (!pathname.startsWith("/v1/")) {
      return json({ ok: false, reason: "没有这个路径" }, 404, NO_STORE)
    }
    return handleWrite(pathname, request, env, ctx)
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, reason: "写接口只收 POST，读接口只收 GET" }, 405, {
      allow: "GET, HEAD, POST",
      ...NO_STORE,
    })
  }

  if (pathname === "/v1/health") {
    return json(await health(env, request), 200, { "cache-control": "no-store" })
  }
  // 管理接口：带令牌才给回包，**不发 CORS 头**（别的站点读不到），也不进缓存
  if (pathname === "/v1/admin/sponsors") {
    return listSponsors(request, env)
  }
  if (pathname === "/v1/ratings.json") {
    return serveSnapshot(env, RATINGS_KEY)
  }
  if (pathname === "/v1/sponsors.json") {
    return serveSnapshot(env, SPONSORS_KEY)
  }
  const modId = reviewIdFromPath(pathname)
  if (modId) {
    return serveReviewShard(env, modId)
  }
  if (env.ASSETS) return env.ASSETS.fetch(request)
  return json({ ok: false, reason: "没有这个路径" }, 404, { "cache-control": "no-store" })
}

export default {
  /**
   * ctx 是第三个参数，一定要接住再往下传：写路径要靠它挂 `waitUntil` 重算快照。
   * 少写这个参数不是「功能少一点」，而是**所有请求**都 500「ctx is not defined」
   * —— 包括健康检查（2026-10-01 接写路径时踩过，infra/test/worker.test.mjs 钉住了）。
   */
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx)
    } catch (error) {
      return json({ ok: false, reason: String(error?.message ?? error) }, 500, {
        "cache-control": "no-store",
      })
    }
  },

  async scheduled(event, env, ctx) {
    const cron = String(event?.cron ?? "").trim()
    // 每小时整点同步白名单，其余（每 10 分钟那档）重算快照
    const job = cron === "0 * * * *" ? "sync-versions" : "rebuild-snapshots"
    let result
    try {
      result = job === "sync-versions" ? await syncModVersions(env) : await rebuildSnapshots(env)
    } catch (error) {
      /**
       * **抛出来的失败也必须落一条台账**。
       *
       * 这一条是踩出来的：KV 免费额度用尽时 `put` 会抛 429，而这里原来没有 try/catch ——
       * 那一轮直接静默失败，`job_runs` 里留着的还是上一次的成功记录。
       * 于是看板上「重建快照，10 分钟前，成功」，实际快照早就不更新了，
       * 直到 Cloudflare 发额度告警才被人发现（2026-10-14）。
       */
      result = { ok: false, reason: `抛异常：${String(error?.message ?? error)}` }
    }
    try {
      await recordJob(env, job, result)
    } catch (error) {
      // 台账本身写不进去（D1 挂了）也不能让 cron 崩：日志里还留一份
      console.error(job, "台账写入失败", String(error?.message ?? error))
    }
    ctx?.waitUntil?.(Promise.resolve())
    if (!result?.ok) console.error(job, result?.reason)
  },
}

/** 单测与本地脚本复用：不经过 Worker 入口也能单独跑这两个作业 */
export const __internals = { makeSigner, readReviewRows, reviewIdFromPath, keyIdFromRaw, issueLicense, REVIEW_UPSERT_SQL }
