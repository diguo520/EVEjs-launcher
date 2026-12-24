//! 出网层：启动器**所有** HTTPS 请求都从这里出去（对齐现役版 `net.fetch` / `node:https`）。
//!
//! 选型（见 `docs/S2-发布与市场-实施记录.md` D19）：
//!   - 用 `ureq` 而不是 `reqwest`：只需要「取 JSON / 下文件」两种能力，reqwest 会拉进
//!     hyper 一整棵依赖树，体积与常驻内存都不划算；
//!   - TLS 走 `native-tls`（Windows 上就是系统自带的 schannel）：复用系统证书库，
//!     不用额外打包根证书；再开 `win-system-proxy` 复用系统代理设置，
//!     代理环境下的行为与浏览器一致。不启用默认的 rustls，省掉加密后端的体积；
//!   - 请求是**阻塞**的：调用方（IPC 分发）用 `spawn_blocking` 包一层，不占 tokio 工作线程；
//!     ureq 没有后台线程，闲置时零开销。
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

/// 与现役版一致的 UA（GitHub / jsDelivr / Pages 都会按它识别启动器）
pub const USER_AGENT: &str = "EveJS-Launcher";

/// 用户点「取消下载」时的统一错误文案（调用方据此区分「主动取消」与「真失败」）
pub const CANCELLED: &str = "已取消下载";

/// 一次完整响应（状态码 + 原始字节）
pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
    /// `x-oauth-scopes`：只有 classic / OAuth 令牌会返回这个头（逗号分隔的 scope 清单）；
    /// fine-grained 令牌与 GitHub App 令牌没有它。启动器靠这个差别判断「这枚令牌能不能
    /// 碰别人名下的索引仓库」—— fine-grained 只能给「自己有权限的仓库」授权，投稿索引仓库
    /// 在维护者名下，普通作者根本勾不到，所以那种令牌会 403。
    pub oauth_scopes: Option<String>,
}

impl Response {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }

    /// 解析 JSON：空体或非法 JSON 一律 None（对齐现役版 `parseJson` 的容错口径）
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_str(&self.text()).ok()
    }
}

/// 下载结果
pub struct DownloadOutcome {
    /// 下载完成后本地文件的总字节数（**含**这次续传前已有的那部分）
    pub bytes: u64,
    /// 这次是从第几字节接着下的（0 = 全新下载）。调用方据此判断「是不是续传」。
    pub resumed_from: u64,
}

/// —— 传输超时口径（2026-10-27 改造）——
///
/// 老口径是「一个 120s 的总时限走天下」：5 GB 的包要 ≥43 MB/s 才能下完，慢网必死；
/// 而且它把「连不上」和「下到一半卡住」算成同一个错。
///
/// 现在按用途分开，并配合「分段 Range」把单个请求的体量压小（见 `download_cancellable`）：
///   · 握手（连接 / 发请求 / 收响应头）：30s —— 死掉的主机要快速失败；
///   · 收/发 body：按**本次请求的体积**算预算（`transfer_budget`），不是拍一个死数；
///   · 没有「多久没读到数据」的超时可用（ureq 只有总体预算），所以用分段来兜：
///     一段卡住最多浪费一段的预算，重试还能从断点接着下。
///
/// 上传（2026-12-15，0.9.1 报障）：`RecvResponse` 的预算在 ureq 里是从**前驱阶段的最大时间点**
/// 起算的（`timings.rs::next_timeout`），也就是 body 发完才开始等响应头。沿用 30s 的握手口径
/// 时，20 MB 的资产在慢代理上「body 传完 30 秒还没等到响应头」就必然报超时 —— 而 GitHub 侧
/// 通常还在处理。所以上传单独一套：握手仍 30s，等响应按体积给预算（见 `upload_response_budget`）。
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// 保底速度：预算 = 60s + 体积 / 这个值。
///
/// 2026-10-28 从 256 KB/s 下调到 64 KB/s：t4 实测本机 ~110 KiB/s，
/// 按 256 KB/s 算的话每一段都必然撞超时（用户侧表现就是「大包永远下不完」）。
/// 64 KB/s 只用于**给慢链路留活路**，不代表我们对速度的期望。
const MIN_TRANSFER_SPEED: u64 = 64 * 1024;
/// 预算下限，也是「体积未知」时的兜底
const TRANSFER_BUDGET_FLOOR: Duration = Duration::from_secs(60);
/// 上传后「等响应头」的预算下限。
///
/// 上传和下载不一样：body 送完只是把字节推给了对方，GitHub 还要落盘、算校验、登记资产，
/// 这段处理时间与服务端负载有关，不随我们的带宽变化。给一个不低于 5 分钟的底，避免
/// 「body 传完了、响应头还没来」被当成失败 —— 那正是 0.9.1 报障的现象（20.4 MB 传了 107s，
/// 再等 30s 就报超时，而 GitHub 侧其实还在处理）。
pub const UPLOAD_RESPONSE_FLOOR: Duration = Duration::from_secs(300);
/// 上传「等响应头」预算的硬上限：body 送完后 GitHub 的落盘 / 登记不该以小时计；封顶避免
/// 死代理、半死连接让我们空等到几小时（P3）。15 分钟足够大包在慢网传完后等服务端。
pub const UPLOAD_RESPONSE_CEILING: Duration = Duration::from_secs(15 * 60);
/// 上传 body 发送预算的兜底上限：只是安全网，对正常上传**永不触发** —— 单片最大 512 MiB，
/// 即使按保底速度 64 KB/s 也只需 ~2.3h，远小于这个 3h 上限。它只在「单次传输异常巨大」时兜底，
/// 避免真的把发送阶段拖到十几小时（P3）。
pub const UPLOAD_BODY_CEILING: Duration = Duration::from_secs(3 * 60 * 60);
/// 分段下载的段大小：每段一个独立的 Range 请求。
///
/// 为什么必须分段：ureq 的 `timeout_recv_body` 是**收完整个 body 的总预算**，
/// 没有「每读一次」的口子。一口气下一整包时，连接卡住只能等预算耗尽（5 GB ≈ 5.7 小时）。
/// 切成 64 MB 一段之后，每段自己的预算是「64 MB / 256 KB/s ≈ 4 分钟」，
/// 卡住最多浪费一段；而且段与段之间天然就是断点，重试直接从那一段接着下。
/// 2026-10-28 从 64 MiB 收到 16 MiB：段越小，单段预算越短、慢网上越不容易整段超时；
/// 代价只是请求数变多（5 GB / 16 MiB ≈ 320 次，GitHub 扛得住）。
pub const RANGE_CHUNK: u64 = 16 * 1024 * 1024;

