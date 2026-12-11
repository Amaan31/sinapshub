import { english } from "./locales/en";
import { indonesian } from "./locales/id";
import { BACKEND_GEN_EXACT, BACKEND_GEN_TEMPLATES } from "./locales/backend";

export type AppLanguage = "zh-CN" | "en" | "id";

const LANGUAGE_STORAGE_KEY = "maam_language";
const englishTranslations: Readonly<Record<string, string>> = english;
const indonesianTranslations: Readonly<Record<string, string>> = indonesian;

export function isAppLanguage(value: unknown): value is AppLanguage {
  return value === "zh-CN" || value === "en" || value === "id";
}

// Sinaps Hub: Bahasa Indonesia jadi bawaan untuk instalasi baru.
// Pilihan yang sudah disimpan (zh-CN / en / id) tetap dihormati.
function loadLanguage(): AppLanguage {
  try {
    const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (isAppLanguage(saved)) return saved;
  } catch {
  }
  return "id";
}

function titleFor(lang: AppLanguage): string {
  if (lang === "en") return "Sinaps Hub · AI Account Manager";
  if (lang === "id") return "Sinaps Hub · Pengelola Akun AI";
  return "Sinaps Hub";
}

function activeTranslations(): Readonly<Record<string, string>> | null {
  if (language === "en") return englishTranslations;
  if (language === "id") return indonesianTranslations;
  return null;
}

function lookup(source: string): string | undefined {
  const dict = activeTranslations();
  if (!dict) return undefined;
  if (Object.hasOwn(dict, source)) return dict[source];
  // Cadangan: kalau terjemahan Indonesia belum ada, pakai bahasa Inggris.
  if (language === "id" && Object.hasOwn(englishTranslations, source)) return englishTranslations[source];
  return undefined;
}

let language = loadLanguage();
document.documentElement.lang = language;
document.title = titleFor(language);

export function getLanguage(): AppLanguage {
  return language;
}

/** Tag BCP 47 untuk format jam/tanggal (Intl) yang mengikuti bahasa app, bukan bahasa sistem. */
export function dateLocale(): string {
  return language === "id" ? "id-ID" : language;
}

export function setLanguage(next: AppLanguage): void {
  language = next;
  document.documentElement.lang = next;
  document.title = titleFor(next);
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
  } catch {
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

type MessageValue = string | number | boolean | null | undefined;

function interpolate(message: string, values: MessageValue[]): string {
  if (values.length === 0) return message;
  return message.replace(/\{(\d+)\}/g, (placeholder, index) =>
    Number(index) < values.length ? String(values[Number(index)]) : placeholder
  );
}

export function t(source: string, ...values: MessageValue[]): string {
  const message = lookup(source) ?? source;
  return interpolate(message, values);
}

export function tHtml(source: string, ...values: MessageValue[]): string {
  const translated = lookup(source);
  const message = translated !== undefined ? escapeHtml(translated) : source;
  return interpolate(message, values);
}

const CJK_RE = /[\u4e00-\u9fff]/;

const BACKEND_EXACT_EN: Readonly<Record<string, string>> = {
  "每日上限": "Daily limit",
  "每月上限": "Monthly limit",
  "周限额": "Weekly limit",
  "5小时限额": "5h limit",
  "5小时": "5h",
  "每日": "Daily",
  "月上限": "Monthly",
  "额外": "Extra",
  "额外的使用额度": "Extra usage quota",
  "额外额度": "Extra quota",
  "基础额度": "Base quota",
  "免费额度": "Free quota",
  "订阅版": "Subscribed",
  "赠送版": "Complimentary",
  "免费版": "Free",
  "无限额度": "Unlimited",
  "额度充足": "Sufficient quota",
  "额度偏低": "Low quota",
  "额度已用尽": "Quota depleted",
  "已用尽": "Depleted",
  "已满": "Full",
  "用尽": "Depleted",
  "已限额": "Rate limited",
  "从不过期": "Never expires",
  "正在同步额度…": "Syncing quota…",
  "协议已连接": "Connected",
  "Dot 已连接": "Dot connected",
  "ChatGPT Dot 原生通道": "ChatGPT Dot Protocol",
  "ChatGPT 订阅": "ChatGPT Plan",
  "Hark 额度": "Hark Quota",
  "Hark 用量": "Hark Usage",
  "小豆额度": "Xiaodou Quota",
  "即将重置": "Resetting soon",
  "Credits 可用": "Credits available",
  "Credits 无限": "Unlimited credits",
  "正常": "Normal",
  "可用": "Available",
  "套餐": "Plan",
  "今日": "Today",
  "周": "Weekly",
  "云端连接测试通过": "Cloud connection verified",
  "WebDAV 连接测试通过": "WebDAV connection verified",
  "已手动加密上传至云端": "Encrypted & uploaded to cloud",
  "已从云端拉取并合并": "Pulled and merged from cloud",
  "自动静默同步完成": "Auto sync completed",
  "登录态变更已自动同步至云端": "Session update synced to cloud",
  "自动同步已关闭": "Auto sync is off",
  "云端尚无备份，变更后将自动创建": "No cloud backup yet; will create after changes",
  "Cue 登录成功，已接入原生协议通道": "Cue signed in via direct protocol",
  "Hark Google 登录成功，正在打开账号…": "Hark Google sign-in succeeded. Opening account…",
  "已同步 ChatGPT Dot 协议状态与额度信息": "Synced ChatGPT Dot status and quota",
  "已同步 Hark 轻量协议状态与额度": "Synced Hark status and quota",
  "已同步 Muse 轻量协议状态与额度": "Synced Muse status and quota",
  "已同步小豆协议状态与额度": "Synced Xiaodou status and quota",
  "已通过 Cookie 更新账号登录态并刷新页面": "Session updated via cookie and page reloaded",
  "已通过 Cookie 更新账号登录态，点击账号即可加载": "Session updated via cookie. Click the account to load",
  "已通过 Cookie 更新账号登录态，点击账号即可进入": "Session updated via cookie. Click the account to open",
  "已通过 Cookie 添加一个账号": "Account added via cookie",
  "已保存并启用全局前置线路中转代理": "Global relay proxy saved and enabled",
  "已关闭全局前置线路中转代理": "Global relay proxy disabled",
  "已开启协议抓包诊断：请在账号页面触发一次授权点击或文件上传，再到设置中导出抓包": "Packet diagnostics enabled. Trigger an auth click or upload, then export from Settings.",
  "已关闭协议抓包诊断": "Packet diagnostics disabled",
  "已在应用内打开 Google 授权弹窗，完成授权后将自动返回…": "Google sign-in popup opened. Returns automatically after completion…",
  "已在系统浏览器打开 Google 授权页；完成授权后本页连接器状态会自动同步（如回调页提示登录，请在系统浏览器登录同一 Muse 账号）": "Google sign-in opened in system browser. Sign in to the same Muse account to sync automatically.",
  "Google OAuth 按政策禁止内嵌 WebView，请使用邮箱、手机号登录，或点击账号设置使用「导入 Cookie」载入系统浏览器登录态": "Google OAuth blocks embedded WebViews. Sign in with email/phone or import cookies in Account Settings.",
  "已在系统浏览器打开站点，登录后可在账号设置导入 Cookie": "Opened the site in your browser. Sign in there, then import cookies in Account Settings.",
  "Google OAuth 按政策需使用系统浏览器，请使用邮箱/手机号登录，或在账号设置中通过「导入 Cookie」载入登录态": "Google OAuth requires the system browser. Sign in with email/phone or import cookies in Account Settings.",
  "OpenAI 浏览器授权等待超时（10 分钟），可重新点击登录": "OpenAI browser sign-in timed out (10 min). Try signing in again.",
  "该账号正在清理本地资料，请稍后重试或重新创建": "Account local data is still cleaning up. Retry shortly or recreate.",
  "账号归属核对失败，已回到管理页": "Account ownership check failed; returned to manager.",
  "上次已提交账号的系统 Profile 已丢失，已停留在管理页": "Saved account system profile is missing; stayed on manager.",
  "上次已提交账号的 Windows WebView2 资料目录缺失，已停留在管理页": "Saved Windows WebView2 profile folder is missing; stayed on manager.",
  "上次记录的账号键不存在或已清理，已回到管理页": "Last active account no longer exists; returned to manager.",
  "HTTP 端点认证失败（401/403），请检查认证头与令牌": "HTTP endpoint auth failed (401/403). Check auth header and token.",
  "HTTP 端点认证失败（401/403）": "HTTP endpoint auth failed (401/403)",
  "远端尚无备份文件（404）": "No remote backup file found (404)",
  "远端 HTTP 备份内容为空": "Remote HTTP backup is empty",
  "远端 HTTP 备份体积超出限制": "Remote HTTP backup exceeds size limit",
  "HTTP 同步端点连接成功，已检测到远端加密备份": "HTTP sync endpoint connected; remote encrypted backup found",
  "HTTP 同步端点连通（远端尚无备份，可点击上传创建）": "HTTP sync endpoint reachable (no remote backup yet; click upload to create)",
  "Cloudflare 槽位访问口令不匹配（401/403）": "Cloudflare slot access token mismatch (401/403)",
  "Cloudflare 槽位尚无备份文件（404）": "No backup in Cloudflare slot (404)",
  "Cloudflare 槽位内容为空": "Cloudflare slot content is empty",
  "Cloudflare 槽位体积超出限制": "Cloudflare slot payload exceeds size limit",
  "同步包超过 Cloudflare Worker 大小上限": "Sync bundle exceeds Cloudflare Worker size limit",
  "GitHub Token 无效或缺少 gist 权限": "GitHub Token invalid or missing gist scope",
  "GitHub Token 无效或已过期": "GitHub Token invalid or expired",
  "GitHub 认证失败或缺少 gist 权限（401/403）": "GitHub auth failed or missing gist scope (401/403)",
  "GitHub Token 无效或无权读取该 Gist（401/403）": "GitHub Token invalid or cannot read Gist (401/403)",
  "找不到指定的 GitHub Gist（404）": "GitHub Gist not found (404)",
  "找不到指定的 Gist ID（404），可留空以便上传时自动创建私有 Gist": "Gist ID not found (404). Leave blank to auto-create a private Gist on upload.",
  "找不到指定的 Gist ID（404），请清空 Gist ID 以重新自动创建私有 Gist": "Gist ID not found (404). Clear Gist ID to auto-create a private Gist.",
  "尚未绑定 GitHub Gist ID，请先从源设备上传或填写已有 Gist ID": "GitHub Gist ID is not bound yet. Upload from source device first or enter an existing Gist ID.",
  "尚未绑定 GitHub Gist ID，请先在源设备上传或填写 Gist ID": "GitHub Gist ID is not bound yet. Upload from source device first or enter an existing Gist ID.",
  "请填写有效的 GitHub Token（需包含 gist 权限）": "Enter a valid GitHub Token (with gist scope)",
  "请填写 GitHub Token（需具备 gist 权限）": "Enter a GitHub Token (with gist scope)",
  "请填写 GitHub Token": "Enter a GitHub Token",
  "Cloudflare 槽位访问口令至少需要 8 个字符": "Cloudflare access token must be at least 8 characters",
  "Cloudflare 槽位名仅支持 1~64 位字母、数字、下划线或连字符": "Cloudflare slot ID supports 1–64 alphanumeric, _ or - chars only",
  "正在连接下载服务器...": "Connecting to download server…",
  "正在下载安装包...": "Downloading installer…",
  "正在校验安装包完整性...": "Verifying installer integrity…",
  "安装包 SHA-256 校验失败，请重试": "Installer SHA-256 verification failed. Please retry.",
  "更新包 SHA-256 校验失败，请重试": "Update package SHA-256 verification failed. Please retry.",
  "请先开启“允许安装未知来源应用”，开启后返回再次点击安装": "Enable \"Install unknown apps\" in settings, then return and tap Install again.",
  "已调起系统安装器，请按提示完成覆盖更新": "System installer opened. Follow prompts to update.",
  "已有更新任务正在进行中": "An update task is already in progress",
  "当前仓库尚未发布任何 GitHub Release 版本。": "No GitHub Release has been published yet.",
  "已下载更新包并打开文件": "Update downloaded and opened",
  "已启动安装程序，正在退出并完成替换...": "Installer launched, exiting to update…",
  "已在 Safari 打开新版 IPA 下载地址，下载后请通过自签工具覆盖安装": "Opened new IPA URL in Safari. Install via your sideloading tool.",
  "已打开 DMG 镜像，请将应用拖入 Applications 完成覆盖安装": "Opened DMG image. Drag the app into Applications to update.",
  "Cue 会话有效": "Cue session active",
  "Cue 用户登录态无效": "Cue session invalid",
  "Cue 未找到可用 Agent 会话": "No available Cue agent session found",
  "Cue Agent 返回错误": "Cue Agent returned an error",
  "Cue 未返回有效回复": "Cue did not return a valid reply",
  "ChatGPT Dot 鉴权已过期，请重新登录": "ChatGPT Dot auth expired. Please sign in again.",
  "ChatGPT 当前未登录，请重新授权登录": "ChatGPT is not signed in. Please authorize again.",
  "ChatGPT 触发风控验证，请切回网页端窗口手动完成验证": "ChatGPT triggered verification. Switch to web view to complete it.",
  "Hark 会话无效": "Hark session invalid",
  "Hark 未登录": "Hark is not signed in",
  "Hark 登录已过期": "Hark sign-in expired",
  "Muse 会话未登录": "Muse is not signed in",
  "Muse 登录已过期": "Muse sign-in expired",
  "Muse CVM 机密实例需走网页端": "Muse CVM instance requires web view",
  "Muse VM 暂未分配，回退 WebView": "Muse VM not ready; fell back to WebView",
  "小豆登录态已失效，请重新登录或导入 Cookie": "Xiaodou session expired. Sign in again or import cookies.",
  "小豆未返回有效文本内容": "Xiaodou returned empty text",
  "小豆流式回复失败": "Xiaodou stream reply failed",
  "缺少 Hark 登录 Cookie": "Missing Hark sign-in cookie",
  "缺少小豆（豆包）登录 Cookie": "Missing Xiaodou (Doubao) sign-in cookie",
  "所选代理池内没有可用节点（如已勾选订阅节点请先保存代理池）": "No available nodes in the selected proxy pool (save pool first if using subscription nodes)",
  "当前平台不支持内置 sing-box 二级链式代理测试": "Chained sing-box proxy testing is not supported on this platform",
  "仅账号管理页可以拉取云端同步": "Only Account Manager can pull cloud sync",
  "仅账号管理页可以生成云同步配置二维码": "Only Account Manager can generate cloud sync config QR",
  "仅账号管理页可以导入云同步配置": "Only Account Manager can import cloud sync config",
  "仅账号管理页可以保存云端同步配置": "Only Account Manager can save cloud sync config",
  "仅账号管理页可以测试云端连接": "Only Account Manager can test cloud connection",
  "仅账号管理页可以推送云端同步": "Only Account Manager can push cloud sync",
  "仅账号管理页可以配置浏览器伴侣": "Only Account Manager can configure browser companion",
  "仅账号管理页可以打开浏览器扩展目录": "Only Account Manager can open browser extension folder",
  "仅账号管理页可以预热账号": "Only Account Manager can prewarm accounts",
  "仅账号管理页可以批量切换轻量模式": "Only Account Manager can batch switch lightweight mode",
  "当前没有需要切换的账号": "No accounts need switching",
  "仅账号管理页可以读取媒体缓存": "Only Account Manager can read cached media",
  "仅账号管理页可以保存附件": "Only Account Manager can save attachments",
  "仅账号管理页可以保存消息通道配置": "Only Account Manager can save messaging channel settings",
  "仅账号管理页可以删除消息通道": "Only Account Manager can delete messaging channels",
  "仅账号管理页可以查看消息通道状态": "Only Account Manager can view messaging channel status",
  "仅账号管理页可以发起微信扫码绑定": "Only Account Manager can start WeChat QR sign-in",
  "仅账号管理页可以轮询微信扫码状态": "Only Account Manager can poll WeChat QR sign-in",
  "仅账号管理页可以保存笔记": "Only Account Manager can save notes",
  "仅账号管理页可以删除笔记": "Only Account Manager can delete notes",
  "仅账号管理页可以导出笔记": "Only Account Manager can export notes",
  "仅账号管理页可以切换 AI 笔记本权限": "Only Account Manager can change AI notebook permissions",
  "仅账号管理页可以处理 AI 笔记请求": "Only Account Manager can resolve AI note actions",
  "仅账号管理页可以撤销 AI 笔记操作": "Only Account Manager can undo AI note actions",
  "仅账号管理页可以处理群聊授权": "Only Account Manager can resolve group approvals",
  "仅账号管理页可以查看浏览器伴侣状态": "Only Account Manager can view browser companion status",
  "外部消息通道仅支持桌面端": "External messaging channels are desktop-only",
  "微信 iLink 通道仅支持桌面端": "WeChat iLink channel is desktop-only",
  "浏览器伴侣仅支持桌面端": "Browser companion is desktop-only",
  "无效的缓存文件名": "Invalid cache filename",
  "缓存媒体文件不存在": "Cached media file not found",
  "缓存文件体积过大，请使用保存功能到本地查看": "Cached file is too large for inline preview; use Save to open locally",
  "当前平台暂不支持保存到下载目录": "Saving to Downloads is not supported on this platform",
  "缓存文件已被清理或不存在": "Cached file was cleared or does not exist",
  "仅账号管理页可以刷新代理会话": "Only Account Manager can rotate proxy sessions",
  "仅账号管理页可以登录自建同步服务": "Only Account Manager can sign in to self-hosted sync",
  "仅账号管理页可以查看已登录设备": "Only Account Manager can list signed-in devices",
  "仅账号管理页可以踢出同步设备": "Only Account Manager can revoke sync devices",
  "仅账号管理页可以退出自建同步登录": "Only Account Manager can sign out of self-hosted sync",
  "仅账号管理页可以拉取实时消息": "Only Account Manager can pull realtime messages",
  "请先登录或注册自建同步账号": "Please sign in or register a self-hosted sync account first",
  "请先登录自建同步账号": "Please sign in to self-hosted sync first",
  "自建同步地址格式无效": "Invalid self-hosted sync server URL",
  "自建同步协议无效": "Invalid self-hosted sync protocol",
  "自建同步连接成功，已检测到远端加密快照": "Self-hosted sync connected; remote encrypted snapshot found",
  "自建同步连通（远端尚无快照，可点击上传或发送消息创建）": "Self-hosted sync reachable (no remote snapshot yet)",
  "自建同步服务账号连接成功": "Self-hosted sync account connected",
  "自建同步登录已失效，请重新登录": "Self-hosted sync session expired. Please sign in again",
  "自建同步服务未保存云端快照（404）": "No snapshot saved on self-hosted sync server (404)",
  "自建同步快照内容为空": "Self-hosted sync snapshot is empty",
  "自建同步快照体积超出限制": "Self-hosted sync snapshot exceeds size limit",
  "实时消息已是最新": "Realtime messages are up to date",
  "已退出自建同步账号": "Signed out of self-hosted sync",
  "尚未配置自建同步加密口令": "Self-hosted sync passphrase is not configured",
  "自建同步服务地址格式无效": "Invalid self-hosted sync server URL",
  "自建同步服务协议无效": "Invalid self-hosted sync server protocol",
  "访问令牌包含非法换行符": "Access token contains illegal line breaks",
  "用户名需为 3~64 个字符": "Username must be 3–64 characters",
  "用户名仅支持字母、数字及 . _ - @": "Username supports letters, digits, and . _ - @ only",
  "登录密码长度需为 6~256 个字符": "Password must be 6–256 characters",
  "密码长度需在 6~256 个字符之间": "Password must be between 6 and 256 characters",
  "注册失败": "Registration failed",
  "登录失败": "Sign-in failed",
  "解析自建同步登录响应失败": "Failed to parse self-hosted sync login response",
  "自建同步登录状态已失效，请重新登录": "Self-hosted sync session expired. Please sign in again",
  "自建同步登录已失效或被下线，请重新登录": "Self-hosted sync session expired or revoked. Please sign in again",
  "获取设备列表失败": "Failed to fetch device list",
  "解析设备列表响应失败": "Failed to parse device list response",
  "目标设备 ID 无效": "Invalid target device ID",
  "未找到目标设备": "Target device not found",
  "下线设备失败": "Failed to revoke device",
  "自建同步服务不可达": "Self-hosted sync server unreachable",
  "自建同步服务连通，尚未登录（当前开放注册，请先注册或登录账号）": "Self-hosted sync reachable, not signed in (registration is open; register or sign in first)",
  "自建同步服务连通，尚未登录（请用已有账号密码登录）": "Self-hosted sync reachable, not signed in (sign in with an existing account)",
  "测试自建同步失败": "Failed to test self-hosted sync",
  "自建同步账号已就绪（尚无快照，上传后将自动同步）": "Self-hosted sync ready (no snapshot yet; uploads automatically after changes)",
  "云端快照已被其他设备更新，请先拉取一次再上传": "Cloud snapshot was updated by another device. Pull first before uploading",
  "云端快照已被其他设备更新，请先拉取合并后重试": "Cloud snapshot was updated by another device. Pull and merge before retrying",
  "上传快照到自建服务失败": "Failed to upload snapshot to self-hosted server",
  "从自建服务拉取快照失败": "Failed to pull snapshot from self-hosted server",
  "解析自建服务快照失败": "Failed to parse self-hosted snapshot",
  "自建同步服务尚无云端快照": "No cloud snapshot on self-hosted sync server yet",
  "推送增量事件失败": "Failed to push incremental events",
  "拉取增量事件失败": "Failed to pull incremental events",
  "解析自建服务增量事件失败": "Failed to parse self-hosted incremental events",
  "同步附件 SHA-256 标识无效": "Invalid sync attachment SHA-256",
  "上传加密附件失败": "Failed to upload encrypted attachment",
  "云端暂未同步该附件（请先在原设备上传同步）": "Attachment not synced to cloud yet (sync from the original device first)",
  "下载加密附件失败": "Failed to download encrypted attachment",
  "同步附件哈希校验失败": "Synced attachment hash verification failed",
  "注册邀请码无效": "Invalid registration invite code",
  "服务端已关闭注册": "Registration is closed on the server",
  "已存在管理员账号，服务端已自动关闭公开注册": "Admin account exists; public registration is automatically closed",
  "用户名已存在": "Username already exists",
  "用户名或密码错误": "Invalid username or password",
  "缺少访问令牌": "Missing access token",
  "登录令牌已失效或设备已被下线": "Access token expired or device revoked",
  "快照密文不能为空": "Snapshot ciphertext cannot be empty",
  "快照体积超出服务端限制": "Snapshot exceeds server size limit",
  "事件列表不能为空": "Event list cannot be empty",
  "事件字段无效或超出大小限制": "Invalid event payload or size limit exceeded",
  "单次最多提交 200 条增量事件": "Maximum 200 incremental events per batch",
  "Blob 内容不能为空": "Blob content cannot be empty",
  "Blob 标识必须为 64 位小写十六进制 SHA-256": "Blob ID must be 64 lowercase hex SHA-256 chars",
  "Blob 超出体积限制": "Blob exceeds size limit",
  "内容 SHA-256 与路径不一致": "Content SHA-256 does not match path",
  "未找到目标 Blob": "Target blob not found",
  "保存 Blob 失败": "Failed to save blob",
  "写入 Blob 失败": "Failed to write blob",
  "创建 Blob 目录失败": "Failed to create blob directory",
  "写入快照失败": "Failed to write snapshot",
  "提交事件失败": "Failed to commit events",
  "提交失败": "Commit failed",
  "读取事件失败": "Failed to read events",
  "读取请求体失败": "Failed to read request body",
  "请求体积超出服务端限制": "Request body exceeds server size limit",
  "JSON 格式无效": "Invalid JSON format",
  "JSON 解析失败": "Failed to parse JSON",
  "未知接口路径": "Unknown endpoint path",
  "服务内部繁忙": "Server busy internally",
  "服务繁忙": "Server busy",
  "数据库读取失败": "Failed to read database",
  "事务开启失败": "Failed to begin database transaction",
  "创建用户失败": "Failed to create user",
  "签发设备令牌失败": "Failed to issue device token",
  "查询失败": "Query failed",
  "查询设备失败": "Failed to query devices",
  "Muse 审批 ID 格式无效": "Invalid Muse approval ID format",
  "网页会话收到新回复": "New reply received in web session",
  "同步时上轮回复未完成": "Previous reply incomplete during sync",
  "初始化事件密钥派生失败": "Failed to initialize event key derivation",
  "初始化事件加密器失败": "Failed to initialize event cipher",
  "加密增量事件失败": "Failed to encrypt incremental event",
  "增量事件密文格式无效": "Invalid incremental event ciphertext format",
  "不支持的增量事件加密版本": "Unsupported incremental event encryption version",
  "增量事件 salt 损坏": "Corrupted incremental event salt",
  "增量事件 nonce 损坏": "Corrupted incremental event nonce",
  "增量事件密文损坏": "Corrupted incremental event ciphertext",
  "增量事件加密参数长度无效": "Invalid incremental event cipher parameter length",
  "初始化事件解密器失败": "Failed to initialize event decryptor",
  "同步口令不匹配或增量事件已损坏": "Passphrase mismatch or corrupted incremental event",
  "解析增量事件内容失败": "Failed to parse incremental event payload",
  "附件内容为空": "Attachment content is empty",
  "附件体积超出 14MB 同步上限": "Attachment size exceeds 14MB sync limit",
  "初始化附件加密器失败": "Failed to initialize attachment cipher",
  "加密附件失败": "Failed to encrypt attachment",
  "同步附件密文格式无效": "Invalid sync attachment ciphertext format",
  "不支持的同步附件加密版本": "Unsupported sync attachment encryption version",
  "同步附件 salt 损坏": "Corrupted sync attachment salt",
  "同步附件 nonce 损坏": "Corrupted sync attachment nonce",
  "同步附件密文损坏": "Corrupted sync attachment ciphertext",
  "同步附件加密参数长度无效": "Invalid sync attachment cipher parameter length",
  "初始化附件解密器失败": "Failed to initialize attachment decryptor",
  "同步口令不匹配或附件密文已损坏": "Passphrase mismatch or corrupted attachment ciphertext",
  "绑定的代理池或指定节点不可用": "Bound proxy pool or selected node is unavailable",
  "无法打开目录选择器": "Unable to open folder picker",
  "下载目录路径包含不支持的字符": "Download folder path contains unsupported characters",
  "仅账号管理页可以选择下载目录": "Only Account Manager can pick a download folder",
  "当前平台不支持选择下载目录": "Selecting a download folder is not supported on this platform",
  "订阅节点缺少本地端口": "Subscription node is missing a local port",
  "无法获取下载目录": "Unable to resolve downloads directory",
  "等待页面预热连接后自动发送…": "Waiting for page warm-up before sending…",
  "等待页面就绪，正在重试发送…": "Waiting for page to become ready, retrying send…",
  "Dot 网页模式仅支持桌面端": "Dot web mode is only supported on desktop",
  "已在等待当前 Cue 账号的浏览器授权": "Already waiting for browser authorization for this Cue account",
  "等待浏览器授权超过 10 分钟，请重新登录": "Browser authorization timed out after 10 minutes, please sign in again",
  "Hark 授权已失效，请返回登录页重试": "Hark authorization expired, please return to the sign-in page and retry",
  "Hark 授权回调缺少有效凭据": "Hark authorization callback is missing valid credentials",
  "Hark 登录回调校验失败，请重新登录": "Hark sign-in callback verification failed, please sign in again",
  "写入账号 Cookie 中断": "Interrupted while writing account cookies",
  "写入账号 Cookie 超时": "Timed out while writing account cookies",
  "读取账号 Cookie 失败": "Failed to read account cookies",
  "读取账号 Cookie 中断": "Interrupted while reading account cookies",
  "读取账号 Cookie 超时": "Timed out while reading account cookies",
  "请至少开启「系统弹窗通知」或「提示音」中的一项": "Enable at least one of Desktop Popup Notification or Sound Alert",
  "拉取订阅超时，请检查网络连接或代理设置": "Subscription fetch timed out. Check your network connection or proxy settings.",
};

const BACKEND_EXACT_ID: Readonly<Record<string, string>> = {
  "每日上限": "Batas harian",
  "每月上限": "Batas bulanan",
  "周限额": "Batas mingguan",
  "5小时限额": "Batas 5 jam",
  "5小时": "5 jam",
  "每日": "Harian",
  "月上限": "Bulanan",
  "额外": "Ekstra",
  "额外的使用额度": "Kuota pemakaian ekstra",
  "额外额度": "Kuota ekstra",
  "基础额度": "Kuota dasar",
  "免费额度": "Kuota gratis",
  "订阅版": "Berlangganan",
  "赠送版": "Gratisan bonus",
  "免费版": "Gratis",
  "无限额度": "Tanpa batas",
  "额度充足": "Kuota cukup",
  "额度偏低": "Kuota rendah",
  "额度已用尽": "Kuota habis",
  "已用尽": "Habis",
  "已满": "Penuh",
  "用尽": "Habis",
  "已限额": "Kena batas",
  "从不过期": "Tidak pernah kedaluwarsa",
  "正在同步额度…": "Menyinkronkan kuota…",
  "协议已连接": "Tersambung",
  "Dot 已连接": "Dot tersambung",
  "ChatGPT Dot 原生通道": "Protokol ChatGPT Dot",
  "ChatGPT 订阅": "Paket ChatGPT",
  "Hark 额度": "Kuota Hark",
  "Hark 用量": "Pemakaian Hark",
  "小豆额度": "Kuota Xiaodou",
  "即将重置": "Segera reset",
  "Credits 可用": "Kredit tersedia",
  "Credits 无限": "Kredit tanpa batas",
  "正常": "Normal",
  "可用": "Tersedia",
  "套餐": "Paket",
  "今日": "Hari ini",
  "周": "Mingguan",
  "云端连接测试通过": "Koneksi cloud terverifikasi",
  "WebDAV 连接测试通过": "Koneksi WebDAV terverifikasi",
  "已手动加密上传至云端": "Dienkripsi & diunggah ke cloud",
  "已从云端拉取并合并": "Ditarik dan digabung dari cloud",
  "自动静默同步完成": "Sinkron otomatis selesai",
  "登录态变更已自动同步至云端": "Pembaruan sesi tersinkron ke cloud",
  "自动同步已关闭": "Sinkron otomatis mati",
  "云端尚无备份，变更后将自动创建": "Belum ada cadangan cloud; dibuat setelah ada perubahan",
  "Cue 登录成功，已接入原生协议通道": "Cue masuk lewat protokol langsung",
  "Hark Google 登录成功，正在打开账号…": "Login Google Hark berhasil. Membuka akun…",
  "已同步 ChatGPT Dot 协议状态与额度信息": "Status dan kuota ChatGPT Dot tersinkron",
  "已同步 Hark 轻量协议状态与额度": "Status dan kuota Hark tersinkron",
  "已同步 Muse 轻量协议状态与额度": "Status dan kuota Muse tersinkron",
  "已同步小豆协议状态与额度": "Status dan kuota Xiaodou tersinkron",
  "已通过 Cookie 更新账号登录态并刷新页面": "Sesi diperbarui lewat cookie dan halaman dimuat ulang",
  "已通过 Cookie 更新账号登录态，点击账号即可加载": "Sesi diperbarui lewat cookie. Klik akun untuk memuat",
  "已通过 Cookie 更新账号登录态，点击账号即可进入": "Sesi diperbarui lewat cookie. Klik akun untuk membuka",
  "已通过 Cookie 添加一个账号": "Akun ditambahkan lewat cookie",
  "已保存并启用全局前置线路中转代理": "Proxy relay global tersimpan dan aktif",
  "已关闭全局前置线路中转代理": "Proxy relay global dimatikan",
  "已开启协议抓包诊断：请在账号页面触发一次授权点击或文件上传，再到设置中导出抓包": "Diagnostik paket aktif. Picu klik izin atau unggahan, lalu ekspor dari Setelan.",
  "已关闭协议抓包诊断": "Diagnostik paket dimatikan",
  "已在应用内打开 Google 授权弹窗，完成授权后将自动返回…": "Popup login Google dibuka. Otomatis kembali setelah selesai…",
  "已在系统浏览器打开 Google 授权页；完成授权后本页连接器状态会自动同步（如回调页提示登录，请在系统浏览器登录同一 Muse 账号）": "Login Google dibuka di browser sistem. Masuk ke akun Muse yang sama agar tersinkron otomatis.",
  "Google OAuth 按政策禁止内嵌 WebView，请使用邮箱、手机号登录，或点击账号设置使用「导入 Cookie」载入系统浏览器登录态": "Google OAuth memblokir WebView bawaan. Masuk pakai email/nomor HP atau impor cookie di Setelan Akun.",
  "已在系统浏览器打开站点，登录后可在账号设置导入 Cookie": "Situs dibuka di browser. Masuk di sana, lalu impor cookie di Setelan Akun.",
  "Google OAuth 按政策需使用系统浏览器，请使用邮箱/手机号登录，或在账号设置中通过「导入 Cookie」载入登录态": "Google OAuth wajib lewat browser sistem. Masuk pakai email/nomor HP atau impor cookie di Setelan Akun.",
  "OpenAI 浏览器授权等待超时（10 分钟），可重新点击登录": "Login OpenAI lewat browser kelamaan (10 mnt). Coba masuk lagi.",
  "该账号正在清理本地资料，请稍后重试或重新创建": "Data lokal akun masih dibersihkan. Coba lagi sebentar atau buat ulang.",
  "账号归属核对失败，已回到管理页": "Cek kepemilikan akun gagal; kembali ke pengelola.",
  "上次已提交账号的系统 Profile 已丢失，已停留在管理页": "Profil sistem akun yang tersimpan hilang; tetap di pengelola.",
  "上次已提交账号的 Windows WebView2 资料目录缺失，已停留在管理页": "Folder profil Windows WebView2 yang tersimpan hilang; tetap di pengelola.",
  "上次记录的账号键不存在或已清理，已回到管理页": "Akun aktif terakhir sudah tidak ada; kembali ke pengelola.",
  "HTTP 端点认证失败（401/403），请检查认证头与令牌": "Autentikasi endpoint HTTP gagal (401/403). Cek header autentikasi dan token.",
  "HTTP 端点认证失败（401/403）": "Autentikasi endpoint HTTP gagal (401/403)",
  "远端尚无备份文件（404）": "File cadangan di server tidak ditemukan (404)",
  "远端 HTTP 备份内容为空": "Cadangan HTTP di server kosong",
  "远端 HTTP 备份体积超出限制": "Cadangan HTTP di server melebihi batas ukuran",
  "HTTP 同步端点连接成功，已检测到远端加密备份": "Endpoint sinkron HTTP tersambung; cadangan terenkripsi ditemukan",
  "HTTP 同步端点连通（远端尚无备份，可点击上传创建）": "Endpoint sinkron HTTP bisa dijangkau (belum ada cadangan; klik unggah untuk membuat)",
  "Cloudflare 槽位访问口令不匹配（401/403）": "Token akses slot Cloudflare tidak cocok (401/403)",
  "Cloudflare 槽位尚无备份文件（404）": "Belum ada cadangan di slot Cloudflare (404)",
  "Cloudflare 槽位内容为空": "Isi slot Cloudflare kosong",
  "Cloudflare 槽位体积超出限制": "Data slot Cloudflare melebihi batas ukuran",
  "同步包超过 Cloudflare Worker 大小上限": "Paket sinkron melebihi batas ukuran Cloudflare Worker",
  "GitHub Token 无效或缺少 gist 权限": "GitHub Token tidak valid atau tidak punya scope gist",
  "GitHub Token 无效或已过期": "GitHub Token tidak valid atau kedaluwarsa",
  "GitHub 认证失败或缺少 gist 权限（401/403）": "Autentikasi GitHub gagal atau tidak punya scope gist (401/403)",
  "GitHub Token 无效或无权读取该 Gist（401/403）": "GitHub Token tidak valid atau tidak bisa membaca Gist (401/403)",
  "找不到指定的 GitHub Gist（404）": "GitHub Gist tidak ditemukan (404)",
  "找不到指定的 Gist ID（404），可留空以便上传时自动创建私有 Gist": "Gist ID tidak ditemukan (404). Kosongkan agar Gist privat dibuat otomatis saat unggah.",
  "找不到指定的 Gist ID（404），请清空 Gist ID 以重新自动创建私有 Gist": "Gist ID tidak ditemukan (404). Hapus Gist ID agar Gist privat dibuat otomatis.",
  "尚未绑定 GitHub Gist ID，请先从源设备上传或填写已有 Gist ID": "GitHub Gist ID belum terhubung. Unggah dari perangkat sumber dulu atau masukkan Gist ID yang sudah ada.",
  "尚未绑定 GitHub Gist ID，请先在源设备上传或填写 Gist ID": "GitHub Gist ID belum terhubung. Unggah dari perangkat sumber dulu atau masukkan Gist ID yang sudah ada.",
  "请填写有效的 GitHub Token（需包含 gist 权限）": "Masukkan GitHub Token yang valid (dengan scope gist)",
  "请填写 GitHub Token（需具备 gist 权限）": "Masukkan GitHub Token (dengan scope gist)",
  "请填写 GitHub Token": "Masukkan GitHub Token",
  "Cloudflare 槽位访问口令至少需要 8 个字符": "Token akses Cloudflare minimal 8 karakter",
  "Cloudflare 槽位名仅支持 1~64 位字母、数字、下划线或连字符": "ID slot Cloudflare hanya boleh 1–64 karakter huruf/angka, _ atau -",
  "正在连接下载服务器...": "Menyambung ke server unduhan…",
  "正在下载安装包...": "Mengunduh installer…",
  "正在校验安装包完整性...": "Memeriksa keutuhan installer…",
  "安装包 SHA-256 校验失败，请重试": "Verifikasi SHA-256 installer gagal. Coba lagi.",
  "更新包 SHA-256 校验失败，请重试": "Verifikasi SHA-256 paket pembaruan gagal. Coba lagi.",
  "请先开启“允许安装未知来源应用”，开启后返回再次点击安装": "Aktifkan \"Instal aplikasi tidak dikenal\" di setelan, lalu kembali dan ketuk Instal lagi.",
  "已调起系统安装器，请按提示完成覆盖更新": "Installer sistem dibuka. Ikuti petunjuk untuk memperbarui.",
  "已有更新任务正在进行中": "Pembaruan sedang berjalan",
  "当前仓库尚未发布任何 GitHub Release 版本。": "Belum ada GitHub Release yang diterbitkan.",
  "已下载更新包并打开文件": "Pembaruan diunduh dan dibuka",
  "已启动安装程序，正在退出并完成替换...": "Installer dijalankan, keluar untuk memperbarui…",
  "已在 Safari 打开新版 IPA 下载地址，下载后请通过自签工具覆盖安装": "URL IPA baru dibuka di Safari. Pasang lewat alat sideload-mu.",
  "已打开 DMG 镜像，请将应用拖入 Applications 完成覆盖安装": "Image DMG dibuka. Seret app ke Applications untuk memperbarui.",
  "Cue 会话有效": "Sesi Cue aktif",
  "Cue 用户登录态无效": "Sesi Cue tidak valid",
  "Cue 未找到可用 Agent 会话": "Tidak ada sesi agen Cue yang tersedia",
  "Cue Agent 返回错误": "Agen Cue mengembalikan error",
  "Cue 未返回有效回复": "Cue tidak memberi balasan yang valid",
  "ChatGPT Dot 鉴权已过期，请重新登录": "Autentikasi ChatGPT Dot kedaluwarsa. Silakan masuk lagi.",
  "ChatGPT 当前未登录，请重新授权登录": "ChatGPT belum masuk. Silakan izinkan lagi.",
  "ChatGPT 触发风控验证，请切回网页端窗口手动完成验证": "ChatGPT memicu verifikasi. Pindah ke tampilan web untuk menyelesaikannya.",
  "Hark 会话无效": "Sesi Hark tidak valid",
  "Hark 未登录": "Hark belum masuk",
  "Hark 登录已过期": "Login Hark kedaluwarsa",
  "Muse 会话未登录": "Muse belum masuk",
  "Muse 登录已过期": "Login Muse kedaluwarsa",
  "Muse CVM 机密实例需走网页端": "Instans CVM Muse butuh tampilan web",
  "Muse VM 暂未分配，回退 WebView": "VM Muse belum siap; pindah ke WebView",
  "小豆登录态已失效，请重新登录或导入 Cookie": "Sesi Xiaodou habis. Masuk lagi atau impor cookie.",
  "小豆未返回有效文本内容": "Xiaodou mengembalikan teks kosong",
  "小豆流式回复失败": "Balasan stream Xiaodou gagal",
  "缺少 Hark 登录 Cookie": "Cookie login Hark tidak ada",
  "缺少小豆（豆包）登录 Cookie": "Cookie login Xiaodou (Doubao) tidak ada",
  "所选代理池内没有可用节点（如已勾选订阅节点请先保存代理池）": "Tidak ada node yang tersedia di pool proxy terpilih (simpan pool dulu kalau pakai node langganan)",
  "当前平台不支持内置 sing-box 二级链式代理测试": "Tes proxy berantai sing-box belum didukung di platform ini",
  "仅账号管理页可以拉取云端同步": "Hanya Pengelola Akun yang bisa menarik sinkron cloud",
  "仅账号管理页可以生成云同步配置二维码": "Hanya Pengelola Akun yang bisa membuat QR konfigurasi sinkron cloud",
  "仅账号管理页可以导入云同步配置": "Hanya Pengelola Akun yang bisa mengimpor konfigurasi sinkron cloud",
  "仅账号管理页可以保存云端同步配置": "Hanya Pengelola Akun yang bisa menyimpan konfigurasi sinkron cloud",
  "仅账号管理页可以测试云端连接": "Hanya Pengelola Akun yang bisa mengetes koneksi cloud",
  "仅账号管理页可以推送云端同步": "Hanya Pengelola Akun yang bisa mengirim sinkron cloud",
  "仅账号管理页可以配置浏览器伴侣": "Hanya Pengelola Akun yang bisa mengatur browser companion",
  "仅账号管理页可以打开浏览器扩展目录": "Hanya Pengelola Akun yang bisa membuka folder ekstensi browser",
  "仅账号管理页可以预热账号": "Hanya Pengelola Akun yang bisa memanaskan akun",
  "仅账号管理页可以批量切换轻量模式": "Hanya Pengelola Akun yang bisa mengganti mode ringan sekaligus",
  "当前没有需要切换的账号": "Tidak ada akun yang perlu diganti",
  "仅账号管理页可以读取媒体缓存": "Hanya Pengelola Akun yang bisa membaca media cache",
  "仅账号管理页可以保存附件": "Hanya Pengelola Akun yang bisa menyimpan lampiran",
  "仅账号管理页可以保存消息通道配置": "Hanya Pengelola Akun yang bisa menyimpan setelan kanal pesan",
  "仅账号管理页可以删除消息通道": "Hanya Pengelola Akun yang bisa menghapus kanal pesan",
  "仅账号管理页可以查看消息通道状态": "Hanya Pengelola Akun yang bisa melihat status kanal pesan",
  "仅账号管理页可以发起微信扫码绑定": "Hanya Pengelola Akun yang bisa memulai login QR WeChat",
  "仅账号管理页可以轮询微信扫码状态": "Hanya Pengelola Akun yang bisa mengecek login QR WeChat",
  "仅账号管理页可以保存笔记": "Hanya Pengelola Akun yang bisa menyimpan catatan",
  "仅账号管理页可以删除笔记": "Hanya Pengelola Akun yang bisa menghapus catatan",
  "仅账号管理页可以导出笔记": "Hanya Pengelola Akun yang bisa mengekspor catatan",
  "仅账号管理页可以切换 AI 笔记本权限": "Hanya Pengelola Akun yang bisa mengubah izin buku catatan AI",
  "仅账号管理页可以处理 AI 笔记请求": "Hanya Pengelola Akun yang bisa memutuskan aksi catatan AI",
  "仅账号管理页可以撤销 AI 笔记操作": "Hanya Pengelola Akun yang bisa membatalkan aksi catatan AI",
  "仅账号管理页可以处理群聊授权": "Hanya Pengelola Akun yang bisa memutuskan persetujuan grup",
  "仅账号管理页可以查看浏览器伴侣状态": "Hanya Pengelola Akun yang bisa melihat status browser companion",
  "外部消息通道仅支持桌面端": "Kanal pesan luar hanya tersedia di desktop",
  "微信 iLink 通道仅支持桌面端": "Kanal WeChat iLink hanya tersedia di desktop",
  "浏览器伴侣仅支持桌面端": "Browser companion hanya tersedia di desktop",
  "无效的缓存文件名": "Nama file cache tidak valid",
  "缓存媒体文件不存在": "File media cache tidak ditemukan",
  "缓存文件体积过大，请使用保存功能到本地查看": "File cache terlalu besar untuk pratinjau langsung; pakai Simpan untuk membukanya di perangkat",
  "当前平台暂不支持保存到下载目录": "Simpan ke Unduhan belum didukung di platform ini",
  "缓存文件已被清理或不存在": "File cache sudah dibersihkan atau tidak ada",
  "仅账号管理页可以刷新代理会话": "Hanya Pengelola Akun yang bisa memutar sesi proxy",
  "仅账号管理页可以登录自建同步服务": "Hanya Pengelola Akun yang bisa masuk ke sinkron mandiri",
  "仅账号管理页可以查看已登录设备": "Hanya Pengelola Akun yang bisa melihat perangkat yang masuk",
  "仅账号管理页可以踢出同步设备": "Hanya Pengelola Akun yang bisa mencabut perangkat sinkron",
  "仅账号管理页可以退出自建同步登录": "Hanya Pengelola Akun yang bisa keluar dari sinkron mandiri",
  "仅账号管理页可以拉取实时消息": "Hanya Pengelola Akun yang bisa menarik pesan realtime",
  "请先登录或注册自建同步账号": "Masuk atau daftar akun sinkron mandiri dulu",
  "请先登录自建同步账号": "Masuk ke sinkron mandiri dulu",
  "自建同步地址格式无效": "URL server sinkron mandiri tidak valid",
  "自建同步协议无效": "Protokol sinkron mandiri tidak valid",
  "自建同步连接成功，已检测到远端加密快照": "Sinkron mandiri tersambung; snapshot terenkripsi ditemukan",
  "自建同步连通（远端尚无快照，可点击上传或发送消息创建）": "Sinkron mandiri bisa dijangkau (belum ada snapshot)",
  "自建同步服务账号连接成功": "Akun sinkron mandiri tersambung",
  "自建同步登录已失效，请重新登录": "Sesi sinkron mandiri habis. Silakan masuk lagi",
  "自建同步服务未保存云端快照（404）": "Belum ada snapshot di server sinkron mandiri (404)",
  "自建同步快照内容为空": "Snapshot sinkron mandiri kosong",
  "自建同步快照体积超出限制": "Snapshot sinkron mandiri melebihi batas ukuran",
  "实时消息已是最新": "Pesan realtime sudah terbaru",
  "已退出自建同步账号": "Keluar dari sinkron mandiri",
  "尚未配置自建同步加密口令": "Frasa sandi sinkron mandiri belum diatur",
  "自建同步服务地址格式无效": "URL server sinkron mandiri tidak valid",
  "自建同步服务协议无效": "Protokol server sinkron mandiri tidak valid",
  "访问令牌包含非法换行符": "Token akses berisi baris baru yang tidak diizinkan",
  "用户名需为 3~64 个字符": "Nama pengguna harus 3–64 karakter",
  "用户名仅支持字母、数字及 . _ - @": "Nama pengguna hanya boleh huruf, angka, dan . _ - @",
  "登录密码长度需为 6~256 个字符": "Password harus 6–256 karakter",
  "密码长度需在 6~256 个字符之间": "Password harus antara 6 dan 256 karakter",
  "注册失败": "Pendaftaran gagal",
  "登录失败": "Login gagal",
  "解析自建同步登录响应失败": "Gagal membaca respons login sinkron mandiri",
  "自建同步登录状态已失效，请重新登录": "Sesi sinkron mandiri habis. Silakan masuk lagi",
  "自建同步登录已失效或被下线，请重新登录": "Sesi sinkron mandiri habis atau dicabut. Silakan masuk lagi",
  "获取设备列表失败": "Gagal mengambil daftar perangkat",
  "解析设备列表响应失败": "Gagal membaca respons daftar perangkat",
  "目标设备 ID 无效": "ID perangkat tujuan tidak valid",
  "未找到目标设备": "Perangkat tujuan tidak ditemukan",
  "下线设备失败": "Gagal mencabut perangkat",
  "自建同步服务不可达": "Server sinkron mandiri tidak bisa dijangkau",
  "自建同步服务连通，尚未登录（当前开放注册，请先注册或登录账号）": "Sinkron mandiri bisa dijangkau, belum masuk (pendaftaran dibuka; daftar atau masuk dulu)",
  "自建同步服务连通，尚未登录（请用已有账号密码登录）": "Sinkron mandiri bisa dijangkau, belum masuk (masuk dengan akun yang sudah ada)",
  "测试自建同步失败": "Gagal mengetes sinkron mandiri",
  "自建同步账号已就绪（尚无快照，上传后将自动同步）": "Sinkron mandiri siap (belum ada snapshot; otomatis diunggah setelah ada perubahan)",
  "云端快照已被其他设备更新，请先拉取一次再上传": "Snapshot cloud diperbarui perangkat lain. Tarik dulu sebelum mengunggah",
  "云端快照已被其他设备更新，请先拉取合并后重试": "Snapshot cloud diperbarui perangkat lain. Tarik dan gabungkan dulu sebelum mencoba lagi",
  "上传快照到自建服务失败": "Gagal mengunggah snapshot ke server mandiri",
  "从自建服务拉取快照失败": "Gagal menarik snapshot dari server mandiri",
  "解析自建服务快照失败": "Gagal membaca snapshot mandiri",
  "自建同步服务尚无云端快照": "Belum ada snapshot cloud di server sinkron mandiri",
  "推送增量事件失败": "Gagal mengirim event bertahap",
  "拉取增量事件失败": "Gagal menarik event bertahap",
  "解析自建服务增量事件失败": "Gagal membaca event bertahap mandiri",
  "同步附件 SHA-256 标识无效": "SHA-256 lampiran sinkron tidak valid",
  "上传加密附件失败": "Gagal mengunggah lampiran terenkripsi",
  "云端暂未同步该附件（请先在原设备上传同步）": "Lampiran belum tersinkron ke cloud (sinkronkan dari perangkat asal dulu)",
  "下载加密附件失败": "Gagal mengunduh lampiran terenkripsi",
  "同步附件哈希校验失败": "Verifikasi hash lampiran sinkron gagal",
  "注册邀请码无效": "Kode undangan pendaftaran tidak valid",
  "服务端已关闭注册": "Pendaftaran di server ditutup",
  "已存在管理员账号，服务端已自动关闭公开注册": "Akun admin sudah ada; pendaftaran publik otomatis ditutup",
  "用户名已存在": "Nama pengguna sudah dipakai",
  "用户名或密码错误": "Nama pengguna atau password salah",
  "缺少访问令牌": "Token akses tidak ada",
  "登录令牌已失效或设备已被下线": "Token akses kedaluwarsa atau perangkat dicabut",
  "快照密文不能为空": "Data terenkripsi snapshot tidak boleh kosong",
  "快照体积超出服务端限制": "Snapshot melebihi batas ukuran server",
  "事件列表不能为空": "Daftar event tidak boleh kosong",
  "事件字段无效或超出大小限制": "Isi event tidak valid atau melebihi batas ukuran",
  "单次最多提交 200 条增量事件": "Maksimal 200 event bertahap per batch",
  "Blob 内容不能为空": "Isi blob tidak boleh kosong",
  "Blob 标识必须为 64 位小写十六进制 SHA-256": "ID blob harus 64 karakter hex huruf kecil SHA-256",
  "Blob 超出体积限制": "Blob melebihi batas ukuran",
  "内容 SHA-256 与路径不一致": "SHA-256 isi tidak cocok dengan path",
  "未找到目标 Blob": "Blob tujuan tidak ditemukan",
  "保存 Blob 失败": "Gagal menyimpan blob",
  "写入 Blob 失败": "Gagal menulis blob",
  "创建 Blob 目录失败": "Gagal membuat folder blob",
  "写入快照失败": "Gagal menulis snapshot",
  "提交事件失败": "Gagal menyimpan event",
  "提交失败": "Penyimpanan gagal",
  "读取事件失败": "Gagal membaca event",
  "读取请求体失败": "Gagal membaca isi permintaan",
  "请求体积超出服务端限制": "Isi permintaan melebihi batas ukuran server",
  "JSON 格式无效": "Format JSON tidak valid",
  "JSON 解析失败": "Gagal membaca JSON",
  "未知接口路径": "Path endpoint tidak dikenal",
  "服务内部繁忙": "Server sibuk di dalam",
  "服务繁忙": "Server sibuk",
  "数据库读取失败": "Gagal membaca database",
  "事务开启失败": "Gagal memulai transaksi database",
  "创建用户失败": "Gagal membuat pengguna",
  "签发设备令牌失败": "Gagal menerbitkan token perangkat",
  "查询失败": "Kueri gagal",
  "查询设备失败": "Gagal mengambil daftar perangkat",
  "Muse 审批 ID 格式无效": "Format ID persetujuan Muse tidak valid",
  "网页会话收到新回复": "Ada balasan baru di sesi web",
  "同步时上轮回复未完成": "Balasan sebelumnya belum lengkap saat sinkron",
  "初始化事件密钥派生失败": "Gagal menyiapkan penurunan kunci event",
  "初始化事件加密器失败": "Gagal menyiapkan enkripsi event",
  "加密增量事件失败": "Gagal mengenkripsi event bertahap",
  "增量事件密文格式无效": "Format data terenkripsi event bertahap tidak valid",
  "不支持的增量事件加密版本": "Versi enkripsi event bertahap tidak didukung",
  "增量事件 salt 损坏": "Salt event bertahap rusak",
  "增量事件 nonce 损坏": "Nonce event bertahap rusak",
  "增量事件密文损坏": "Data terenkripsi event bertahap rusak",
  "增量事件加密参数长度无效": "Panjang parameter enkripsi event bertahap tidak valid",
  "初始化事件解密器失败": "Gagal menyiapkan dekripsi event",
  "同步口令不匹配或增量事件已损坏": "Frasa sandi tidak cocok atau event bertahap rusak",
  "解析增量事件内容失败": "Gagal membaca isi event bertahap",
  "附件内容为空": "Isi lampiran kosong",
  "附件体积超出 14MB 同步上限": "Ukuran lampiran melebihi batas sinkron 14MB",
  "初始化附件加密器失败": "Gagal menyiapkan enkripsi lampiran",
  "加密附件失败": "Gagal mengenkripsi lampiran",
  "同步附件密文格式无效": "Format data terenkripsi lampiran sinkron tidak valid",
  "不支持的同步附件加密版本": "Versi enkripsi lampiran sinkron tidak didukung",
  "同步附件 salt 损坏": "Salt lampiran sinkron rusak",
  "同步附件 nonce 损坏": "Nonce lampiran sinkron rusak",
  "同步附件密文损坏": "Data terenkripsi lampiran sinkron rusak",
  "同步附件加密参数长度无效": "Panjang parameter enkripsi lampiran sinkron tidak valid",
  "初始化附件解密器失败": "Gagal menyiapkan dekripsi lampiran",
  "同步口令不匹配或附件密文已损坏": "Frasa sandi tidak cocok atau data terenkripsi lampiran rusak",
  "绑定的代理池或指定节点不可用": "Pool proxy yang ditautkan atau node yang dipilih tidak tersedia",
  "无法打开目录选择器": "Tidak bisa membuka pemilih folder",
  "下载目录路径包含不支持的字符": "Path folder unduhan berisi karakter yang tidak didukung",
  "仅账号管理页可以选择下载目录": "Hanya Pengelola Akun yang bisa memilih folder unduhan",
  "当前平台不支持选择下载目录": "Memilih folder unduhan belum didukung di platform ini",
  "订阅节点缺少本地端口": "Node langganan tidak punya port lokal",
  "无法获取下载目录": "Tidak bisa menemukan folder unduhan",
  "等待页面预热连接后自动发送…": "Menunggu halaman siap sebelum mengirim…",
  "等待页面就绪，正在重试发送…": "Menunggu halaman siap, mencoba kirim lagi…",
  "Dot 网页模式仅支持桌面端": "Mode web Dot hanya didukung di desktop",
  "已在等待当前 Cue 账号的浏览器授权": "Sudah menunggu izin browser untuk akun Cue ini",
  "等待浏览器授权超过 10 分钟，请重新登录": "Izin lewat browser habis waktu setelah 10 menit, silakan masuk lagi",
  "Hark 授权已失效，请返回登录页重试": "Izin Hark kedaluwarsa, kembali ke halaman login lalu coba lagi",
  "Hark 授权回调缺少有效凭据": "Callback izin Hark tidak berisi kredensial yang valid",
  "Hark 登录回调校验失败，请重新登录": "Verifikasi callback login Hark gagal, silakan masuk lagi",
  "写入账号 Cookie 中断": "Terputus saat menulis cookie akun",
  "写入账号 Cookie 超时": "Waktu habis saat menulis cookie akun",
  "读取账号 Cookie 失败": "Gagal membaca cookie akun",
  "读取账号 Cookie 中断": "Terputus saat membaca cookie akun",
  "读取账号 Cookie 超时": "Waktu habis saat membaca cookie akun",
  "请至少开启「系统弹窗通知」或「提示音」中的一项": "Aktifkan minimal salah satu: Notifikasi Popup Desktop atau Suara Peringatan",
  "拉取订阅超时，请检查网络连接或代理设置": "Ambil langganan kelamaan. Cek koneksi internet atau setelan proxy.",
};

// Pilih teks sesuai bahasa aktif (tBackend tidak dipanggil untuk zh-CN).
function L(en: string, id: string): string {
  return language === "id" ? id : en;
}

function phaseLabel(phase: string): string {
  if (phase === "启动") return L("Startup", "Saat mulai");
  return L("Resume", "Saat lanjut");
}

const BACKEND_PATTERN_RULES: ReadonlyArray<readonly [RegExp, (...args: string[]) => string]> = [
  [/^(.+?)\s*·\s*每日$/, (_, p) => L(`${tBackend(p)} · Daily`, `${tBackend(p)} · Harian`)],
  [/^(.+?)\s*·\s*每月$/, (_, p) => L(`${tBackend(p)} · Monthly`, `${tBackend(p)} · Bulanan`)],
  [/^(?:已使用|已用)\s*(\d+(?:\.\d+)?)%$/, (_, pct) => L(`Used ${pct}%`, `Terpakai ${pct}%`)],
  [/^已用\s*(.+?)\s*\/\s*(.+)$/, (_, u, total) => L(`Used ${u} / ${total}`, `Terpakai ${u} / ${total}`)],
  [/^(\d+(?:\.\d+)?)%（剩余\s*(.+?)）$/, (_, pct, rem) => L(`${pct}% (${rem} left)`, `${pct}% (sisa ${rem})`)],
  [/^剩余\s*(\d+(?:\.\d+)?)%$/, (_, pct) => L(`${pct}% left`, `Sisa ${pct}%`)],
  [/^剩余(?:额度)?\s*(.+)$/, (_, rem) => L(`${rem} left`, `Sisa ${rem}`)],
  [/^余\s*(.+?)\s*积分$/, (_, rem) => L(`${rem} credits left`, `Sisa ${rem} kredit`)],
  [/^余\s*(.+)$/, (_, rem) => L(`${rem} left`, `Sisa ${rem}`)],
  [/^(.+?)\s*积分$/, (_, n) => L(`${n} credits`, `${n} kredit`)],
  [/^Credits 余额\s*(.+)$/, (_, bal) => L(`Credits: ${bal}`, `Kredit: ${bal}`)],
  [/^当前\s*(.+?)\s*\/\s*(.+)$/, (_, cur, max) => `${cur} / ${max}`],
  [/^今天\s*(.+?)\s*重置$/, (_, tm) => L(`Resets today ${tm}`, `Reset hari ini ${tm}`)],
  [/^明天\s*(.+?)\s*重置$/, (_, tm) => L(`Resets tomorrow ${tm}`, `Reset besok ${tm}`)],
  [
    /^(?:将在\s*)?(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*([0-9:]+))?\s*重置$/,
    (_, y, m, d, tm) =>
      tm ? L(`Resets ${y}-${m}-${d} ${tm}`, `Reset ${d}/${m}/${y} ${tm}`) : L(`Resets ${y}-${m}-${d}`, `Reset ${d}/${m}/${y}`),
  ],
  [
    /^(?:将在\s*)?(\d{1,2})月(\d{1,2})日(?:\s*([0-9:]+))?\s*重置$/,
    (_, m, d, tm) => (tm ? L(`Resets ${m}/${d} ${tm}`, `Reset ${d}/${m} ${tm}`) : L(`Resets ${m}/${d}`, `Reset ${d}/${m}`)),
  ],
  [/^(?:每周限额将在|周限额重置时间[:：]?|将在)\s*(.+?)\s*重置$/, (_, val) => L(`Resets ${val}`, `Reset ${val}`)],
  [/^(?:每周限额将在|周限额重置时间[:：]?|将在)\s*(.+)$/, (_, val) => L(`Resets ${val}`, `Reset ${val}`)],
  [/^约\s*(\d+)\s*天后重置$/, (_, d) => L(`Resets in ~${d}d`, `Reset dalam ~${d} hr`)],
  [/^约\s*(\d+)\s*小时\s*(\d+)\s*分\s*后重置$/, (_, h, m) => L(`Resets in ~${h}h ${m}m`, `Reset dalam ~${h} j ${m} mnt`)],
  [/^约\s*(\d+)\s*小时后重置$/, (_, h) => L(`Resets in ~${h}h`, `Reset dalam ~${h} jam`)],
  [/^约\s*(\d+)\s*分钟后重置$/, (_, m) => L(`Resets in ~${m}m`, `Reset dalam ~${m} mnt`)],
  [/^(.+?)\s*重置$/, (_, tm) => L(`Resets ${tm}`, `Reset ${tm}`)],
  [/^周期[:：]\s*(.+)$/, (_, period) => L(`Period: ${period}`, `Periode: ${period}`)],
  [/^有效期至\s*(.+)$/, (_, d) => L(`Valid until ${d}`, `Berlaku sampai ${d}`)],
  [/^(.+?)额度$/, (_, name) => L(`${tBackend(name)} quota`, `Kuota ${tBackend(name)}`)],
  [
    /^已开启自动同步（每\s*(\d+)\s*分钟\s*\/\s*登录变更即时触发）$/,
    (_, mins) =>
      L(`Auto sync on (every ${mins} min / instant on sign-in)`, `Sinkron otomatis aktif (tiap ${mins} menit / langsung saat login berubah)`),
  ],
  [/^已开启自动同步（每\s*(\d+)\s*分钟）$/, (_, mins) => L(`Auto sync on (every ${mins} min)`, `Sinkron otomatis aktif (tiap ${mins} menit)`)],
  [/^(启动|恢复)检查：本地已是最新$/, (_, phase) => L(`${phaseLabel(phase)} check: up to date`, `Cek ${phaseLabel(phase).toLowerCase()}: data lokal sudah terbaru`)],
  [
    /^(启动|恢复)已自动合并（新增\s*(\d+)\s*\/\s*更新\s*(\d+)\s*账号(?:\s*\/\s*同步\s*(\d+)\s*登录态)?）$/,
    (_, phase, a, u, c) =>
      L(
        `${phaseLabel(phase)} auto-merged (+${a} added, ${u} updated${c ? `, ${c} sessions` : ""})`,
        `${phaseLabel(phase)}: digabung otomatis (+${a} akun baru, ${u} diperbarui${c ? `, ${c} sesi login` : ""})`
      ),
  ],
  [/^已注册并登录自建账号\s+(.+)$/, (_, u) => L(`Registered and signed in as ${u}`, `Terdaftar dan masuk sebagai ${u}`)],
  [/^已登录自建账号\s+(.+)$/, (_, u) => L(`Signed in as ${u}`, `Masuk sebagai ${u}`)],
  [/^已同步\s*(\d+)\s*条最新消息与变更$/, (_, n) => L(`Synced ${n} new message(s) and update(s)`, `${n} pesan & perubahan baru disinkronkan`)],
  [
    /^自建同步连接成功，云端已有快照（版本\s*#(\d+)）$/,
    (_, rev) => L(`Self-hosted sync connected; remote snapshot found (v${rev})`, `Sinkron mandiri terhubung; snapshot di cloud ditemukan (v${rev})`),
  ],
  [
    /^Muse VM 状态异常 \(([^)]+)\)，回退 WebView$/,
    (_, s) => L(`Muse VM abnormal state (${s}); fell back to WebView`, `Status Muse VM tidak normal (${s}); kembali ke WebView`),
  ],
  [
    /^(启动|恢复)自动拉取跳过：(.*)$/,
    (_, phase, reason) => L(`${phaseLabel(phase)} auto-pull skipped: ${tBackend(reason)}`, `${phaseLabel(phase)}: ambil otomatis dilewati: ${tBackend(reason)}`),
  ],
  [
    /^(启动|恢复)自动合并失败：(.*)$/,
    (_, phase, reason) => L(`${phaseLabel(phase)} auto-merge failed: ${tBackend(reason)}`, `${phaseLabel(phase)}: gabung otomatis gagal: ${tBackend(reason)}`),
  ],
  [
    /^同步完成：新增\s*(\d+)\s*个账号，更新\s*(\d+)\s*个账号，写入\s*(\d+)\s*个账号登录态(?:，合并\s*(\d+)\s*个代理池)?(?:，代理池启动失败（(.*?)）)?(?:，(\d+)\s*个账号登录态写入失败（(.*)）)?$/,
    (_, a, u, c, pools, proxyErr, failCnt, failErr) =>
      L(
        `Synced: +${a} added, ${u} updated, ${c} sessions written${pools ? `, ${pools} proxy pools merged` : ""}${proxyErr ? `, proxy pool start failed (${tBackend(proxyErr)})` : ""}${failCnt ? `, ${failCnt} failed (${tBackend(failErr || "")})` : ""}`,
        `Sinkron selesai: +${a} akun baru, ${u} diperbarui, ${c} sesi login ditulis${pools ? `, ${pools} kumpulan proxy digabung` : ""}${proxyErr ? `, kumpulan proxy gagal dijalankan (${tBackend(proxyErr)})` : ""}${failCnt ? `, ${failCnt} sesi gagal ditulis (${tBackend(failErr || "")})` : ""}`
      ),
  ],
  [/^自动(上传|加密|解密|同步打包)失败：(.*)$/, (_, kind, reason) => {
    const mapEn: Record<string, string> = { "上传": "upload", "加密": "encryption", "解密": "decryption", "同步打包": "packaging" };
    const mapId: Record<string, string> = { "上传": "Unggah", "加密": "Enkripsi", "解密": "Dekripsi", "同步打包": "Pengemasan sinkron" };
    return L(`Auto-${mapEn[kind] ?? "sync"} failed: ${tBackend(reason)}`, `${mapId[kind] ?? "Sinkron"} otomatis gagal: ${tBackend(reason)}`);
  }],
  [/^已同步 Cue Agent\/角色列表（共\s*(\d+)\s*个）$/, (_, count) => L(`Synced Cue roles (${count} total)`, `Daftar agen/peran Cue disinkronkan (${count} total)`)],
  [
    /^已为「(.+?)」开启原生轻量单聊，已释放网页视图$/,
    (_, alias) => L(`Enabled lightweight chat for "${alias}" and released webview`, `Chat ringan native untuk "${alias}" aktif, tampilan web dilepas`),
  ],
  [/^已将「(.+?)」切换回网页端模式$/, (_, alias) => L(`Switched "${alias}" back to web view`, `"${alias}" dikembalikan ke mode web`)],
  [/^已为「(.+?)」刷新代理会话 IP$/, (_, alias) => L(`Rotated proxy session IP for "${alias}"`, `IP sesi proxy untuk "${alias}" diganti`)],
  [/^已切换 Cue 角色：(.+)$/, (_, name) => L(`Switched Cue role: ${name}`, `Peran Cue diganti: ${name}`)],
  [/^已切换到话题：(.+)$/, (_, title) => L(`Switched topic: ${title}`, `Pindah ke topik: ${title}`)],
  [/^已归档并开启新的\s*(.+?)\s*对话$/, (_, name) => L(`Archived and started a new ${tBackend(name)} chat`, `Diarsipkan, chat ${tBackend(name)} baru dimulai`)],
  [/^已添加自定义隔离站点「(.+?)」$/, (_, name) => L(`Added custom site "${name}"`, `Situs kustom "${name}" ditambahkan`)],
  [/^已删除自定义站点「(.+?)」$/, (_, name) => L(`Deleted custom site "${name}"`, `Situs kustom "${name}" dihapus`)],
  [/^已导出对话记录至下载目录：(.+)$/, (_, file) => L(`Exported chat to Downloads: ${file}`, `Riwayat chat diekspor ke folder Unduhan: ${file}`)],
  [
    /^已导出抓包诊断（(\d+)\s*条请求\/帧，(\d+)\s*条脚本线索）：(.+)$/,
    (_, r, s, p) => L(`Exported diagnostics (${r} requests/frames, ${s} script hints): ${p}`, `Diagnostik diekspor (${r} request/frame, ${s} petunjuk skrip): ${p}`),
  ],
  [
    /^Cloudflare 槽位 \[(.+?)\] 连接成功，已检测到云端备份$/,
    (_, slot) => L(`Connected to Cloudflare slot [${slot}]; remote backup found`, `Terhubung ke slot Cloudflare [${slot}]; backup di cloud ditemukan`),
  ],
  [
    /^Cloudflare 槽位 \[(.+?)\] 可用（尚无数据，上传后将自动绑定此口令）$/,
    (_, slot) =>
      L(`Cloudflare slot [${slot}] ready (empty; first upload binds this token)`, `Slot Cloudflare [${slot}] siap (masih kosong; unggahan pertama mengikat token ini)`),
  ],
  [/^GitHub Gist 连接成功，已检测到文件\s*(.+)$/, (_, file) => L(`Connected to GitHub Gist; found file ${file}`, `Terhubung ke GitHub Gist; file ${file} ditemukan`)],
  [
    /^GitHub Gist 连接成功（尚未包含\s*(.+?)，上传后将写入）$/,
    (_, file) => L(`Connected to GitHub Gist (${file} not found yet; will create on upload)`, `Terhubung ke GitHub Gist (${file} belum ada; dibuat saat unggah)`),
  ],
  [
    /^GitHub Token 验证通过（(.+?)），首次上传将自动创建私有 Gist$/,
    (_, login) =>
      L(`GitHub Token verified (${login}); first upload will create a private Gist`, `Token GitHub valid (${login}); unggahan pertama akan membuat Gist privat`),
  ],
  [/^(打开独立会话页面失败|连接云同步服务失败|页面加载失败|OpenAI 授权失败|拉起系统浏览器完成 Google 授权失败|拉起系统浏览器失败|Hark 授权失败|写入 Cookie 失败|读取账号 Cookie 失败|访问 Windows WebView2 失败|提交账号记录写盘失败|下载更新包失败|网络请求失败|拉取交流群配置失败|加密上传失败|上传到 Cloudflare 槽位失败|上传到 GitHub Gist 失败|上传到 HTTP 端点失败|从 GitHub Gist 拉取失败|从 Cloudflare 槽位拉取失败|从 HTTP 端点拉取失败|构造 WS 请求失败|连接实时同步通道失败|创建媒体缓存目录失败|写入下载媒体失败|序列化增量事件失败|编码增量事件失败|编码加密附件失败|Muse lease-vm 失败|无法创建临时下载目录|代理配置未就绪)[:：]?\s*(.*)$/, (_, prefix, rest) => {
    const labelMap: Record<string, readonly [string, string]> = {
      "打开独立会话页面失败": ["Failed to open session", "Gagal membuka sesi"],
      "连接云同步服务失败": ["Cloud sync connection failed", "Gagal terhubung ke layanan sinkron cloud"],
      "页面加载失败": ["Page load failed", "Halaman gagal dimuat"],
      "OpenAI 授权失败": ["OpenAI auth failed", "Izin OpenAI gagal"],
      "拉起系统浏览器完成 Google 授权失败": ["Failed to open system browser for Google sign-in", "Gagal membuka browser sistem untuk login Google"],
      "拉起系统浏览器失败": ["Failed to open system browser", "Gagal membuka browser sistem"],
      "Hark 授权失败": ["Hark authorization failed", "Izin Hark gagal"],
      "写入 Cookie 失败": ["Failed to write cookies", "Gagal menulis cookie"],
      "读取账号 Cookie 失败": ["Failed to read account cookies", "Gagal membaca cookie akun"],
      "访问 Windows WebView2 失败": ["Failed to access Windows WebView2", "Gagal mengakses Windows WebView2"],
      "提交账号记录写盘失败": ["Failed to save account record", "Gagal menyimpan data akun"],
      "下载更新包失败": ["Failed to download update", "Gagal mengunduh pembaruan"],
      "网络请求失败": ["Network request failed", "Permintaan jaringan gagal"],
      "拉取交流群配置失败": ["Failed to fetch community info", "Gagal mengambil info komunitas"],
      "加密上传失败": ["Encrypted upload failed", "Unggah terenkripsi gagal"],
      "上传到 Cloudflare 槽位失败": ["Cloudflare upload failed", "Unggah ke Cloudflare gagal"],
      "上传到 GitHub Gist 失败": ["GitHub Gist upload failed", "Unggah ke GitHub Gist gagal"],
      "上传到 HTTP 端点失败": ["HTTP endpoint upload failed", "Unggah ke endpoint HTTP gagal"],
      "从 GitHub Gist 拉取失败": ["GitHub Gist pull failed", "Ambil dari GitHub Gist gagal"],
      "从 Cloudflare 槽位拉取失败": ["Cloudflare pull failed", "Ambil dari Cloudflare gagal"],
      "从 HTTP 端点拉取失败": ["HTTP endpoint pull failed", "Ambil dari endpoint HTTP gagal"],
      "构造 WS 请求失败": ["Failed to build WebSocket request", "Gagal menyusun request WebSocket"],
      "连接实时同步通道失败": ["Failed to connect realtime sync channel", "Gagal terhubung ke kanal sinkron real-time"],
      "创建媒体缓存目录失败": ["Failed to create media cache directory", "Gagal membuat folder cache media"],
      "写入下载媒体失败": ["Failed to write downloaded media", "Gagal menulis media unduhan"],
      "序列化增量事件失败": ["Failed to serialize incremental event", "Gagal menyerialkan event perubahan"],
      "编码增量事件失败": ["Failed to encode incremental event", "Gagal mengodekan event perubahan"],
      "编码加密附件失败": ["Failed to encode encrypted attachment", "Gagal mengodekan lampiran terenkripsi"],
      "Muse lease-vm 失败": ["Muse lease-vm failed", "Muse lease-vm gagal"],
      "无法创建临时下载目录": ["Failed to create temporary download directory", "Gagal membuat folder unduhan sementara"],
      "代理配置未就绪": ["Proxy configuration is not ready", "Konfigurasi proxy belum siap"],
    };
    const pair = labelMap[prefix];
    const head = pair ? L(pair[0], pair[1]) : L("Operation failed", "Operasi gagal");
    return rest ? `${head}: ${tBackend(rest)}` : head;
  }],
  [/^(?:ChatGPT|Cue) 登录已失效 \(HTTP (\d+)\)$/, (_, code) => L(`Sign-in expired (HTTP ${code})`, `Login kedaluwarsa (HTTP ${code})`)],
  [/^小豆(?:会话|登录态)已失效\s*\(([^)]+)\)$/, (_, code) => L(`Xiaodou session expired (${code})`, `Sesi Xiaodou kedaluwarsa (${code})`)],
  [/^(.+?)（HTTP\s*(\d+)）$/, (_, msg, code) => `${tBackend(msg)} (HTTP ${code})`],
  [/^(.+?)\s*\(HTTP\s*(\d+)\)$/, (_, msg, code) => `${tBackend(msg)} (HTTP ${code})`],
  [
    /^解析上传附件「(.+?)」失败[:：]\s*(.*)$/,
    (_, name, err) => L(`Failed to parse attachment "${name}": ${tBackend(err)}`, `Gagal membaca lampiran "${name}": ${tBackend(err)}`),
  ],
  [
    /^缓存上传附件「(.+?)」失败[:：]\s*(.*)$/,
    (_, name, err) => L(`Failed to cache attachment "${name}": ${tBackend(err)}`, `Gagal menyimpan cache lampiran "${name}": ${tBackend(err)}`),
  ],
  [/^读取缓存媒体失败[:：]\s*(.*)$/, (_, err) => L(`Failed to read cached media: ${tBackend(err)}`, `Gagal membaca cache media: ${tBackend(err)}`)],
  [/^保存文件失败[:：]\s*(.*)$/, (_, err) => L(`Failed to save file: ${tBackend(err)}`, `Gagal menyimpan file: ${tBackend(err)}`)],
  [/^指挥派单\s*·\s*R(\d+)$/, (_, r) => L(`Commander Dispatch · R${r}`, `Pembagian Tugas Komandan · R${r}`)],
  [/^已将\s*(\d+)\s*个账号切换为原生轻量模式$/, (_, n) => L(`Switched ${n} accounts to native lightweight mode`, `${n} akun dipindah ke mode ringan native`)],
  [/^已将\s*(\d+)\s*个账号切回网页端模式$/, (_, n) => L(`Switched ${n} accounts back to web view mode`, `${n} akun dikembalikan ke mode web`)],
];