/// 按体积算传输预算：60s 起步 + 体积 / 保底速度。
pub fn transfer_budget(size_hint: Option<u64>) -> Duration {
    match size_hint {
        Some(size) if size > 0 => {
            TRANSFER_BUDGET_FLOOR + Duration::from_secs(size / MIN_TRANSFER_SPEED)
        }
        _ => TRANSFER_BUDGET_FLOOR,
    }
}

/// 上传请求「等响应头」的预算：按体积算，且不低于 [`UPLOAD_RESPONSE_FLOOR`]。
///
/// 体积越大，GitHub 侧处理（落盘 / 登记 / 校验）越久，所以继续按体积给；
/// 下限兜住「小包但服务端很慢」，上限 [`UPLOAD_RESPONSE_CEILING`] 兜住「大包但服务端没响应」
/// 的空等。20 MB ≈ 380s；再大也不会超过 15 分钟。
pub fn upload_response_budget(size_hint: u64) -> Duration {
    transfer_budget(Some(size_hint))
        .max(UPLOAD_RESPONSE_FLOOR)
        .min(UPLOAD_RESPONSE_CEILING)
}

/// 上传 body 预算：按体积算，但封顶 [`UPLOAD_BODY_CEILING`]（防止死连接空等几小时）。
fn upload_body_budget(size_hint: u64) -> Duration {
    transfer_budget(Some(size_hint)).min(UPLOAD_BODY_CEILING)
}

/// TLS 三件套缺一不可：provider 选 native-tls（未开 rustls 特性时默认值是 rustls，
/// 会在运行时报「provider is Rustls but feature is not enabled」）；
/// 根证书必须显式改成 PlatformVerifier，否则默认的 WebPki 会去找我们没启用的
/// `native-tls-webpki-roots` 内置证书清单 —— 而系统证书库才是我们想要的。
fn tls_config() -> ureq::tls::TlsConfig {
    ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build()
}

/// 建一个「一次用完就丢」的 agent：它只是连接池 + 配置，
/// 而各通道的超时口径不同（索引 8s / API 20s / 更新清单 30s），按需建更直白。
fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .user_agent(USER_AGENT)
        .timeout_global(Some(timeout))
        .tls_config(tls_config())
        // 4xx/5xx 不当异常抛：调用方要自己读 status（现役版就是读 res.status）
        .http_status_as_error(false)
        .build()
        .into()
}

/// 传文件用的 agent：握手快速失败，body 按体积给预算，总时限不再压死。
fn transfer_agent(size_hint: Option<u64>) -> ureq::Agent {
    let budget = transfer_budget(size_hint);
    ureq::Agent::config_builder()
        .user_agent(USER_AGENT)
        .timeout_global(None)
        .timeout_connect(Some(HANDSHAKE_TIMEOUT))
        .timeout_send_request(Some(HANDSHAKE_TIMEOUT))
        .timeout_recv_response(Some(HANDSHAKE_TIMEOUT))
        .timeout_await_100(Some(HANDSHAKE_TIMEOUT))
        .timeout_recv_body(Some(budget))
        .timeout_send_body(Some(budget))
        .tls_config(tls_config())
        .http_status_as_error(false)
        .build()
        .into()
}

/// 上传用的 agent：握手仍快速失败，但「等响应头」按上传预算给（见 `upload_response_budget`）。
///
/// 只给 `send_file` 用；下载仍走 `transfer_agent`（那边 body 是流式分段读的，等响应头 30s 够）。
fn upload_agent(size_hint: u64) -> ureq::Agent {
    let body_budget = upload_body_budget(size_hint);
    ureq::Agent::config_builder()
        .user_agent(USER_AGENT)
        .timeout_global(None)
        .timeout_connect(Some(HANDSHAKE_TIMEOUT))
        .timeout_send_request(Some(HANDSHAKE_TIMEOUT))
        .timeout_recv_response(Some(upload_response_budget(size_hint)))
        .timeout_await_100(Some(HANDSHAKE_TIMEOUT))
        .timeout_recv_body(Some(body_budget))
        .timeout_send_body(Some(body_budget))
        .tls_config(tls_config())
        .http_status_as_error(false)
        .build()
        .into()
}

/// 把底层错误翻成现役版同款文案。
///
/// `body_budget` / `response_budget` 是**这个请求**真实的收/发 body 与等响应头预算：
/// 文案里的秒数必须是它们，不能拍一个全局常量 —— 否则用户看到的「30s」和真实配置无关，
/// 排查方向会被带偏（0.9.1 报障里就是这么被误导的）。
fn friendly(message: &str, body_budget: Duration, response_budget: Duration) -> String {
    let lower = message.to_ascii_lowercase();
    if lower.contains("timeout") || lower.contains("timed out") || lower.contains("deadline") {
        // L1（2026-10-28）：以前一律报「传输预算」的秒数 —— 实测 30s 的握手超时被写成
        // 「请求超时（7307s）」，用户以为还要等两小时。按错误文本判断是哪一段超时，报真实秒数。
        let (phase, seconds) = if lower.contains("connect") {
            ("连接", HANDSHAKE_TIMEOUT.as_secs())
        } else if lower.contains("handshake") || lower.contains("tls") {
            ("握手", HANDSHAKE_TIMEOUT.as_secs())
        } else if lower.contains("send body") {
            // 上传 body 阶段超时：预算按体积给（body_budget），别错报成「读数据」
            ("发送数据", body_budget.as_secs())
        } else if lower.contains("send request") || lower.contains("await 100") {
            ("发送请求", HANDSHAKE_TIMEOUT.as_secs())
        } else if lower.contains("response") || lower.contains("header") {
            ("等响应", response_budget.as_secs())
        } else {
            ("读数据", body_budget.as_secs())
        };
        format!("请求超时（{phase} {seconds}s）")
    } else {
        message.to_string()
    }
}

/// 统一挂上自定义头（ureq 的 `RequestBuilder<B>` 对任何 body 状态都提供 `header`）
fn with_headers<B>(
    mut request: ureq::RequestBuilder<B>,
    headers: &[(&str, &str)],
) -> ureq::RequestBuilder<B> {
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request
}

/// 发一个请求并把响应体整个读回来。
///
/// ureq 3 的 builder 分「有 body / 无 body」两种状态，所以这里按方法分派：
/// GET/HEAD/DELETE 走 `call()`，POST/PUT/PATCH 走 `send()`（无 body 时发空串，
/// GitHub 的建 fork / 建 ref 端点都接受空体）。
pub fn send(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<(&[u8], &str)>,
    timeout: Duration,
) -> Result<Response, String> {
    let agent = agent(timeout);
    let (bytes, content_type) = match body {
        Some((bytes, content_type)) => (bytes, content_type),
        None => (&[][..], "application/json"),
    };
    let upper = method.to_ascii_uppercase();
    let result = match upper.as_str() {
        "GET" => with_headers(agent.get(url), headers).call(),
        "HEAD" => with_headers(agent.head(url), headers).call(),
        "DELETE" => with_headers(agent.delete(url), headers).call(),
        "POST" => with_headers(agent.post(url), headers)
            .header("Content-Type", content_type)
            .send(bytes),
        "PUT" => with_headers(agent.put(url), headers)
            .header("Content-Type", content_type)
            .send(bytes),
        "PATCH" => with_headers(agent.patch(url), headers)
            .header("Content-Type", content_type)
            .send(bytes),
        _ => return Err(format!("不支持的请求方法：{method}")),
    };
    read_response(result, timeout, timeout)
}

/// 把一次请求的结果收成一个 `Response`（状态码 + 整个 body + oauth scopes）。
///
/// `body_budget` / `response_budget` 只用于超时文案：普通请求里它们都是同一个总时限；
/// 上传请求里等响应头的预算比 body 大得多（见 `upload_response_budget`），必须分开报。
fn read_response(
    result: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    body_budget: Duration,
    response_budget: Duration,
) -> Result<Response, String> {
    let mut response =
        result.map_err(|err| friendly(&err.to_string(), body_budget, response_budget))?;
    let status = response.status().as_u16();
    let oauth_scopes = response
        .headers()
        .get("x-oauth-scopes")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_string());
    // 上限 64 MB：没有上限时一个坏掉/被劫持的网关能靠超大响应把进程顶到 abort
    // （[profile.release] 是 panic="abort"，一次 OOM 就是整个启动器消失）。
    const MAX_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;
    let mut buffer = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut buffer)
        .map_err(|err| format!("读取响应失败：{err}"))?;
    if buffer.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("响应超过 64 MB，已中止读取".to_string());
    }
    Ok(Response {
        status,
        body: buffer,
        oauth_scopes,
    })
}

/// GET 文本（`accept` 一般是 `application/json`）
pub fn get(url: &str, accept: &str, timeout: Duration) -> Result<Response, String> {
    send("GET", url, &[("Accept", accept)], None, timeout)
}

/// GitHub REST 调用：对齐现役版 `githubSubmit.ts::call()` 的请求头与超时。
/// `X-GitHub-Api-Version` 必须带上，否则部分端点会退回旧版行为。
pub fn github_api(
    token: &str,
    method: &str,
    path: &str,
    body: Option<&serde_json::Value>,
    timeout: Duration,
) -> Result<Response, String> {
    let url = format!("https://api.github.com{path}");
    let authorization = format!("Bearer {token}");
    let mut headers: Vec<(&str, &str)> = vec![
        ("Authorization", authorization.as_str()),
        ("Accept", "application/vnd.github+json"),
        ("X-GitHub-Api-Version", "2022-11-28"),
    ];
    let payload = match body {
        Some(value) => {
            let bytes =
                serde_json::to_vec(value).map_err(|err| format!("请求体序列化失败：{err}"))?;
            headers.push(("Content-Type", "application/json"));
            Some(bytes)
        }
        None => None,
    };
    let body_ref = payload
        .as_ref()
        .map(|bytes| (bytes.as_slice(), "application/json"));
    send(method, &url, &headers, body_ref, timeout)
}
/// 流式下载到本地文件，边下边回报进度（`on_progress(已下字节, 总字节)`）。
///
/// `total` 优先取 `Content-Range` 里的远端总长，其次 `Content-Length`，都没有就是 `None`。
/// 中途失败**保留**半截文件 —— 下一次调用会从这里接着下（断点续传）。
pub fn download(
    url: &str,
    dest: &Path,
    size_hint: Option<u64>,
    on_progress: impl FnMut(u64, Option<u64>),
) -> Result<DownloadOutcome, String> {
    download_cancellable(url, dest, size_hint, || false, on_progress)
}

/// 切换到下一个来源前是否必须清掉半成品。
///
/// 有最终 sha256 兜底时才允许跨来源续传；没有哈希时沿用旧口径「换源就删」，
/// 避免把两个来源的字节拼成一个无法校验的包。
pub fn source_switch_clears_partial(source_index: usize, expected_sha256: &str) -> bool {
    source_index > 0 && expected_sha256.trim().is_empty()
}

/// 全部来源都失败后是否必须清掉残片。
///
/// 多来源但缺摘要时，残片可能来自任意一个镜像；下一次重试又从第一个来源开始，
/// 若保留它就会被 Range 接着当成本地前缀，拼出跨来源的坏包。
pub fn source_failure_clears_partial(source_count: usize, expected_sha256: &str) -> bool {
    source_count > 1 && expected_sha256.trim().is_empty()
}