export function tBackend(source: string): string {
  if (language === "zh-CN" || !source || !CJK_RE.test(source)) {
    return source;
  }
  const trimmed = source.trim();
  const fromDict = lookup(trimmed);
  if (fromDict !== undefined) {
    return fromDict;
  }
  if (language === "id" && Object.hasOwn(BACKEND_EXACT_ID, trimmed)) {
    return BACKEND_EXACT_ID[trimmed];
  }
  if (Object.hasOwn(BACKEND_EXACT_EN, trimmed)) {
    return BACKEND_EXACT_EN[trimmed];
  }
  const generated = translateGenerated(trimmed);
  if (generated !== undefined) {
    return generated;
  }
  for (const [re, formatter] of BACKEND_PATTERN_RULES) {
    const match = trimmed.match(re);
    if (match) {
      return formatter(...match);
    }
  }
  return source;
}

// --- Kamus hasil generator (src/locales/backend.ts) ---------------------------------
// Kunci = literal Mandarin asli dari kode Rust; {0},{1},.. = bagian dinamis.
type GenTemplate = { prefix: string; re: RegExp; en: string; id: string; tailIsLast: boolean };
let genExactMap: Map<string, readonly [string, string]> | null = null;
let genTemplates: GenTemplate[] | null = null;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildGenTables(): void {
  genExactMap = new Map();
  for (const [zh, en, id] of BACKEND_GEN_EXACT) genExactMap.set(zh, [en, id]);
  genTemplates = [];
  for (const [zh, en, id] of BACKEND_GEN_TEMPLATES) {
    const parts = zh.split(/\{\d+\}/);
    const count = parts.length - 1;
    let pattern = "^";
    parts.forEach((lit, i) => {
      pattern += escapeRegExp(lit);
      if (i < count) pattern += i === count - 1 && parts[count] === "" ? "([\\s\\S]*)" : "([\\s\\S]*?)";
    });
    pattern += "$";
    genTemplates.push({ prefix: parts[0], re: new RegExp(pattern), en, id, tailIsLast: parts[count] === "" });
  }
}