/// `download` 的可取消 + 可续传版本。
///
/// 三件事：
///   1. **断点续传**：`dest` 已有半截就带 `Range` 接着下、以 append 写回去；
///      服务端不认 Range（回 200）时先清空再下，**绝不把两份字节接在一起**。
///   2. **分段**：每段一个 Range 请求（`RANGE_CHUNK`），于是单次请求的收 body 预算
///      是分钟级而不是「5 GB 一整条」的小时级；一段卡住最多浪费一段。
///   3. **可取消**：每读一块前问一次 `is_cancelled`（ureq 没有中断正在等的 socket 的口子）。
///
/// 取消与网络失败一样回 `Err`；半截文件保留，等下一次续传。
pub fn download_cancellable(
    url: &str,
    dest: &Path,
    size_hint: Option<u64>,
    mut is_cancelled: impl FnMut() -> bool,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> Result<DownloadOutcome, String> {
    let mut resumed_from = std::fs::metadata(dest).map(|meta| meta.len()).unwrap_or(0);
    let mut written = resumed_from;
    // 因为「服务端回的区间不对」而重启的次数（M2：最多允许一次）
    let mut restarted: u32 = 0;
    let mut total = size_hint.filter(|size| *size > 0);

    loop {
        if is_cancelled() {
            return Err(CANCELLED.to_string());
        }
        if let Some(total) = total {
            // 本地比远端还长：不可能是合法的半截包（多半是上一次写坏了/被塞了东西）。
            // 丢掉重来，绝不能让「长度够」当成「已经下好了」—— 那正是 0.6.2 的毒缓存成因。
            if written > total {
                let _ = std::fs::remove_file(dest);
                written = 0;
                // 这份本地文件作废了，实际是从 0 开始的（t6 复核残留③：口径要如实）
                resumed_from = 0;
            }
            if written >= total {
                break;
            }
        }

        let start = written;
        let end = start.saturating_add(RANGE_CHUNK - 1);
        let want = end - start + 1;
        // M1（2026-10-28）：服务端**有权不认 Range**（回 200），这一趟就会把整包读进来。
        // 从 0 开始的那一次请求按整包体积给预算；续传段仍按一段给（卡住最多浪费一段）。
        let budget_hint = if start == 0 {
            want.max(size_hint.unwrap_or(0))
        } else {
            want
        };
        let budget = transfer_budget(Some(budget_hint));
        let mut response = transfer_agent(Some(budget_hint))
            .get(url)
            .header("Range", &format!("bytes={start}-{end}"))
            .call()
            .map_err(|err| friendly(&err.to_string(), budget, HANDSHAKE_TIMEOUT))?;
        let status = response.status().as_u16();
        if status == 416 {
            // 416 必须用 Content-Range 的 `bytes */<total>` 证明本地已经到头；
            // 只凭 416 就 break 会把超长/来源不明的残片当成完整包（毒缓存）。
            let reported_total = response
                .headers()
                .get("content-range")
                .and_then(|value| value.to_str().ok())
                .and_then(parse_unsatisfied_range_total);
            if reported_total == Some(written) {
                break;
            }
            let _ = std::fs::remove_file(dest);
            restarted += 1;
            if restarted > 1 {
                return Err(match reported_total {
                    Some(total) => {
                        format!("服务端返回 HTTP 416（本地 {written} 字节，远端 {total} 字节）")
                    }
                    None => "服务端返回 HTTP 416，且 Content-Range 未给出有效总长".to_string(),
                });
            }
            if let Some(size) = reported_total {
                total = Some(size);
            }
            written = 0;
            resumed_from = 0;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}"));
        }
        // 206 = 服务端认了 Range，只给这一段的字节；200 = 它不认（或整包比请求的范围还小）
        let partial = status == 206;

        // M2（2026-10-28）：206 必须回**我们请求的那个起点**。说谎的镜像回一段别处的字节，
        // 拼出来的包 sha256 必然对不上 —— 但那是「运气好被兜住」；这里当场核对，
        // 对不上就丢掉重来一次（仅一次，避免和坏镜像无限互搏）。
        if partial {
            let served_from = response
                .headers()
                .get("content-range")
                .and_then(|value| value.to_str().ok())
                .and_then(parse_range_start);
            if let Some(served) = served_from {
                if served != start {
                    let _ = std::fs::remove_file(dest);
                    restarted += 1;
                    if restarted > 1 {
                        return Err(format!("服务端回的区间起点是 {served}，不是请求的 {start}"));
                    }
                    written = 0;
                    continue;
                }
            }
        }

        // 远端总长：Content-Range 最准，其次 Content-Length
        let header_total = response
            .headers()
            .get("content-range")
            .and_then(|value| value.to_str().ok())
            .and_then(parse_range_total);
        let content_length = response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok());

        let mut file = if partial {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(dest)
                .map_err(|err| format!("写不进目标文件：{err}"))?
        } else {
            // 不支持 Range：本文件从零重来（半截那份作废，绝不影响正确性）
            written = 0;
            File::create(dest).map_err(|err| format!("写不进目标文件：{err}"))?
        };

        if let Some(size) = header_total {
            total = Some(size);
        } else if total.is_none() {
            if let Some(len) = content_length {
                total = Some(if partial { written + len } else { len });
            }
        }

        let mut reader = response.body_mut().as_reader();
        let mut buffer = vec![0u8; 64 * 1024];
        let mut got: u64 = 0;
        loop {
            if is_cancelled() {
                return Err(CANCELLED.to_string());
            }
            let read = reader
                .read(&mut buffer)
                .map_err(|err| friendly(&err.to_string(), budget, HANDSHAKE_TIMEOUT))?;
            if read == 0 {
                break;
            }
            file.write_all(&buffer[..read])
                .map_err(|err| format!("写盘失败：{err}"))?;
            written += read as u64;
            got += read as u64;
            on_progress(written, total);
            // 段下够了就收手：服务端有可能给得比请求的多（按整包回），多出来的不能算进去
            if partial && got >= want {
                break;
            }
        }
        let _ = file.flush();

        if !partial {
            // 整包（不支持 Range）已经下完
            break;
        }
        if got < want {
            // 服务端这一段没给满 = 到远端末尾了
            break;
        }
    }

    Ok(DownloadOutcome {
        bytes: written,
        resumed_from,
    })
}

/// `Content-Range: bytes 0-16777215/5368709120` → 起点 0；取不到就是 None。
///
/// M2（2026-10-28）用它核对「服务端回的这段是不是我们请求的那段」：
/// 说谎的镜像回一段别处的内容，拼出来的包 sha256 必然对不上，但那是运气好被兜住，
/// 这里当场就能发现。
fn parse_range_start(value: &str) -> Option<u64> {
    let after_unit = value.trim().strip_prefix("bytes").unwrap_or(value.trim());
    let range = after_unit.trim().split('/').next()?;
    let start = range.split('-').next()?;
    start.trim().parse::<u64>().ok()
}

/// `Content-Range: bytes 0-67108863/5368709120` → 总长 5368709120；取不到就是 None。
fn parse_range_total(value: &str) -> Option<u64> {
    value
        .rsplit('/')
        .next()
        .map(str::trim)
        .filter(|part| *part != "*")
        .and_then(|part| part.parse::<u64>().ok())
}

/// 416 的 `Content-Range: bytes */<total>` → 远端总长；其它形状一律不认。
fn parse_unsatisfied_range_total(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    let after_unit = trimmed.strip_prefix("bytes")?.trim_start();
    let total = after_unit.strip_prefix("*/")?.trim();
    total.parse::<u64>().ok()
}

/// 流式上传一个文件：body 从磁盘按块读，**不把整个文件读进内存**。
///
/// 为什么传 `File` 而不是 `&[u8]`：ureq 对 `File` 走 `LengthDelimited`（自动带上
/// Content-Length、不分块），正是 GitHub 上传发布资产要的口径；换成
/// `SendBody::from_reader` 的话 size 是 None，会退化成 chunked，GitHub 不一定收。
pub fn send_file(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    file: File,
    content_type: &str,
    size_hint: u64,
) -> Result<Response, String> {
    let agent = upload_agent(size_hint);
    let upper = method.to_ascii_uppercase();
    let result = match upper.as_str() {
        "POST" => with_headers(agent.post(url), headers)
            .header("Content-Type", content_type)
            .send(file),
        "PUT" => with_headers(agent.put(url), headers)
            .header("Content-Type", content_type)
            .send(file),
        _ => return Err(format!("不支持的请求方法：{method}")),
    };
    read_response(
        result,
        upload_body_budget(size_hint),
        upload_response_budget(size_hint),
    )
}

/* ------------------------------ 系统代理注入 ------------------------------ */
//
// 启动器自己的请求走 ureq 的 win-system-proxy，已经用系统代理；但外部子进程（服务端 Setup
// 里的市场 seeder 用 reqwest）只认 HTTP(S)_PROXY 环境变量，不读 Windows 的系统代理设置。
// 国内直连 Cloudflare 的 everef 只有几 KB/s，2026-12-24 实测注入系统代理后 2.7 KB/s → 3.3 MB/s。

/// 给外部进程套上系统代理：环境变量优先，其次读 Windows `Internet Settings`。
pub(crate) fn apply_system_proxy(command: &mut tokio::process::Command) {
    let Some((http, https)) = system_proxy_urls() else {
        return;
    };
    for key in ["HTTP_PROXY", "http_proxy"] {
        command.env(key, &http);
    }
    for key in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] {
        command.env(key, &https);
    }
    command
        .env("NO_PROXY", "127.0.0.1,localhost,::1")
        .env("no_proxy", "127.0.0.1,localhost,::1");
}

fn system_proxy_urls() -> Option<(String, String)> {
    if let Some(raw) = env_proxy() {
        let url = normalize_proxy(&raw)?;
        return Some((url.clone(), url));
    }
    #[cfg(windows)]
    {
        parse_proxy_server(&registry_proxy()?)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn env_proxy() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(value) = std::env::var(key) {
            if !value.trim().is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn normalize_proxy(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    })
}

/// `ProxyServer` 两种写法都认：`127.0.0.1:10808` 或 `http=…;https=…`。
fn parse_proxy_server(raw: &str) -> Option<(String, String)> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if !raw.contains('=') {
        let url = normalize_proxy(raw)?;
        return Some((url.clone(), url));
    }
    let mut http = None;
    let mut https = None;
    for part in raw.split(';') {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        match key.trim().to_ascii_lowercase().as_str() {
            "http" => http = normalize_proxy(value),
            "https" => https = normalize_proxy(value),
            _ => {}
        }
    }
    let fallback = https.clone().or_else(|| http.clone())?;
    Some((
        http.unwrap_or_else(|| fallback.clone()),
        https.unwrap_or(fallback),
    ))
}

/// 读 `HKCU\...\Internet Settings` 的 ProxyEnable / ProxyServer（PAC 不支持，够用即可）。
#[cfg(windows)]
fn registry_proxy() -> Option<String> {
    let output = std::process::Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut enabled = false;
    let mut server = None;
    for line in text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        match parts.first().copied() {
            Some("ProxyEnable") => {
                enabled = parts.get(2).is_some_and(|value| value.trim() != "0x0");
            }
            Some("ProxyServer") if parts.len() >= 3 => {
                server = Some(parts[2..].join(" "));
            }
            _ => {}
        }
    }
    let server = server?;
    // 系统开关关着但配的是本机回环代理（v2rayN 之类）时也用：本机端口在监听就是用户的意图。
    let loopback =
        server.contains("127.0.0.1") || server.contains("localhost") || server.contains("[::1]");
    (enabled || loopback).then_some(server)
}

#[cfg(test)]
pub(crate) mod test_http {
    use std::io::{Read, Write};
    use std::net::{Shutdown, SocketAddr, TcpListener};
    use std::sync::{Arc, Mutex};

    pub(crate) enum Reply {
        Payload {
            body: Vec<u8>,
            honor_range: bool,
            truncate_after: Option<usize>,
        },
        Raw {
            status: u16,
            body: Vec<u8>,
        },
        Close,
    }

    pub(crate) struct TestServer {
        addr: SocketAddr,
        ranges: Arc<Mutex<Vec<Option<String>>>>,
    }