function fillTemplate(template: string, values: string[]): string {
  return template.replace(/\{(\d+)\}/g, (whole, n) => {
    const v = values[Number(n)];
    return v === undefined ? whole : v;
  });
}

function translateGenerated(text: string): string | undefined {
  if (!genExactMap || !genTemplates) buildGenTables();
  const exact = genExactMap!.get(text);
  if (exact) return L(exact[0], exact[1]);
  for (const tpl of genTemplates!) {
    if (tpl.prefix && !text.startsWith(tpl.prefix)) continue;
    const m = tpl.re.exec(text);
    if (!m) continue;
    const values = m.slice(1);
    // Detail di ujung (biasanya sub-error {e}) ikut diterjemahkan kalau dikenal;
    // nilai di tengah (nama akun, path, angka) dibiarkan apa adanya.
    if (tpl.tailIsLast && values.length > 0) {
      const tail = values[values.length - 1];
      const lead = tail.match(/^\s*/)![0];
      let translated = tBackend(tail.slice(lead.length));
      // Kurung lebar Mandarin "（" tidak pakai spasi; versi Latin "(" perlu spasi di depannya.
      if (!lead && translated.startsWith("(") && tail.startsWith("（")) translated = " " + translated;
      values[values.length - 1] = lead + translated;
    }
    // Kata awalan dari Rust (mis. "{prefix}检查…" dengan prefix 启动/恢复) ikut diterjemahkan.
    const out = L(tpl.en, tpl.id);
    if (values.length > 0 && out.startsWith("{0}")) {
      const lead = GEN_LEAD_WORDS[values[0]];
      if (lead) values[0] = L(lead[0], lead[1]);
    }
    return fillTemplate(out, values);
  }
  return undefined;
}

// Awalan pendek yang diisi Rust di posisi {0} (session_manager: sinkron WebDAV saat mulai/dibuka lagi).
const GEN_LEAD_WORDS: Record<string, [string, string]> = {
  "启动": ["On startup · ", "Saat mulai · "],
  "恢复": ["On resume · ", "Saat dibuka lagi · "],
};

export function tError(err: unknown): string {
  return tBackend(String(err));
}