    impl TestServer {
        pub(crate) fn start<F>(handler: F) -> Self
        where
            F: Fn(usize) -> Reply + Send + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().expect("addr");
            let ranges = Arc::new(Mutex::new(Vec::new()));
            let records = ranges.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { break };
                    let mut head = Vec::new();
                    let mut chunk = [0u8; 1024];
                    loop {
                        let read = stream.read(&mut chunk).unwrap_or(0);
                        if read == 0 {
                            break;
                        }
                        head.extend_from_slice(&chunk[..read]);
                        if head.windows(4).any(|window| window == b"\r\n\r\n")
                            || head.len() >= 64 * 1024
                        {
                            break;
                        }
                    }
                    let head_text = String::from_utf8_lossy(&head);
                    let range = head_text
                        .lines()
                        .find(|line| line.to_ascii_lowercase().starts_with("range:"))
                        .and_then(|line| line.split_once(':'))
                        .map(|(_, value)| value.trim().to_string());
                    let index = {
                        let mut recorded = records.lock().unwrap();
                        let index = recorded.len();
                        recorded.push(range.clone());
                        index
                    };
                    let (head, body) = match handler(index) {
                        Reply::Close => {
                            let _ = stream.shutdown(Shutdown::Both);
                            continue;
                        }
                        Reply::Raw { status, body } => (
                            format!(
                                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
                                body.len()
                            ),
                            body,
                        ),
                        Reply::Payload {
                            body,
                            honor_range,
                            truncate_after,
                        } => {
                            let total = body.len() as u64;
                            let mut status = 200u16;
                            let mut start = 0u64;
                            let mut end = total.saturating_sub(1);
                            let mut slice: &[u8] = &body;
                            if honor_range {
                                if let Some((from, to)) =
                                    range.as_deref().and_then(parse_range_header)
                                {
                                    if from >= total {
                                        status = 416;
                                        start = 0;
                                        end = 0;
                                        slice = &[];
                                    } else {
                                        status = 206;
                                        start = from;
                                        end = to.min(total.saturating_sub(1));
                                        slice = &body[start as usize..=end as usize];
                                    }
                                }
                            }
                            let mut response_head = format!(
                                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n",
                                slice.len()
                            );
                            if status == 206 {
                                response_head.push_str(&format!(
                                    "Content-Range: bytes {start}-{end}/{total}\r\n"
                                ));
                            } else if status == 416 {
                                response_head
                                    .push_str(&format!("Content-Range: bytes */{total}\r\n"));
                            }
                            response_head.push_str("\r\n");
                            let send_len = truncate_after
                                .map(|limit| limit.min(slice.len()))
                                .unwrap_or(slice.len());
                            (response_head, slice[..send_len].to_vec())
                        }
                    };
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(&body);
                    let _ = stream.flush();
                    let _ = stream.shutdown(Shutdown::Both);
                }
            });
            TestServer { addr, ranges }
        }

        pub(crate) fn url(&self, path: &str) -> String {
            format!("http://{}{}", self.addr, path)
        }

        pub(crate) fn ranges(&self) -> Vec<Option<String>> {
            self.ranges.lock().unwrap().clone()
        }
    }

    fn parse_range_header(value: &str) -> Option<(u64, u64)> {
        let spec = value.trim().strip_prefix("bytes=")?;
        let (from, to) = spec.split_once('-')?;
        let from = from.trim().parse::<u64>().ok()?;
        let to = to.trim();
        let to = if to.is_empty() {
            u64::MAX
        } else {
            to.parse::<u64>().ok()?
        };
        Some((from, to))
    }
}

#[cfg(test)]
mod tests {
    use super::test_http::{Reply, TestServer};
    use super::*;

    #[test]
    fn proxy_server_accepts_plain_and_per_scheme_forms() {
        assert_eq!(
            parse_proxy_server("127.0.0.1:10808"),
            Some((
                "http://127.0.0.1:10808".into(),
                "http://127.0.0.1:10808".into()
            ))
        );
        assert_eq!(
            parse_proxy_server("http=127.0.0.1:10808;https=127.0.0.1:10809"),
            Some((
                "http://127.0.0.1:10808".into(),
                "http://127.0.0.1:10809".into()
            ))
        );
        assert_eq!(parse_proxy_server("  "), None);
    }

    #[test]
    fn friendly_translates_timeouts() {
        // L1 之后文案带阶段名：连接/握手用 30s 的握手超时，等响应/读数据用**本次请求**的预算
        assert_eq!(
            friendly(
                "timed out waiting for response",
                Duration::from_secs(8),
                Duration::from_secs(385)
            ),
            "请求超时（等响应 385s）"
        );
        assert_eq!(
            friendly(
                "Deadline has elapsed",
                Duration::from_secs(20),
                Duration::from_secs(20)
            ),
            "请求超时（读数据 20s）"
        );
        // 其它错误原样透出，方便用户看到 DSN / 证书之类的真实原因
        assert_eq!(
            friendly(
                "connection refused",
                Duration::from_secs(8),
                Duration::from_secs(8)
            ),
            "connection refused"
        );
    }

    #[test]
    fn source_switch_only_clears_partial_without_a_hash() {
        // 同一个来源重试不清：断点续传靠它
        assert!(!source_switch_clears_partial(0, ""));
        assert!(!source_switch_clears_partial(0, "abc"));
        // 换来源：没有整包/分片 sha256 才清，有哈希则保留续传
        assert!(source_switch_clears_partial(1, ""));
        assert!(source_switch_clears_partial(2, "   "));
        assert!(!source_switch_clears_partial(1, "abc"));
    }

    #[test]
    fn source_failure_only_clears_partial_for_unverified_multi_source() {
        assert!(source_failure_clears_partial(2, ""));
        assert!(source_failure_clears_partial(3, "   "));
        assert!(!source_failure_clears_partial(1, ""));
        assert!(!source_failure_clears_partial(2, "abc"));
    }

    /// 0.9.1 报障回归：上传请求的「等响应」预算必须按体积给，不能退回 30s。
    /// 20.4 MB 的 release 资产在慢代理上传 107s 后，GitHub 还要处理一阵；
    /// 30s 的响应头预算必然误判成失败。
    #[test]
    fn upload_response_budget_is_never_the_handshake_budget() {
        let twenty_mb = 20 * 1024 * 1024;
        assert!(
            upload_response_budget(twenty_mb) >= Duration::from_secs(300),
            "20 MB 的响应预算不能低于 300s"
        );
        assert!(
            upload_response_budget(twenty_mb) > HANDSHAKE_TIMEOUT,
            "上传等响应不能用握手口径"
        );
        // 小包也要有 5 分钟底价（服务端处理时间与我们的带宽无关）
        assert_eq!(upload_response_budget(0), UPLOAD_RESPONSE_FLOOR);
        assert_eq!(upload_response_budget(1024), UPLOAD_RESPONSE_FLOOR);
        // 大包按体积放宽但有硬上限：512 MiB 的传输预算约 8252s，等响应预算封顶到 15 分钟
        let big = 512 * 1024 * 1024;
        assert_eq!(upload_response_budget(big), UPLOAD_RESPONSE_CEILING);
        // 文案里的秒数必须来自这个预算，而不是握手常量
        assert_eq!(
            friendly(
                "timeout: receive response",
                transfer_budget(Some(twenty_mb)),
                upload_response_budget(twenty_mb)
            ),
            format!(
                "请求超时（等响应 {}s）",
                upload_response_budget(twenty_mb).as_secs()
            )
        );
    }

    /// P3：上传 body / 等响应预算都有硬上限，死代理 / 半死连接不会把我们拖几小时。
    #[test]
    fn upload_budgets_are_capped_against_dead_links() {
        let huge = 2 * 1024 * 1024 * 1024u64; // 2 GiB
        assert_eq!(upload_response_budget(huge), UPLOAD_RESPONSE_CEILING);
        assert_eq!(upload_body_budget(huge), UPLOAD_BODY_CEILING);
        assert!(
            UPLOAD_RESPONSE_CEILING < UPLOAD_BODY_CEILING,
            "等响应上限应短于 body 上限"
        );
        // 中等体积仍按体积走、不触顶
        assert!(upload_response_budget(20 * 1024 * 1024) < UPLOAD_RESPONSE_CEILING);
    }

    /// 传输预算按体积走：小包是分钟级，5 GB 这种大包也不再是「一个 120s 的死数」。
    #[test]
    fn transfer_budget_scales_with_size() {
        // 体积未知 → 地板价 60s
        assert_eq!(transfer_budget(None), Duration::from_secs(60));
        assert_eq!(transfer_budget(Some(0)), Duration::from_secs(60));
        // 一段（RANGE_CHUNK = 16 MiB）按保底速度 64 KiB/s 算 = 256s，加上 60s 底价；
        // 这正是「一段卡住最多浪费这么久」的口径。
        assert_eq!(
            transfer_budget(Some(RANGE_CHUNK)),
            Duration::from_secs(60 + 256)
        );
        // 单调：体积越大预算越宽
        assert!(transfer_budget(Some(512 * 1024 * 1024)) > transfer_budget(Some(RANGE_CHUNK)));
        // 5 GB 整包（不分段时）才是小时级 —— 而分段之后每段只按一段算
        assert!(transfer_budget(Some(5 * 1024 * 1024 * 1024)) > Duration::from_secs(3600));
    }

    /// M2：206 的起点要能核对（说慌的镜像靠它当场识破）
    #[test]
    fn parse_range_start_reads_the_served_offset() {
        assert_eq!(parse_range_start("bytes 0-16777215/5368709120"), Some(0));
        assert_eq!(
            parse_range_start("bytes 8388608-16777215/5368709120"),
            Some(8388608)
        );
        assert_eq!(parse_range_start("bytes */5368709120"), None);
        assert_eq!(parse_range_start("garbage"), None);
    }

    /// L1：超时文案要区分「握手/等响应」与「读数据」，不能一律报传输预算
    #[test]
    fn timeout_message_names_the_phase_that_fired() {
        let body = Duration::from_secs(7307);
        let response = Duration::from_secs(30);
        assert_eq!(
            friendly("Network Error: timed out reading response", body, response),
            "请求超时（等响应 30s）"
        );
        assert_eq!(
            friendly("timeout: connect timed out", body, response),
            "请求超时（连接 30s）"
        );
        // ureq 3.x 的 Timeout::SendBody 文案是 "timeout: send body"；上传 body 超时
        // 必须报「发送数据」+ 本次 body 预算，而不是落到 else 被写成「读数据」
        assert_eq!(
            friendly("timeout: send body", body, response),
            format!("请求超时（发送数据 {}s）", body.as_secs())
        );
        assert_eq!(
            friendly("connection reset by peer", body, response),
            "connection reset by peer"
        );
    }

    /// H1 回归：本地文件比远端**还长**时，不能因为「长度够」就当成已下好 ——
    /// 必须丢掉重来；否则残包会变成「每次都说成功、校验却永远不过」的毒缓存。
    #[test]
    fn download_truncates_a_local_file_longer_than_remote() {
        let payload: Vec<u8> = (0..3000u32).map(|n| (n % 251) as u8).collect();
        let server = TinyServer::start(payload.clone(), true);
        let dest = temp_dest("too-long");
        let mut bogus = payload.clone();
        bogus.extend_from_slice(b"GARBAGE-GARBAGE-GARBAGE");
        std::fs::write(&dest, &bogus).unwrap();

        let outcome =
            download(&server.url(), &dest, Some(payload.len() as u64), |_, _| {}).unwrap();
        assert_eq!(outcome.bytes, payload.len() as u64, "应当回到远端长度");
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            payload,
            "内容必须是干净重下的"
        );
        let _ = std::fs::remove_file(&dest);
    }

    /// 远端总长从 Content-Range 里取；取不到（* 或没有斜杠）就是 None
    #[test]
    fn parse_range_total_reads_remote_size() {
        assert_eq!(
            parse_range_total("bytes 0-67108863/5368709120"),
            Some(5368709120)
        );
        assert_eq!(parse_range_total("bytes 0-1/*"), None);
        assert_eq!(parse_range_total("garbage"), None);
    }

    #[test]
    fn parse_unsatisfied_range_total_requires_star_form() {
        assert_eq!(
            parse_unsatisfied_range_total("bytes */5368709120"),
            Some(5368709120)
        );
        assert_eq!(parse_unsatisfied_range_total("bytes */0"), Some(0));
        assert_eq!(parse_unsatisfied_range_total("bytes 0-1/123"), None);
        assert_eq!(parse_unsatisfied_range_total("bytes */*"), None);
        assert_eq!(parse_unsatisfied_range_total("garbage"), None);
    }

    #[test]
    fn download_restarts_when_416_reports_a_different_total() {
        let payload: Vec<u8> = (0..3000u32).map(|n| (n % 251) as u8).collect();
        let server = TinyServer::start(payload.clone(), true);
        let dest = temp_dest("416-diff");
        let mut stale = payload.clone();
        stale.extend_from_slice(b"stale-tail");
        std::fs::write(&dest, &stale).unwrap();

        let outcome = download(&server.url(), &dest, None, |_, _| {}).unwrap();
        assert_eq!(outcome.bytes, payload.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        let ranges = server.ranges();
        assert!(ranges.len() >= 2, "416 后应当清残片并从头重下：{ranges:?}");
        assert!(
            ranges[0]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=3010-"),
            "{ranges:?}"
        );
        assert!(
            ranges[1]
                .as_deref()
                .unwrap_or_default()
                .contains("bytes=0-"),
            "{ranges:?}"
        );
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn download_accepts_416_only_when_local_size_matches_reported_total() {
        let payload: Vec<u8> = (0..3000u32).map(|n| (n % 251) as u8).collect();
        let server = TinyServer::start(payload.clone(), true);
        let dest = temp_dest("416-match");
        std::fs::write(&dest, &payload).unwrap();

        let outcome = download(&server.url(), &dest, None, |_, _| {}).unwrap();
        assert_eq!(outcome.bytes, payload.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert_eq!(server.ranges().len(), 1, "本地已完整时不该重下");
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn download_does_not_trust_416_without_content_range_total() {
        let payload: Vec<u8> = (0..2048u32).map(|n| (n % 239) as u8).collect();
        let body = payload.clone();
        let server = TestServer::start(move |index| {
            if index == 0 {
                Reply::Raw {
                    status: 416,
                    body: Vec::new(),
                }
            } else {
                Reply::Payload {
                    body: body.clone(),
                    honor_range: true,
                    truncate_after: None,
                }
            }
        });
        let dest = temp_dest("416-no-header");
        std::fs::write(&dest, b"stale bytes").unwrap();

        let outcome = download(&server.url("/pkg.zip"), &dest, None, |_, _| {}).unwrap();
        assert_eq!(outcome.bytes, payload.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        let _ = std::fs::remove_file(&dest);
    }

    /// 一个只会发文件的最小 HTTP 靶子：支持 / 不支持 Range 两种行为都造得出来。
    /// 只用于测试 —— 真网链路由 `live_https_round_trip`（ignored）冒烟。
    struct TinyServer {
        server: TestServer,
    }

    impl TinyServer {
        fn start(payload: Vec<u8>, support_range: bool) -> Self {
            let server = TestServer::start(move |_| Reply::Payload {
                body: payload.clone(),
                honor_range: support_range,
                truncate_after: None,
            });
            TinyServer { server }
        }

        fn url(&self) -> String {
            self.server.url("/pkg.zip")
        }

        fn ranges(&self) -> Vec<Option<String>> {
            self.server.ranges()
        }
    }

    fn temp_dest(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("evejs-net-{tag}-{}.bin", std::process::id()))
    }

    /// 断点续传：本地已有半截 → 带 Range 接着下 → 拼出的整包与源字节一致。
    #[test]
    fn download_resumes_from_a_partial_file() {
        let payload: Vec<u8> = (0..5000u32).map(|n| (n % 251) as u8).collect();
        let server = TinyServer::start(payload.clone(), true);
        let dest = temp_dest("resume");
        std::fs::write(&dest, &payload[..1234]).unwrap();
        let outcome =
            download(&server.url(), &dest, Some(payload.len() as u64), |_, _| {}).unwrap();
        assert_eq!(outcome.resumed_from, 1234);
        assert_eq!(outcome.bytes, payload.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        let ranges = server.ranges();
        let first = ranges
            .first()
            .and_then(|item| item.clone())
            .unwrap_or_default();
        assert!(
            first.contains("bytes=1234-"),
            "第一次请求应当从断点开始：{ranges:?}"
        );
        let _ = std::fs::remove_file(&dest);
    }

    /// 服务端不认 Range（回 200）时必须**从头重写**，绝不能把旧字节留在前面。
    #[test]
    fn download_restarts_when_range_is_ignored() {
        let payload: Vec<u8> = (0..5000u32).map(|n| (n % 241) as u8).collect();
        let server = TinyServer::start(payload.clone(), false);
        let dest = temp_dest("no-range");
        std::fs::write(&dest, b"stale bytes").unwrap();
        let outcome =
            download(&server.url(), &dest, Some(payload.len() as u64), |_, _| {}).unwrap();
        assert_eq!(outcome.bytes, payload.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        let _ = std::fs::remove_file(&dest);
    }

    /// 本地已经是完整的一份：连请求都不该发（靠 size_hint 判断，省一次流量）。
    #[test]
    fn download_skips_when_local_file_is_complete() {
        let payload: Vec<u8> = (0..2048u32).map(|n| (n % 239) as u8).collect();
        let server = TinyServer::start(payload.clone(), true);
        let dest = temp_dest("complete");
        std::fs::write(&dest, &payload).unwrap();
        let outcome =
            download(&server.url(), &dest, Some(payload.len() as u64), |_, _| {}).unwrap();
        assert_eq!(outcome.bytes, payload.len() as u64);
        assert_eq!(outcome.resumed_from, payload.len() as u64);
        assert!(server.ranges().is_empty(), "已经齐了还发了请求");
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn response_json_is_lenient() {
        let ok = Response {
            status: 200,
            body: br#"{"a":1}"#.to_vec(),
            oauth_scopes: None,
        };
        assert_eq!(ok.json().and_then(|v| v["a"].as_u64()), Some(1));
        let broken = Response {
            status: 200,
            body: b"<html>502</html>".to_vec(),
            oauth_scopes: None,
        };
        assert!(broken.json().is_none());
        assert_eq!(broken.text(), "<html>502</html>");
    }

    /// 真机 HTTPS 冒烟（默认不跑）：验证 schannel + 系统代理这条链路真的能出网。
    /// 手动执行：`cargo test --lib net::tests::live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_https_round_trip() {
        let response = get(
            "https://api.github.com/",
            "application/json",
            Duration::from_secs(20),
        )
        .unwrap();
        assert!(
            response.status == 200 || response.status == 403,
            "status={}",
            response.status
        );
        assert!(!response.body.is_empty());
    }
}
