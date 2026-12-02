const cloud = require("wx-server-sdk");
const profileOptions = require("./lib/profile-options.json");

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});

const db = cloud.database();
const groupsService = require('./lib/groups').createGroups(db);
const _ = db.command;

let collectionsReady = false;

const NOTE_MAX = 1000;
const ROOM_MAX = 80;
const GAME_MAX = 40;
const SERVER_MAX = 20;
const RANK_MAX = 20;
const CAP_MIN = 2;
const CAP_MAX = 20;
const MAX_TEAM_MS = 24 * 60 * 60 * 1000;
const BAD =
  /微信群|加微|加v|加V|vx\s*:|代练|外挂|脚本|出租账号|买号|卖号|色情|赌博/i;
const FEEDBACK_TO = "liuyi4781@foxmail.com";
const FEEDBACK_KINDS = ["遇到问题", "功能建议", "体验吐槽", "其他"];
const FEEDBACK_PAGES = ["大厅", "发车", "组队详情", "我的", "其他"];
const FEEDBACK_MAX = 800;
const FEEDBACK_COOLDOWN_MS = 2 * 60 * 1000;
// 举报 / 报错共用 reports 集合，用 kind 区分：report=举报他人他队，bug=用户报错。
const REPORT_MAX = 500;
const BUG_MAX = 800;
const BUG_ERR_MAX = 500;
const REPORT_REASONS = [
  "广告营销",
  "色情低俗",
  "辱骂骚扰",
  "虚假信息",
  "违法违规",
  "其他",
];
// 同一用户对同一目标 24 小时内只记一次举报，避免刷屏。
const REPORT_DUPLICATE_MS = 24 * 60 * 60 * 1000;
// 防刷：按 (动作 + 用户) 记录时间窗内的调用次数，超限直接拒绝。写库失败不影响主流程。
const RATE_LIMITS = {
  trackTeamEvent: { windowMs: 60 * 1000, max: 60, message: "操作太频繁，请稍后再试" },
  setReaction: { windowMs: 60 * 1000, max: 30, message: "表情操作太频繁，请稍后再试" },
  createTeam: { windowMs: 30 * 60 * 1000, max: 8, message: "发车太频繁了，先缓一缓再来" },
  joinTeam: { windowMs: 60 * 1000, max: 6, message: "上车太频繁，稍等一下再试" },
  submitFeedback: { windowMs: 30 * 60 * 1000, max: 5, message: "反馈太频繁了，先歇一歇再来" },
  submitReport: { windowMs: 10 * 60 * 1000, max: 5, message: "举报太频繁，请稍后再试" },
  submitBug: { windowMs: 5 * 60 * 1000, max: 3, message: "刚刚已经收到，请稍后再报" },
};
// 仅兼容历史 base64 头像；新头像使用云文件，避免多人时撑爆云函数返回体。
const AVATAR_BASE64_MAX = 200000;

// 大厅分页：服务端完成全量筛选与排序后，每次返回最多 50 趟，默认 20。
const LOBBY_PAGE_DEFAULT = 20;
const LOBBY_PAGE_MAX = 50;

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

const PLATFORMS = ["Steam", "手游", "端游", "主机"];
const VOICES = ["不限", "KOOK", "游戏内语音", "开麦"];

// 与小程序 constants.js 同一模板：游戏组局即将发车
// thing5 日程标题 / time6 开始时间 / thing11 备注
const SUBSCRIBE_TMPL_ID = "6CGZ2ttjMY5Dl_PC2TrrXmrF-KT8awGU7SLPHif2EJ4";

function ok(data) {
  return { ok: true, ...(data || {}) };
}

function fail(errMsg) {
  return { ok: false, errMsg };
}

// 云开发事务是乐观锁：事务窗口内同一条记录被其他写入改动过，整个事务就会以
// [ResourceUnavailable.TransactionConflict] 回滚。wx-server-sdk 的 runTransaction 自带重试
// 只认 error.code，而事务内 document.update 的错误在 SDK 包装层已被转成只有 errCode/errMsg
// 的普通 Error，code 丢失后不会再重试；这里补一层带退避的业务重试，避免多人同时上车时直接失败。
const TRANSACTION_CONFLICT = /TransactionConflict|Transaction is conflict|DATABASE_TRANSACTION_CONFLICT/i;
const BUSY_MESSAGE = "同时操作的人有点多，请再试一次";

function isTransactionConflict(error) {
  if (!error) return false;
  if (error.code === "DATABASE_TRANSACTION_CONFLICT") return true;
  return TRANSACTION_CONFLICT.test(String(error.errMsg || error.message || error));
}

// 重试后仍冲突时返回可重试的业务错误，不透传英文数据库报错。
function conflictFail() {
  return { ok: false, code: "BUSY", errMsg: BUSY_MESSAGE };
}

async function runTransactionWithRetry(callback, label, attempts = 5) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.runTransaction(callback);
    } catch (error) {
      if (!isTransactionConflict(error)) throw error;
      // 云端日志可确认冲突是否仍在发生、重试是否成功；用户侧只见中文提示。
      const detail = String(error.errMsg || error.message || "").slice(0, 200);
      if (attempt + 1 >= attempts) {
        console.error("transaction conflict exhausted", label, attempt + 1, detail);
        throw error;
      }
      console.error("transaction conflict retry", label, attempt + 1, detail);
      // 退避加少量抖动，避免两个同时操作的人按同一节奏再次撞车。
      const delay = 80 * 2 ** attempt + Math.floor(Math.random() * 60);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function teamExists(team) {
  return !!(team && (team.gameName || team.startAt));
}

function nowMs() {
  return Date.now();
}

function trim(value, max) {
  return String(value || "").trim().slice(0, max);
}

function teamEndAt(team) {
  if (!team) return 0;
  return Number(team.endAt || team.expireAt || team.startAt || 0);
}

function resolveStatus(team, now) {
  if (!team) return "expired";
  if (team.status === "cancelled") return "cancelled";
  if (now >= teamEndAt(team)) return "expired";
  if (team.memberCount >= team.capacity) return "full";
  return "recruiting";
}

function isOngoing(team, now) {
  const status = resolveStatus(team, now);
  return status === "recruiting" || status === "full";
}

function safeAvatarBase64(value) {
  if (typeof value !== "string" || !value) return "";
  return value.length <= AVATAR_BASE64_MAX ? value : "";
}

// 不依赖存储长期保持公开读：统一由服务端把 fileID 批量换成 HTTPS 展示链接。
// 私有读时获取临时链接，公开读时沿用 SDK 返回的链接；每次读取重新获取，不入库。
async function toTempAvatarUrls(fileIDs) {
  const unique = [
    ...new Set(
      (fileIDs || []).filter((v) => typeof v === "string" && v.startsWith("cloud://"))
    ),
  ];
  const map = {};
  for (let i = 0; i < unique.length; i += 50) {
    const part = unique.slice(i, i + 50);
    try {
      const res = await cloud.getTempFileURL({ fileList: part });
      (res.fileList || []).forEach((item) => {
        if (item && item.fileID && item.tempFileURL) map[item.fileID] = item.tempFileURL;
      });
    } catch (e) {
      console.error("getTempFileURL fail", (e && e.message) || e);
    }
  }
  return map;
}

function withTempAvatar(map, url) {
  if (typeof url === "string" && map[url]) return map[url];
  return url || "";
}

function imageContentType(fileID) {
  const match = /\.([a-zA-Z0-9]+)(?:\?|$)/.exec(fileID || "");
  const ext = (match ? match[1] : "").toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  return "image/png";
}

// 用户上传的头像必须过内容安全检测。云函数作为服务端可直接下载云存储文件再送检，
// 不受客户端存储读权限限制。检测服务本身异常时不阻断保存（仅记录），由平台巡检兜底。
async function avatarPassesSecurityCheck(fileID) {
  try {
    const down = await cloud.downloadFile({ fileID });
    const buffer = down && down.fileContent;
    if (!buffer || !buffer.length) return true;
    const res = await cloud.openapi.security.imgSecCheck({
      media: { contentType: imageContentType(fileID), value: buffer },
    });
    return Number(res && res.errCode) === 0;
  } catch (e) {
    const code = Number(e && e.errCode);
    if (code === 87014) return false;
    console.error("imgSecCheck fail", (e && (e.errCode || e.message)) || e);
    return true;
  }
}

async function removeCloudFiles(fileIDs) {
  const list = (fileIDs || []).filter((v) => typeof v === "string" && v.startsWith("cloud://"));
  if (!list.length) return;
  try {
    await cloud.deleteFile({ fileList: list });
  } catch (e) {
    console.error("deleteFile fail", (e && e.message) || e);
  }
}

// 用户可见文本的合规检测。msgSecCheck v2 返回 result.suggest（pass/review/risky），
// 旧入口只拦 risky，review/部分异常放行；strict 要求内容安全服务明确返回 pass。
const MSG_SEC_CHECK_MAX = 2500;

async function textPassesSecurityCheck(content, openid, strict = false) {
  const text = String(content || "").trim();
  if (!text) return true;
  try {
    const res = await cloud.openapi.security.msgSecCheck({
      content: text.slice(0, MSG_SEC_CHECK_MAX),
      version: 2,
      scene: 1,
      openid,
    });
    const suggest = res && res.result && res.result.suggest;
    if (strict) return Number(res && res.errCode) === 0 && suggest === "pass";
    if (suggest) return suggest !== "risky";
    return Number(res && res.errCode) === 0;
  } catch (e) {
    if (Number(e && e.errCode) === 87014) return false;
    console.error("msgSecCheck fail", (e && (e.errCode || e.message)) || e);
    return !strict;
  }
}

// 合并多个字段一次送检，返回错误文案或 null。
async function textSafeError(openid, texts, errorMsg, strict = false) {
  const merged = (texts || []).filter(Boolean).join("\n").trim();
  if (!merged) return null;
  const safe = await textPassesSecurityCheck(merged, openid, strict);
  return safe ? null : errorMsg;
}

function stripSecret(team, showPwd) {
  const copy = { ...team };
  copy.id = String((team && (team._id || team.id)) || "");
  if (team.dailyNightId) copy.officialSource = team.officialSource || (team.dailyOptionId ? "champion" : "random");
  delete copy.sourceGroup;
  delete copy.startRemindedOpenids;
  delete copy.startRemindedAt;
  // 不向客户端下发任何身份标识；车头身份由服务端 role 判定。
  delete copy.openid;
  delete copy._openid;
  delete copy.proxyOpenid;
  if (!showPwd) {
    copy.roomPwd = "";
    copy.hasPwd = !!(team.roomPwd && String(team.roomPwd).length);
  } else {
    copy.hasPwd = !!(team.roomPwd && String(team.roomPwd).length);
  }
  if (copy.voice === "Discord") copy.voice = "KOOK";
  const now = nowMs();
  copy.displayStatus = resolveStatus(team, now);
  copy.needCount = Math.max(0, (team.capacity || 0) - (team.memberCount || 0));
  // 已过开始时间、仍在进行中：不隐藏（允许「现在开打」和长局），但标记出来，避免冒充招募中。
  copy.started =
    copy.displayStatus !== "expired" &&
    copy.displayStatus !== "cancelled" &&
    Number(team.startAt || 0) > 0 &&
    now >= Number(team.startAt);
  return copy;
}

function clipThing(s, max) {
  const t = String(s || "").trim() || "开黑星球";
  if (t.length <= max) return t;
  return t.slice(0, max - 1) + "…";
}

function subscribeTime(ts) {
  const d = new Date(Number(ts) || nowMs());
  const pad = (n) => String(n).padStart(2, "0");
  // 强制使用 UTC+8 时区，避免云函数环境时区不一致
  const offset = 8 * 60 * 60 * 1000;
  const local = new Date(d.getTime() + offset);
  return `${local.getUTCFullYear()}年${local.getUTCMonth() + 1}月${local.getUTCDate()}日 ${pad(
    local.getUTCHours()
  )}:${pad(local.getUTCMinutes())}`;
}

// 一次性订阅模板的常见终态错误：重试也不会成功，直接按已处理跳过，避免每分钟空转。
const PERMANENT_SUBSCRIBE_ERRORS = new Set([43101, 47003, 40003, 40037, 41030]);

async function sendSubscribe(touser, teamId, gameName, statusText, startAt) {
  if (!SUBSCRIBE_TMPL_ID || !touser) return "skipped";
  try {
    await cloud.openapi.subscribeMessage.send({
      touser,
      templateId: SUBSCRIBE_TMPL_ID,
      page: `pages/team/detail?id=${teamId}`,
      data: {
        thing5: { value: clipThing(gameName, 20) },
        time6: { value: subscribeTime(startAt) },
        thing11: { value: clipThing(statusText, 20) },
      },
    });
    return "sent";
  } catch (e) {
    const code = e && (e.errCode || e.errMsg || e.message);
    console.error("subscribe send fail", code || e);
    // 无订阅额度、模板参数不合法等属于终态：不再重试，避免提醒窗口内反复空转。
    if (PERMANENT_SUBSCRIBE_ERRORS.has(Number(e && e.errCode))) return "skipped";
    return "failed";
  }
}

async function notifyMany(openids, teamId, team, statusText) {
  const ids = [...new Set((openids || []).filter(Boolean))];
  await Promise.all(
    ids.map((id) =>
      sendSubscribe(
        id,
        teamId,
        team && team.gameName,
        statusText,
        team && team.startAt
      )
    )
  );
}

// 一次性订阅每局只保证一条：默认留给开打提醒，因此窗口取 10 分钟。
// 开打前 10 分钟内才上车的人错过本轮扫描，不再补发。
const START_REMIND_BEFORE_MS = 10 * 60 * 1000;
const START_REMIND_GRACE_MS = 5 * 60 * 1000;
const REMIND_TEAM_CONCURRENCY = 5;
const REMIND_RECIPIENT_CONCURRENCY = 5;

// 有限并发地跑一批任务，避免整批串行拖到函数超时，也避免瞬间打爆 openapi 限频。
async function mapLimit(items, limit, fn) {
  const list = items || [];
  const out = new Array(list.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit || 1, list.length || 1));
  const workers = Array.from({ length: size }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(list[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

async function remindStartingTeams() {
  const now = nowMs();
  const from = now - START_REMIND_GRACE_MS;
  const to = now + START_REMIND_BEFORE_MS;
  let data = [];
  try {
    const res = await db
      .collection("teams")
      .where({
        startAt: _.gte(from).and(_.lte(to)),
      })
      .limit(50)
      .get();
    data = res.data || [];
  } catch (e) {
    const res = await db.collection("teams").limit(100).get();
    data = (res.data || []).filter((t) => {
      const start = Number(t.startAt || 0);
      return start >= from && start <= to;
    });
  }
  const targets = data.filter(
    (t) =>
      isOngoing(t, now) && !t.startRemindedAt
  );
  // 每趟车并发处理：收件人并行发送，成功/跳过的收件人一次性合并写回，
  // 避免像过去那样逐个收件人各写一次库（20 人接近 40 次往返）。
  const results = await mapLimit(targets, REMIND_TEAM_CONCURRENCY, async (team) => {
    const teamId = team._id;
    if (!teamId) return 0;
    try {
      const memRes = await db.collection("members").where({ teamId }).get();
      const ids = (memRes.data || [])
        .map((m) => memberUid(m))
        .filter(Boolean);
      const host = hostUid(team);
      if (host) ids.push(host);
      // 按收件人保存已处理结果（发送成功或按偏好/终态错误跳过）；下一轮仅补发暂时失败的收件人。
      const sent = new Set(team.startRemindedOpenids || []);
      const recipients = [...new Set(ids)];
      const pending = recipients.filter((uid) => !sent.has(uid));
      const outcomes = await mapLimit(pending, REMIND_RECIPIENT_CONCURRENCY, (uid) =>
        sendSubscribe(uid, teamId, team.gameName, "即将开打，请准时上线", team.startAt)
      );
      outcomes.forEach((outcome, idx) => {
        if (outcome !== "failed") sent.add(pending[idx]);
      });
      if (sent.size !== (team.startRemindedOpenids || []).length) {
        await db.collection("teams").doc(teamId).update({
          data: { startRemindedOpenids: [...sent] },
        });
      }
      if (!recipients.length || !recipients.every((uid) => sent.has(uid))) return 0;
      await db.collection("teams").doc(teamId).update({
        data: { startRemindedAt: now },
      });
      return 1;
    } catch (e) {
      // 下一轮再试
      return 0;
    }
  });
  const reminded = results.reduce((sum, value) => sum + (value || 0), 0);
  return ok({ reminded });
}

function memberUid(m) {
  return (m && (m.openid || m._openid)) || "";
}

function hostUid(team) {
  return (team && (team.openid || team._openid)) || "";
}

function memberKey(m, team) {
  const uid = memberUid(m);
  if (uid) return "id:" + uid;
  const hid = hostUid(team);
  if (
    hid &&
    m.role === "host"
  ) {
    return "id:" + hid;
  }
  return "anon:" + m._id;
}

async function persistHostOpenid(teamId, openid) {
  if (!teamId || !openid) return;
  await db.collection("teams").doc(teamId).update({
    data: { openid },
  });
}

async function isTeamHost(team, openid, teamId, members) {
  if (!team || !openid) return false;
  if (hostUid(team)) return hostUid(team) === openid;

  const id = teamId || team._id;
  let hostMem = null;
  if (members) {
    hostMem = members.find((m) => m.role === "host") || null;
  } else if (id) {
    try {
      const memRes = await db.collection("members").where({ teamId: id }).get();
      hostMem = (memRes.data || []).find((m) => m.role === "host") || null;
    } catch (e) {
      hostMem = null;
    }
  }
  if (hostMem && memberUid(hostMem) === openid) {
    await persistHostOpenid(id, openid);
    team.openid = openid;
    return true;
  }
  return false;
}

async function findMembersByOpenid(openid) {
  const seen = {};
  const out = [];
  const pushAll = (list) => {
    (list || []).forEach((m) => {
      if (!m || !m._id || seen[m._id]) return;
      seen[m._id] = true;
      out.push(m);
    });
  };
  // 兜底按身份再过滤一次：老数据只有 _openid、新数据只有 openid，查询命中的记录必须真的属于这个人。
  const mine = (list) => (list || []).filter((m) => memberUid(m) === openid);
  try {
    const a = await db.collection("members").where({ _openid: openid }).get();
    pushAll(mine(a.data));
  } catch (e) {
    // ignore
  }
  try {
    const b = await db.collection("members").where({ openid }).get();
    pushAll(mine(b.data));
  } catch (e) {
    // ignore
  }
  return out;
}

async function ensureCollections() {
  if (collectionsReady) return;
  for (const name of [
    "app_config",
    "users",
    "teams",
    "members",
    "team_reactions",
    "team_events",
    "team_views",
    "fixed_team_plans",
    "daily_play",
    "weekly_play",
    "play_votes",
    "feedback",
    "reports",
    "rate_limits",
    "admins",
    "organizers",
  ]) {
    try {
      await db.createCollection(name);
    } catch (e) {
      // already exists
    }
  }
  collectionsReady = true;
}

async function getOpenid() {
  const wxContext = cloud.getWXContext();
  if (!wxContext.OPENID) {
    throw new Error("无法获取用户身份");
  }
  return wxContext.OPENID;
}

async function getUser(openid, { strict = false } = {}) {
  try {
    const res = await db.collection("users").doc(openid).get();
    if (res.data) {
      return { _id: openid, ...res.data };
    }
  } catch (e) {
    // no doc with this id yet
  }
  try {
    const res = await db
      .collection("users")
      .where({ _openid: openid })
      .limit(1)
      .get();
    return res.data[0] || null;
  } catch (e) {
    if (strict) throw e;
    return null;
  }
}

function bannedError() {
  const err = new Error("账号已被封禁，只能浏览，不能发车、上车或提交内容");
  err.code = "BANNED";
  return err;
}

function profileAvatarUrl(value) {
  return typeof value === "string" && /^(?:cloud|https?):\/\/\S+$/i.test(value.trim()) ? trim(value, 1000) : "";
}

async function requireProfile(openid) {
  const user = await getUser(openid);
  if (user && user.banned) throw bannedError();
  if (!trim(user?.nickName, 32)) {
    const err = new Error("请先设置头像和昵称");
    err.code = "NEED_PROFILE";
    throw err;
  }
  return user;
}

// 反馈 / 报错 / 举报不要求先填资料，但同样要挡住被封禁的账号。
async function requireNotBanned(openid) {
  const user = await getUser(openid);
  if (user && user.banned) throw bannedError();
  return user;
}

// 防刷：读一份 (动作, 用户) 的时间窗记录，超限返回提示文案，否则返回 null。
// 用 doc(id) 而不是 where，避免依赖集合索引，也便于本地测试。
async function readRateHits(openid, action) {
  const rule = RATE_LIMITS[action];
  if (!rule || !openid) return { rule: null, hits: [] };
  const id = `${action}_${openid}`;
  let hits = [];
  try {
    const res = await db.collection("rate_limits").doc(id).get();
    if (res && res.data && Array.isArray(res.data.hits)) hits = res.data.hits;
  } catch (e) {
    // 首次调用没有记录
  }
  const now = nowMs();
  return { rule, hits: hits.filter((t) => now - Number(t) < rule.windowMs) };
}

async function rateLimitExceeded(openid, action) {
  const { rule, hits } = await readRateHits(openid, action);
  if (!rule) return null;
  if (hits.length >= rule.max) return rule.message || "操作太频繁，请稍后再试";
  return null;
}

async function recordAction(openid, action) {
  const { rule, hits } = await readRateHits(openid, action);
  if (!rule || !openid) return;
  const id = `${action}_${openid}`;
  const next = [...hits, nowMs()];
  try {
    await db.collection("rate_limits").doc(id).set({
      data: { openid, action, hits: next, updatedAt: nowMs() },
    });
  } catch (e) {
    console.error("rate limit write fail", (e && e.message) || e);
  }
}

// 管理端身份：优先取环境变量 ADMIN_OPENIDS（逗号分隔），也支持 admins 集合里以 OpenID 为 _id 的记录。
function adminOpenids() {
  return readEnv("ADMIN_OPENIDS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function isAdmin(openid) {
  if (!openid) return false;
  if (adminOpenids().includes(openid)) return true;
  try {
    const res = await db.collection("admins").doc(openid).get();
    return !!(res && res.data);
  } catch (e) {
    return false;
  }
}

async function adminGuard(openid) {
  return (await isAdmin(openid)) ? null : fail("没有管理权限");
}

// 组局员：只能帮群友代开，进不了管理端。环境变量 ORGANIZER_OPENIDS 或 organizers 集合。
function organizerOpenids() {
  return readEnv("ORGANIZER_OPENIDS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function isOrganizer(openid) {
  if (!openid) return false;
  if (organizerOpenids().includes(openid)) return true;
  try {
    const res = await db.collection("organizers").doc(openid).get();
    return !!(res && res.data);
  } catch (e) {
    return false;
  }
}

async function canProxyCreate(openid) {
  return (await isAdmin(openid)) || (await isOrganizer(openid));
}

async function organizerIdSet() {
  const ids = new Set(organizerOpenids());
  const rows = await fetchRecent("organizers", 500);
  rows.forEach((row) => {
    if (row && row._id) ids.add(row._id);
  });
  return ids;
}

async function fetchRecent(name, cap) {
  try {
    const res = await db
      .collection(name)
      .limit(Math.min(cap || 500, 1000))
      .get();
    return res.data || [];
  } catch (e) {
    return [];
  }
}

// 统计按 UTC+8 归日，避免云函数环境时区不一致把今天的车算到昨天。
function dayKey(ts) {
  const d = new Date(Number(ts) || 0);
  const local = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(
    local.getUTCDate()
  )}`;
}

async function getTeamsByIds(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  const teams = [];
  for (let i = 0; i < unique.length; i += 10) {
    const part = unique.slice(i, i + 10);
    const res = await db
      .collection("teams")
      .where({ _id: _.in(part) })
      .get();
    teams.push(...res.data);
  }
  return teams;
}

function validateTeamInput(input, { isCreate }) {
  const gameName = trim(input.gameName, GAME_MAX);
  const roomNo = trim(input.roomNo, ROOM_MAX);
  const roomPwd = trim(input.roomPwd, ROOM_MAX);
  const server = trim(input.server, SERVER_MAX);
  const rankReq = trim(input.rankReq, RANK_MAX);
  const note = trim(input.note, NOTE_MAX);
  const platform = PLATFORMS.includes(input.platform)
    ? input.platform
    : "Steam";
  const voiceRaw = input.voice === "Discord" ? "KOOK" : input.voice;
  const voice = VOICES.includes(voiceRaw) ? voiceRaw : "不限";
  const capacity = Number(input.capacity);
  const startAt = Number(input.startAt);
  const endAt = Number(input.endAt);

  if (!gameName) return { error: "请填写玩什么" };
  if (!Number.isInteger(capacity) || capacity < CAP_MIN || capacity > CAP_MAX) {
    return { error: `人数需在 ${CAP_MIN}–${CAP_MAX} 之间` };
  }
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) {
    return { error: "请选择开始和结束时间" };
  }
  if (endAt <= startAt) {
    return { error: "结束时间要晚于开始时间" };
  }
  if (endAt <= nowMs()) {
    return { error: "结束时间必须晚于现在" };
  }
  if (endAt - startAt > MAX_TEAM_MS) {
    return { error: "一局最长 24 小时" };
  }
  const text = `${gameName}${roomNo}${roomPwd}${server}${rankReq}${note}`;
  if (BAD.test(text)) {
    return { error: "内容包含不允许发布的信息" };
  }
  if (startAt - nowMs() > 7 * 24 * 60 * 60 * 1000) {
    return { error: "开始时间请选 7 天内" };
  }
  return {
    value: {
      gameName,
      roomNo,
      roomPwd,
      server,
      rankReq,
      note,
      platform,
      voice,
      capacity,
      startAt,
      endAt,
      expireAt: endAt,
      zone: "game",
    },
  };
}

// Optional public preferences; omitted fields preserve old-client data, [] explicitly clears.
const PROFILE_BIO_MAX = 50;

function validatePublicProfile(event, groups = profileOptions.groups, previous = []) {
  const value = {};
  // 老版本只保存昵称头像时，保留已填写的签名；空字符串表示主动清空。
  if (Object.prototype.hasOwnProperty.call(event, "bio")) {
    if (typeof event.bio !== "string") return { error: "签名格式不正确" };
    const text = event.bio.trim();
    if (text.length > PROFILE_BIO_MAX) return { error: `签名最多 ${PROFILE_BIO_MAX} 字` };
    if (BAD.test(text)) return { error: "签名包含不支持的内容" };
    value.bio = text;
  }
  for (const [key, label, pattern] of [
    ["steamFriendCode", "Steam 好友码", /^\d{1,20}$/],
    ["wechatId", "微信 ID", /^[A-Za-z0-9_-]{1,32}$/],
  ]) {
    if (!Object.prototype.hasOwnProperty.call(event, key)) continue;
    if (typeof event[key] !== "string") return { error: `${label}格式不正确` };
    const text = event[key].trim();
    if (text && !pattern.test(text)) return { error: `${label}格式不正确` };
    value[key] = text;
  }
  for (const [key, label, max, allowed] of [
    ["groupIds", "群组标识", 10, groups.filter(item => item.enabled !== false || previous.includes(item.value)).map(item => item.value)],
    ["favoriteGames", "常玩游戏", 5, null],
    ["playTimes", "常玩时间", 5, profileOptions.playTimes.map(item => item.value)],
  ]) {
    if (!Object.prototype.hasOwnProperty.call(event, key)) continue;
    const list = event[key];
    if (!Array.isArray(list) || list.length > max || list.some(item =>
      typeof item !== "string" || !item.trim() || item.length > 40 || BAD.test(item) ||
      (allowed && !allowed.includes(item)))) return { error: `${label}格式不正确` };
    value[key] = [...new Set(list.map(item => item.trim()))];
  }
  return { value };
}

function publicProfile(user, member) {
  // 仅返回明确公开的字段，不透传 OpenID、提醒偏好或其他账户信息。
  return {
    nickName: (user && user.nickName) || member.nickName || "玩家",
    avatarUrl: (user && user.avatarUrl) || member.avatarUrl || "",
    avatarBase64: safeAvatarBase64(user && user.avatarBase64),
    bio: (user && typeof user.bio === "string") ? user.bio : "",
    steamFriendCode: typeof user?.steamFriendCode === "string" ? user.steamFriendCode : "",
    wechatId: typeof user?.wechatId === "string" ? user.wechatId : "",
    groupIds: Array.isArray(user?.groupIds) ? user.groupIds : [],
    favoriteGames: Array.isArray(user?.favoriteGames) ? user.favoriteGames : [],
    playTimes: Array.isArray(user?.playTimes) ? user.playTimes : [],
  };
}

async function getPublicProfile(event) {
  const { teamId, memberId } = event;
  if (typeof teamId !== "string" || !teamId || typeof memberId !== "string" || !memberId) {
    return fail("缺少队伍或成员");
  }
  const team = (await db.collection("teams").doc(teamId).get()).data;
  if (!teamExists(team)) return fail("队伍不存在");
  const member = (await db.collection("members").doc(memberId).get()).data;
  if (!member || member.teamId !== teamId) return fail("该成员已不在这趟车上");
  const uid = memberUid(member) || (member.role === "host" ? hostUid(team) : "");
  const user = uid ? await getUser(uid, { strict: true }) : null;
  const profile = publicProfile(user, member);
  const avatarMap = await toTempAvatarUrls([profile.avatarUrl]);
  profile.avatarFileID = typeof profile.avatarUrl === "string" && profile.avatarUrl.startsWith("cloud://") ? profile.avatarUrl : "";
  profile.avatarUrl = withTempAvatar(avatarMap, profile.avatarUrl);
  return ok({ profile });
}

async function saveProfile(event, openid) {
  const nickName = trim(event.nickName, 32);
  if (!nickName) return fail("请填写昵称");
  const existed = await getUser(openid);
  if (existed && existed.banned) throw bannedError();
  const avatarUrl = profileAvatarUrl(event.avatarUrl) || profileAvatarUrl(existed?.avatarUrl);
  const cloudAvatar = avatarUrl.startsWith("cloud://");
  const avatarBase64 = cloudAvatar
    ? ""
    : safeAvatarBase64(event.avatarBase64).trim() || safeAvatarBase64(existed?.avatarBase64).trim();
  // 已保存过昵称的旧账号可以继续沿用默认头像。
  if (!trim(existed?.nickName, 32) && !avatarUrl && !avatarBase64) return fail("请先选择头像");
  const { groups } = await groupsService.read();
  const checked = validatePublicProfile(event, groups, Array.isArray(existed?.groupIds) ? existed.groupIds : []);
  if (checked.error) return fail(checked.error);
  // 仅在文本真正变化时送检，避免每次换头像都重复调用检测接口。
  const profileFields = ["bio", "favoriteGames", "steamFriendCode", "wechatId"];
  const nickChanged = !existed || existed.nickName !== nickName;
  const fieldsChanged = profileFields.some(
    (key) =>
      Object.prototype.hasOwnProperty.call(checked.value, key) &&
      JSON.stringify(checked.value[key]) !== JSON.stringify((existed && existed[key]) || "")
  );
  if (nickChanged || fieldsChanged) {
    const textError = await textSafeError(
      openid,
      [
        nickName,
        ...profileFields.map((key) =>
          Object.prototype.hasOwnProperty.call(checked.value, key)
            ? checked.value[key]
            : (existed && existed[key]) || ""
        ),
      ],
      "资料包含不支持的内容"
    );
    if (textError) return fail(textError);
  }
  // 只对本次新上传的文件送检；沿用旧头像时无需重复检测（也不再浪费接口调用）。
  if (cloudAvatar && (!existed || existed.avatarUrl !== avatarUrl)) {
    const safe = await avatarPassesSecurityCheck(avatarUrl);
    if (!safe) {
      await removeCloudFiles([avatarUrl]);
      return fail("头像未通过安全检测，请换一张再试");
    }
  }
  const payload = {
    ...checked.value,
    nickName,
    avatarUrl,
    // 头像改走云存储后不再需要 base64；写入 fileID 时顺手清掉历史 base64，避免响应体过大。
    avatarBase64,
    updatedAt: nowMs(),
  };
  const id = existed ? existed._id : openid;
  if (existed) {
    await db.collection("users").doc(id).update({ data: payload });
  } else {
    await db.collection("users").doc(id).set({ data: { ...payload, _openid: openid } });
  }
  return ok({ user: await userWithAvatar({ ...existed, ...payload, _id: id, _openid: openid }) });
}

async function userWithAvatar(user) {
  if (!user) return null;
  const raw = user.avatarUrl;
  const avatarMap = await toTempAvatarUrls([raw]);
  return {
    ...user,
    avatarFileID: typeof raw === "string" && raw.startsWith("cloud://") ? raw : "",
    avatarUrl: withTempAvatar(avatarMap, raw),
  };
}

async function getProfile(openid) {
  const user = await userWithAvatar(await getUser(openid));
  return ok({
    user: user || null,
    isAdmin: await isAdmin(openid),
    isOrganizer: await isOrganizer(openid),
  });
}

async function decorateTeamCards(teams, openid) {
  return Promise.all(teams.map(async (team) => {
    const own = openid ? await optionalReaction(db.collection("team_reactions").doc(reactionDocId(team._id, openid))) : null;
    return { ...team,
      reactions: reactionSummary(team, own) };
  }));
}

function teamVisibleTexts(team) {
  return [team.gameName, team.roomNo, team.roomPwd, team.server, team.rankReq, team.note];
}

async function createTeam(event, openid) {
  const user = await requireProfile(openid);
  const limited = await rateLimitExceeded(openid, "createTeam");
  if (limited) return fail(limited);

  // 代开：组局员/管理员指定别人当车头。普通发车忽略这个字段。
  const hostOpenid = trim(event.hostOpenid, 64);
  let hostId = openid;
  let hostUser = user;
  let proxyUser = null;
  if (hostOpenid && hostOpenid !== openid) {
    if (!(await canProxyCreate(openid))) return fail("没有代开权限");
    try {
      hostUser = await requireProfile(hostOpenid);
      const matched =
        hostUser._id === hostOpenid || hostUser._openid === hostOpenid;
      if (!matched) return fail("找不到这个人");
    } catch (e) {
      if (e.code === "BANNED") return fail("对方账号已被封禁，不能代开");
      if (e.code === "NEED_PROFILE") {
        return fail("对方还没设置头像昵称，请先让他打开小程序填一下");
      }
      throw e;
    }
    hostId = hostOpenid;
    proxyUser = user;
  }

  const checked = validateTeamInput(event.team || {}, { isCreate: true });
  if (checked.error) return fail(checked.error);
  if (event.team && event.team.weeklyId) return fail("每周活动已改为每日推荐局，请返回首页查看");
  const textError = await textSafeError(
    openid,
    teamVisibleTexts(checked.value),
    "内容包含不允许发布的信息",
    Boolean(event.claimTeamId)
  );
  if (textError) return fail(textError);

  if (event.claimTeamId) {
    if (event.hostOpenid) return fail("请由本人接手每日推荐局");
    const teamId = trim(event.claimTeamId, 80);
    if (/^(未知|待填写|待补充|待定|暂无|未填写)$/.test(checked.value.roomNo)) return fail("请填写真实房间号、Steam好友码或微信号");
    try {
      await runTransactionWithRetry(async tx => {
        const ref = tx.collection("teams").doc(teamId);
        const latest = (await ref.get()).data;
        if (!latest || !latest.dailyNightId) throw new Error("推荐队伍不存在，请刷新后再试");
        if (!latest.pendingHost) {
          if (hostUid(latest) === openid) return; // Retry after a committed claim.
          throw new Error("已有玩家完成发车，请返回队伍详情上车");
        }
        if (!isOngoing(latest, nowMs())) throw new Error("这趟车已结束或已散");
        if (["gameName", "platform", "startAt", "endAt", "capacity"].some(key => latest[key] !== checked.value[key])) throw new Error("请保留推荐局的游戏、平台、时间和人数");
        await ref.update({ data: { ...checked.value, groupIds: Array.isArray(user.groupIds) ? [...user.groupIds] : [], pendingHost: false, openid, memberCount: 1, hostNickName: user.nickName, hostAvatarUrl: user.avatarUrl || "", claimedAt: nowMs(), updatedAt: nowMs() } });
        await tx.collection("members").add({ data: { teamId, openid, role: "host", nickName: user.nickName, avatarUrl: user.avatarUrl || "", joinedAt: nowMs() } });
      }, "claim");
    } catch (error) {
      if (isTransactionConflict(error)) return conflictFail();
      if (error.message === "已有玩家完成发车，请返回队伍详情上车") return { ok: false, code: "CLAIM_TAKEN", errMsg: error.message };
      return fail(error.message || "接手失败，请重试");
    }
    await recordAction(openid, "createTeam");
    return ok({ teamId });
  }

  const teamData = {
    ...checked.value,
    openid: hostId,
    groupIds: Array.isArray(hostUser.groupIds) ? [...hostUser.groupIds] : [],
    memberCount: 1,
    status: "recruiting",
    hostNickName: hostUser.nickName,
    hostAvatarUrl: hostUser.avatarUrl || "",
    createdAt: nowMs(),
  };
  if (proxyUser) {
    teamData.proxyOpenid = openid;
    teamData.proxyNickName = proxyUser.nickName || "";
  }

  // 建车队与建车头成员放同一事务，避免成员写入失败留下没有车头的脏队伍。
  let teamId = "";
  try {
    await runTransactionWithRetry(async (transaction) => {
      const addRes = await transaction.collection("teams").add({ data: teamData });
      teamId = addRes._id;
      await transaction.collection("members").add({
        data: {
          teamId,
          openid: hostId,
          role: "host",
          nickName: hostUser.nickName,
          avatarUrl: hostUser.avatarUrl || "",
          joinedAt: nowMs(),
        },
      });
    }, "create");
  } catch (error) {
    if (isTransactionConflict(error)) return conflictFail();
    throw error;
  }

  await recordAction(openid, "createTeam");
  return ok({ teamId });
}

async function updateTeam(event, openid) {
  await requireProfile(openid);
  const teamId = event.teamId;
  if (!teamId) return fail("缺少队伍");
  const teamRes = await db.collection("teams").doc(teamId).get();
  const team = teamRes.data;
  if (!teamExists(team)) return fail("队伍不存在");
  if (!(await isTeamHost(team, openid, teamId))) {
    return fail("只有车头可以编辑");
  }
  if (!isOngoing(team, nowMs())) return fail("队伍已结束，不能再改");

  const checked = validateTeamInput(
    { ...team, ...(event.team || {}) },
    { isCreate: false }
  );
  if (checked.error) return fail(checked.error);
  if (checked.value.capacity < team.memberCount) {
    return fail("人数不能少于当前已加入人数");
  }
  const textError = await textSafeError(
    openid,
    teamVisibleTexts(checked.value),
    "内容包含不允许发布的信息"
  );
  if (textError) return fail(textError);

  try {
    await runTransactionWithRetry(async (transaction) => {
      const latest = (await transaction.collection("teams").doc(teamId).get()).data;
      if (!teamExists(latest) || !isOngoing(latest, nowMs())) throw new Error("队伍已结束，不能再改");
      if (checked.value.capacity < latest.memberCount) throw new Error("人数不能少于当前已加入人数，请刷新后重试");
      if ((latest.dailyOptionId || latest.dailyNightId) && ["gameName", "platform", "startAt", "endAt"].some(key => latest[key] !== checked.value[key])) {
        throw new Error("推荐局的游戏、平台和21:00–23:00时间已定，请保留；其他玩法可另发普通队伍");
      }
      // Detect conflicting edits while content moderation was in flight.
      if (Number(latest.updatedAt || 0) !== Number(team.updatedAt || 0)) throw new Error("队伍信息已更新，请刷新后重试");
      const changedFields = ["startAt", "endAt", "platform", "server", "roomNo", "roomPwd"]
        .filter((key) => String(latest[key] || "") !== String(checked.value[key] || ""));
      await transaction.collection("teams").doc(teamId).update({
        data: {
          ...checked.value,
          ...(latest.weeklyId && (latest.gameName !== checked.value.gameName || latest.startAt !== checked.value.startAt) ? { weeklyId: "" } : {}),
          status: checked.value.capacity <= latest.memberCount ? "full" : "recruiting",
          updatedAt: nowMs(),
          ...(changedFields.length ? { changedFields, detailsChangedAt: nowMs() } : {}),
        },
      });
    }, "update");
  } catch (error) {
    if (isTransactionConflict(error)) return conflictFail();
    return fail(error.message || "保存失败，请重试");
  }
  return ok();
}

// 散局共用逻辑：标记取消并通知车上除操作者外的人。车头散局和管理端强制关闭都走这里。
async function dissolveTeam(team, teamId, actorOpenid, extra) {
  await db.collection("teams").doc(teamId).update({
    data: { status: "cancelled", ...(extra || {}) },
  });
  try {
    const memRes = await db.collection("members").where({ teamId }).get();
    const others = (memRes.data || [])
      .map((m) => memberUid(m))
      .filter((id) => id && id !== actorOpenid);
    await notifyMany(others, teamId, team, "这趟已经散了");
  } catch (e) {
    // 通知失败不影响散局
  }
}

async function cancelTeam(event, openid) {
  const teamId = event.teamId;
  const teamRes = await db.collection("teams").doc(teamId).get();
  const team = teamRes.data;
  if (!teamExists(team)) return fail("队伍不存在");
  if (!(await isTeamHost(team, openid, teamId))) {
    return fail("只有车头可以散了这趟");
  }
  if (team.status === "cancelled") return fail("已经散了");
  if (nowMs() >= teamEndAt(team)) return fail("已经结束，不用散");

  await dissolveTeam(team, teamId, openid);
  return ok();
}

// 管理端强制关闭：管理员可关任意进行中的队伍，不受车头身份限制。
async function adminCancelTeam(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const teamId = trim(event.teamId, 80);
  if (!teamId) return fail("缺少队伍");
  let team = null;
  try {
    team = (await db.collection("teams").doc(teamId).get()).data;
  } catch (e) {
    team = null;
  }
  if (!teamExists(team)) return fail("队伍不存在");
  if (team.status === "cancelled") return fail("已经散了");
  if (nowMs() >= teamEndAt(team)) return fail("已经结束，不用散");
  // 通知车上所有人（含车头），因为关闭动作来自管理端而非车头本人。
  await dissolveTeam(team, teamId, "", {
    cancelledBy: "admin",
    cancelledAt: nowMs(),
  });
  return ok();
}

// 管理端用户列表：默认按昵称/OpenID 搜，可只看已封禁。聚合每人的发车数与上车数。
async function adminUsers(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const keyword = trim(event.keyword, 40).toLowerCase();
  const bannedOnly = !!event.bannedOnly;
  const [users, teams, members, organizerIds] = await Promise.all([
    fetchRecent("users", 1000),
    fetchRecent("teams", 1000),
    fetchRecent("members", 1000),
    organizerIdSet(),
  ]);
  const envOrganizers = new Set(organizerOpenids());
  const hostCount = {};
  teams.forEach((t) => {
    const uid = hostUid(t);
    if (uid) hostCount[uid] = (hostCount[uid] || 0) + 1;
  });
  const joinCount = {};
  members.forEach((m) => {
    const uid = memberUid(m);
    if (uid) joinCount[uid] = (joinCount[uid] || 0) + 1;
  });
  const list = users
    .map((u) => ({
      _id: u._id,
      openid: u._id,
      ...publicProfile(u, {}),
      nickName: u.nickName || "未填写昵称",
      profileReady: !!u.nickName,
      banned: !!u.banned,
      banReason: u.banReason || "",
      bannedAt: u.bannedAt || 0,
      hosted: hostCount[u._id] || 0,
      joined: joinCount[u._id] || 0,
      isOrganizer: organizerIds.has(u._id),
      envOrganizer: envOrganizers.has(u._id),
      updatedAt: u.updatedAt || 0,
    }))
    .filter((u) => !bannedOnly || u.banned)
    .filter(
      (u) =>
        !keyword ||
        u.nickName.toLowerCase().includes(keyword) ||
        u.openid.toLowerCase().includes(keyword)
    )
    .sort((a, b) => {
      if (a.banned !== b.banned) return a.banned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  const page = list.slice(0, 200);
  const avatars = await toTempAvatarUrls(page.map(user => user.avatarUrl));
  return ok({ list: page.map(user => ({ ...user, avatarUrl: withTempAvatar(avatars, user.avatarUrl) })), total: users.length });
}

// 封禁 / 解封。封禁只影响写操作，浏览仍然可用，避免彻底锁死账号。
async function adminSetBan(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const target = trim(event.userId, 60) || trim(event.targetOpenid, 60);
  if (!target) return fail("缺少用户");
  if (target === openid) return fail("不能封禁自己");
  if (adminOpenids().includes(target)) return fail("不能封禁管理员");
  const banned = !!event.banned;
  const reason = trim(event.reason, 100);
  let existed = null;
  try {
    existed = (await db.collection("users").doc(target).get()).data;
  } catch (e) {
    existed = null;
  }
  if (!existed) {
    const found = await getUser(target);
    if (!found) return fail("用户不存在");
    existed = found;
  }
  await db.collection("users").doc(target).update({
    data: {
      banned,
      banReason: banned ? reason : "",
      bannedAt: banned ? nowMs() : 0,
      updatedAt: nowMs(),
    },
  });
  if (banned) {
    try {
      await db.collection("organizers").doc(target).remove();
    } catch (e) {
      // 本来就不是组局员
    }
  }
  return ok({ banned });
}

// 组局员按昵称搜人，只回展示字段。必须带关键字，避免把全站用户名单发出去。
async function searchProxyUsers(event, openid) {
  if (!(await canProxyCreate(openid))) return fail("没有代开权限");
  const keyword = trim(event.keyword, 32);
  if (!keyword) return ok({ list: [] });
  const key = keyword.toLowerCase();
  const users = await fetchRecent("users", 1000);
  const matched = users
    .filter((u) => {
      if (!u || u.banned || !u.nickName) return false;
      if ((u._id || u._openid) === openid) return false;
      return String(u.nickName).toLowerCase().includes(key);
    })
    .slice(0, 20);
  const avatarMap = await toTempAvatarUrls(matched.map((u) => u.avatarUrl));
  return ok({
    list: matched.map((u) => ({
      userId: u._id,
      nickName: u.nickName,
      avatarUrl: withTempAvatar(avatarMap, u.avatarUrl || ""),
      avatarBase64: safeAvatarBase64(u.avatarBase64),
    })),
  });
}

// 仅全站管理员可授予 / 取消组局员。环境变量里的名单不能在这里改。
async function adminSetOrganizer(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const target = trim(event.userId, 60);
  if (!target) return fail("缺少用户");
  if (organizerOpenids().includes(target)) {
    return fail("环境变量里的组局员不能在这里改");
  }
  const enabled = !!event.enabled;
  const existed = await getUser(target);
  if (!existed) return fail("用户不存在");
  if (enabled) {
    if (existed.banned) return fail("封禁用户不能设为组局员");
    if (!existed.nickName) return fail("对方还没设置昵称");
    await db.collection("organizers").doc(target).set({
      data: {
        openid: target,
        nickName: existed.nickName,
        createdAt: nowMs(),
        createdBy: openid,
      },
    });
  } else {
    try {
      await db.collection("organizers").doc(target).remove();
    } catch (e) {
      // 已经不是组局员
    }
  }
  return ok({ enabled });
}

// 管理端组队列表：只列进行中的，供管理员定位并强制关闭。
async function adminTeams(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const now = nowMs();
  const teams = await fetchRecent("teams", 1000);
  const filterStatus = event.status === "recruiting" ? "recruiting" : "";
  const list = teams
    .filter((t) => isOngoing(t, now) && (!filterStatus || resolveStatus(t, now) === filterStatus))
    .map((t) => ({
      _id: t._id,
      gameName: t.gameName || "未命名",
      hostNickName: t.hostNickName || "车头",
      memberCount: t.memberCount || 0,
      capacity: t.capacity || 0,
      displayStatus: resolveStatus(t, now),
      started: Number(t.startAt || 0) > 0 && now >= Number(t.startAt),
      startAt: t.startAt || 0,
      endAt: teamEndAt(t),
      platform: t.platform || "",
      createdAt: t.createdAt || 0,
    }))
    .sort((a, b) => {
      if (a.started !== b.started) return a.started ? 1 : -1;
      const ar = a.displayStatus === "recruiting" ? 0 : 1;
      const br = b.displayStatus === "recruiting" ? 0 : 1;
      if (ar !== br) return ar - br;
      return a.endAt - b.endAt;
    });
  return ok({ list: list.slice(0, 200) });
}

async function joinTeam(event, openid) {
  const user = await requireProfile(openid);
  const teamId = event.teamId;
  if (!teamId) return fail("缺少队伍");
  const limited = await rateLimitExceeded(openid, "joinTeam");
  if (limited) return fail(limited);
  try {
    const peek = await db.collection("teams").doc(teamId).get();
    if (peek.data && (await isTeamHost(peek.data, openid, teamId))) {
      return fail("你已经是车头，不用再上车");
    }
  } catch (e) {
    // 事务里会再校验
  }

  try {
    await runTransactionWithRetry(async (transaction) => {
      const teamRes = await transaction.collection("teams").doc(teamId).get();
      const team = teamRes.data;
      if (!teamExists(team)) throw new Error("队伍不存在");
      if (team.status === "cancelled") throw new Error("这趟已经散了");
      if (nowMs() >= teamEndAt(team)) throw new Error("已经结束，不能上车");
      if (team.pendingHost) throw new Error("请先接手推荐局并完成发车");
      if (hostUid(team) === openid) {
        throw new Error("你已经是车头，不用再上车");
      }
      // 事务内只支持单记录操作（官方不支持 where）；查重走非事务连接，
      // runTransactionWithRetry 重跑整个回调时会重新查到其他事务刚提交的成员。
      const exist = await db.collection("members").where({ teamId }).get();
      if (exist.data.some((m) => memberUid(m) === openid)) {
        throw new Error("你已经在车上了");
      }
      if (team.memberCount >= team.capacity) throw new Error("人已经满了");

      const nextCount = team.memberCount + 1;
      await transaction.collection("members").add({
        data: {
          teamId,
          openid,
          role: "member",
          nickName: user.nickName,
          avatarUrl: user.avatarUrl || "",
          joinedAt: nowMs(),
        },
      });
      const nextStatus = nextCount >= team.capacity ? "full" : "recruiting";
      await transaction.collection("teams").doc(teamId).update({
        data: {
          memberCount: nextCount,
          status: nextStatus,
        },
      });
    }, "join");
  } catch (e) {
    if (isTransactionConflict(e)) return conflictFail();
    return fail(e.message || "上车失败");
  }
  // 不再发送「有人上车 / 人齐了」：一次性订阅每局只保证一条，额度留给开打提醒。
  await recordAction(openid, "joinTeam");
  try { await recordTeamEvent(teamId, openid, "join"); } catch (e) { /* Analytics never block joining. */ }
  return ok();
}

async function leaveTeam(event, openid) {
  const teamId = event.teamId;
  try {
    const peek = await db.collection("teams").doc(teamId).get();
    if (peek.data && (await isTeamHost(peek.data, openid, teamId))) {
      return fail("车头不能下车，请散了这趟");
    }
  } catch (e) {
    // 事务里会再校验
  }
  try {
    await runTransactionWithRetry(async (transaction) => {
      const teamRes = await transaction.collection("teams").doc(teamId).get();
      const team = teamRes.data;
      if (!teamExists(team)) throw new Error("队伍不存在");
      if (hostUid(team) === openid) {
        throw new Error("车头不能下车，请散了这趟");
      }
      if (team.status === "cancelled") throw new Error("这趟已经散了");
      if (!isOngoing(team, nowMs())) throw new Error("队伍已结束");

      // 同 joinTeam：事务内不支持 where，用非事务连接找自己的成员记录。
      const mem = await db.collection("members").where({ teamId }).get();
      const mineList = mem.data.filter((m) => memberUid(m) === openid);
      if (!mineList.length) throw new Error("你不在这趟车上");

      for (let i = 0; i < mineList.length; i += 1) {
        await transaction.collection("members").doc(mineList[i]._id).remove();
      }
      const nextCount = Math.max(1, team.memberCount - mineList.length);
      await transaction.collection("teams").doc(teamId).update({
        data: {
          memberCount: nextCount,
          status: nextCount >= team.capacity ? "full" : "recruiting",
        },
      });
    }, "leave");
  } catch (e) {
    if (isTransactionConflict(e)) return conflictFail();
    return fail(e.message || "下车失败");
  }
  return ok();
}

async function backfillMemberOpenid(members, team) {
  const jobs = (members || [])
    .filter((m) => m && m._id && !m.openid)
    .map((m) => {
      const uid =
        memberUid(m) ||
        (team &&
        m.role === "host"
          ? hostUid(team)
          : "");
      if (!uid) return null;
      return db.collection("members").doc(m._id).update({
        data: { openid: uid },
      });
    })
    .filter(Boolean);
  if (jobs.length) await Promise.all(jobs);
}

async function dedupeTeamMembers(teamId, team, list) {
  const data = list || [];
  const groups = {};
  data.forEach((m) => {
    const key = memberKey(m, team);
    if (!groups[key]) groups[key] = [];
    groups[key].push(m);
  });
  const toDelete = [];
  const kept = [];
  Object.keys(groups).forEach((key) => {
    const listGroup = groups[key].slice().sort((a, b) => {
      if (a.role === "host") return -1;
      if (b.role === "host") return 1;
      return (a.joinedAt || 0) - (b.joinedAt || 0);
    });
    kept.push(listGroup[0]);
    toDelete.push(...listGroup.slice(1));
  });
  if (toDelete.length) {
    await Promise.all(
      toDelete.map((m) => db.collection("members").doc(m._id).remove())
    );
    const left = kept.length;
    const nextStatus =
      team.status === "cancelled"
        ? "cancelled"
        : left >= team.capacity
        ? "full"
        : "recruiting";
    await db.collection("teams").doc(teamId).update({
      data: {
        memberCount: left,
        status: nextStatus,
      },
    });
  }
  const needBackfill = kept.some((m) => m && m._id && !m.openid);
  if (needBackfill) await backfillMemberOpenid(kept, team);
  return { repaired: toDelete.length > 0, kept };
}

// One deterministic record per actor and team. Set the desired value so retries are idempotent.
const REACTION_IDS = ["like", "fire", "laugh", "love", "watch", "game", "dislike", "busy", "time", "next"];
const REACTION_GROUPS = Object.fromEntries(["like", "dislike", "love", "busy", "time", "next"].map(id => [id, REACTION_IDS]));
function selectedReactions(own) {
  return [...new Set((Array.isArray(own?.reactions) ? own.reactions : own?.reaction ? [own.reaction] : []).filter(id => REACTION_IDS.includes(id)))];
}
function reactionSummary(team, own) {
  const selected = selectedReactions(own).slice(-1);
  return { counts: reactionCounts(team), selected, mine: selected[selected.length - 1] || "" };
}
function reactionDocId(teamId, openid) {
  return require("node:crypto").createHash("sha256").update(JSON.stringify([teamId, openid])).digest("hex");
}
function reactionCounts(team) {
  const counts = {};
  for (const id of REACTION_IDS) {
    const n = Number(team && team.reactionCounts && team.reactionCounts[id]);
    counts[id] = Number.isSafeInteger(n) && n >= 0 ? n : 0;
  }
  return counts;
}
async function optionalReaction(ref) {
  try {
    return (await ref.get()).data || null;
  } catch (e) {
    if (/not exist|not found|不存在/i.test(String(e && (e.errMsg || e.message)))) return null;
    throw e;
  }
}
async function readReactionSummary(teamId, openid) {
  return db.runTransaction(async (tx) => {
    const team = (await tx.collection("teams").doc(teamId).get()).data;
    const mine = await optionalReaction(tx.collection("team_reactions").doc(reactionDocId(teamId, openid)));
    return reactionSummary(team, mine);
  });
}
async function setReaction(event, openid) {
  await requireNotBanned(openid);
  const teamId = trim(event.teamId, 80);
  const reaction = event.reaction;
  if (!teamId) return fail("缺少队伍");
  if (reaction !== "" && !REACTION_IDS.includes(reaction)) return fail("不支持的表情");
  if (event.enabled !== undefined && (typeof event.enabled !== "boolean" || !REACTION_GROUPS[reaction])) return fail("不支持的表情操作");
  const limited = await rateLimitExceeded(openid, "setReaction");
  if (limited) return fail(limited);
  let result;
  try {
    result = await runTransactionWithRetry(async (tx) => {
      const teamRef = tx.collection("teams").doc(teamId);
      let team;
      try { team = (await teamRef.get()).data; } catch (e) {
        if (/not exist|not found|不存在/i.test(String(e && (e.errMsg || e.message)))) return fail("队伍不存在");
        throw e;
      }
      if (!teamExists(team)) return fail("队伍不存在");
      const ownRef = tx.collection("team_reactions").doc(reactionDocId(teamId, openid));
      const own = await optionalReaction(ownRef);
      const previous = selectedReactions(own);
      // Every actor selects one reaction. A write also reconciles older multi-reaction records.
      const next = event.enabled === undefined ? (reaction ? [reaction] : []) : event.enabled
        ? [reaction]
        : previous.filter(id => id !== reaction).slice(-1);
      const counts = reactionCounts(team);
      for (const id of REACTION_IDS) counts[id] = Math.max(0, counts[id] + Number(next.includes(id)) - Number(previous.includes(id)));
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        await teamRef.update({ data: { reactionCounts: counts } });
        if (next.length) await ownRef.set({ data: { teamId, reactions: next, reaction: next[next.length - 1], updatedAt: nowMs() } });
        else if (own) await ownRef.remove();
      }
      return ok({ reactions: { counts, selected: next, mine: next[next.length - 1] || "" } });
    }, "reaction");
  } catch (error) {
    if (isTransactionConflict(error)) return conflictFail();
    throw error;
  }
  if (result.ok) await recordAction(openid, "setReaction");
  return result;
}

async function getTeam(event, openid) {
  const teamId = trim(event.teamId, 80);
  if (!teamId || teamId === "undefined" || teamId === "null") return fail("缺少队伍");
  let team;
  try {
    const teamRes = await db.collection("teams").doc(teamId).get();
    team = teamRes.data;
  } catch (e) {
    const msg = String((e && (e.errMsg || e.message)) || "");
    if (/not exist|not found|不存在/i.test(msg)) return fail("队伍不存在");
    console.error("getTeam", msg || e);
    return fail("队伍读取失败");
  }
  if (!teamExists(team)) return fail("队伍不存在");

  let memList = (await db.collection("members").where({ teamId }).get()).data;
  const { repaired, kept } = await dedupeTeamMembers(teamId, team, memList);
  memList = kept;
  if (repaired) {
    const teamRes = await db.collection("teams").doc(teamId).get();
    team = teamRes.data;
  }

  const owner = await isTeamHost(team, openid, teamId, memList);
  const memberUids = memList.map(
    (m) => memberUid(m) || (m.role === "host" ? hostUid(team) : "")
  );
  const mine = memberUids.includes(openid);
  const role = owner ? "host" : mine ? "member" : null;

  const rawMembers = await Promise.all(
    memList
      .slice()
      .sort((a, b) => {
        if (a.role === "host") return -1;
        if (b.role === "host") return 1;
        return (a.joinedAt || 0) - (b.joinedAt || 0);
      })
      .map(async (m) => {
        const uid = memberUid(m) || (m.role === "host" ? hostUid(team) : "");
        const user = uid ? await getUser(uid) : null;
        // 不再下发成员 OpenID：没有踢人功能后，客户端不需要任何身份标识。
        return {
          _id: m._id,
          role: m.role,
          nickName: (user && user.nickName) || m.nickName || "玩家",
          avatar: (user && user.avatarUrl) || m.avatarUrl || "",
          avatarBase64: safeAvatarBase64(user && user.avatarBase64),
          joinedAt: m.joinedAt,
        };
      })
  );
  const avatarMap = await toTempAvatarUrls(rawMembers.map((m) => m.avatar));
  const members = rawMembers.map(({ avatar, ...rest }) => ({
    ...rest,
    avatarFileID: typeof avatar === "string" && avatar.startsWith("cloud://") ? avatar : "",
    avatarUrl: withTempAvatar(avatarMap, avatar),
  }));

  const displayStatus = resolveStatus(team, nowMs());
  const showPwd = owner || (!!mine && displayStatus !== "cancelled");

  return ok({
    team: stripSecret(team, showPwd),
    members,
    role,
    reactions: await readReactionSummary(teamId, openid),
  });
}

// Read in database-sized batches so filters, counts and sorting cover the whole collection.
// Stable _id ordering avoids the old single-get 100/1000-row truncation.
async function readAllRows(name, condition) {
  const all = [];
  const seen = new Set();
  for (let offset = 0; ; offset += 100) {
    const collection = db.collection(name);
    const query = condition ? collection.where(condition) : collection;
    const res = await query.orderBy("_id", "asc").skip(offset).limit(100).get();
    const rows = res.data || [];
    const fresh = rows.filter((row) => !seen.has(row._id));
    fresh.forEach((row) => seen.add(row._id));
    all.push(...fresh);
    if (rows.length < 100 || !fresh.length) return all;
  }
}
function searchText(value) {
  return String(value || "").normalize("NFKC").trim().toLowerCase();
}
function matchTeamSearch(team, query, now) {
  if (query.weeklyId && team.weeklyId !== query.weeklyId) return false;
  if (Array.isArray(query.groupIds) && query.groupIds.length &&
      !query.groupIds.some(id => Array.isArray(team.groupIds) && team.groupIds.includes(id))) return false;
  const keyword = searchText(query.keyword);
  if (keyword && ![team.gameName, team.server, team.rankReq, team.note]
    .some((value) => searchText(value).includes(keyword))) return false;
  const gameKey = (value) => searchText(value).replace(/\s+/g, "").replace(/[:：]/g, "");
  const games = Array.isArray(query.gameNames) ? query.gameNames.slice(0, 30).map(gameKey) : [];
  if (games.length && !games.includes(gameKey(team.gameName))) return false;
  if (query.gameName && searchText(query.gameName) !== searchText(team.gameName)) return false;
  if (query.platform && query.platform !== team.platform) return false;
  if (query.server && !searchText(team.server).includes(searchText(query.server))) return false;
  if (query.voice && query.voice !== (team.voice === "Discord" ? "KOOK" : team.voice)) return false;
  if (query.availableOnly && (resolveStatus(team, now) !== "recruiting" || team.memberCount >= team.capacity)) return false;
  if (query.time === "now" && Number(team.startAt) > now) return false;
  if (query.time === "soon" && (Number(team.startAt) < now || Number(team.startAt) > now + 3600000)) return false;
  if (query.time === "today" && dayKey(team.startAt) !== dayKey(now)) return false;
  return true;
}
// Keep weights aligned with the optional local sorter in apps/miniapp/src/utils/lobby.ts.
function teamHeat(team) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const reactions = reactionCounts(team);
  return count(team.viewCount) + 3 * (reactions.like + reactions.love - reactions.dislike) + reactions.next;
}
async function listTeams(event = {}, openid) {
  try { await fixedTeamsService().generate(); }
  catch (error) { console.error("fixed car recovery failed", error.message); }
  const { groups } = await groupsService.read();
  if (event.groupIds !== undefined && (!Array.isArray(event.groupIds) || event.groupIds.length > 200 ||
    event.groupIds.some(id => typeof id !== "string" || !groups.some(group => group.value === id))))
    return fail("群组筛选格式不正确");
  const now = nowMs();
  const limit = clampInt(event.limit, LOBBY_PAGE_DEFAULT, 1, LOBBY_PAGE_MAX);
  const offset = clampInt(event.offset, 0, 0, 100000);
  const activeCondition = _.or([
    { endAt: _.gt(now) },
    { endAt: _.exists(false), expireAt: _.gt(now) },
    { endAt: _.exists(false), expireAt: _.exists(false), startAt: _.gt(now) },
  ]);
  const active = (await readAllRows("teams", activeCondition)).filter((team) => isOngoing(team, now));
  const gameCounts = new Map();
  active.forEach((team) => { if (team.gameName) gameCounts.set(team.gameName, (gameCounts.get(team.gameName) || 0) + 1); });
  const filtered = active.filter((team) => matchTeamSearch(team, event, now));
  filtered.sort((a, b) => {
    if (event.sortMode === "hot") {
      return teamHeat(b) - teamHeat(a) || Number(b.createdAt || 0) - Number(a.createdAt || 0) || String(a._id).localeCompare(String(b._id));
    }
    const available = (t) => resolveStatus(t, now) === "recruiting" && t.memberCount < t.capacity;
    if (available(a) !== available(b)) return available(a) ? -1 : 1;
    if (event.sortMode === "start" && a.startAt !== b.startAt) return a.startAt - b.startAt;
    return Number(b.createdAt || 0) - Number(a.createdAt || 0) || String(a._id).localeCompare(String(b._id));
  });
  const mems = openid ? await findMembersByOpenid(openid) : [];
  const roleByTeam = {};
  mems.forEach((m) => {
    if (m.role === "host" || !roleByTeam[m.teamId]) roleByTeam[m.teamId] = m.role;
  });
  const page = filtered.slice(offset, offset + limit);
  const avatarUrls = await toTempAvatarUrls(page.map((team) => team.hostAvatarUrl));
  const list = (await decorateTeamCards(page, openid)).map((team) => {
    const row = stripSecret(team, false);
    row.hostAvatarUrl = withTempAvatar(avatarUrls, team.hostAvatarUrl);
    const role = roleByTeam[team._id];
    if (role === "host" || (openid && hostUid(team) === openid)) row.mark = "我发起的";
    else if (role) row.mark = "已加入";
    return row;
  });
  return ok({ list, total: filtered.length, nextOffset: offset + list.length,
    hasMore: offset + list.length < filtered.length,
    games: [...gameCounts.keys()].sort((a, b) => gameCounts.get(b) - gameCounts.get(a) || a.localeCompare(b)),
  });
}

async function getUserRankings() {
  const [teams, members, events, users] = await Promise.all([readAllRows("teams"), readAllRows("members"), readAllRows("team_events"), readAllRows("users")]);
  const rankings = require("./lib/user-rankings").buildUserRankings({ teams, members, events, users });
  const avatars = await toTempAvatarUrls([...rankings.hosted, ...rankings.joined].map(row => row.avatarUrl));
  for (const rows of [rankings.hosted, rankings.joined]) for (const row of rows) row.avatarUrl = withTempAvatar(avatars, row.avatarUrl);
  return ok({ ...rankings, generatedAt: nowMs() });
}

// Daily unique user/team events, not page-load counts or proof of entering the actual game.
async function recordTeamEvent(teamId, openid, kind) {
  const id = require("node:crypto").createHash("sha256").update(`${dayKey(nowMs())}:${teamId}:${openid}:${kind}`).digest("hex");
  await db.collection("team_events").doc(id).set({ data: { teamId, openid, kind, createdAt: nowMs() } });
}
// Count every detail entry or share launch, including repeat users.
async function incrementTeamCounter(teamId, field) {
  return runTransactionWithRetry(async tx => {
    const teamRef = tx.collection("teams").doc(teamId);
    const team = (await teamRef.get()).data;
    if (!teamExists(team)) throw new Error("队伍不存在");
    const current = Number(team[field]);
    const count = (Number.isSafeInteger(current) && current >= 0 ? current : 0) + 1;
    await teamRef.update({ data: { [field]: count } });
    return count;
  }, field);
}
async function trackTeamEvent(event, openid) {
  await requireNotBanned(openid);
  const limited = await rateLimitExceeded(openid, "trackTeamEvent");
  if (limited) return fail(limited);
  if (!["detail_view", "share_view", "share_intent", "copy_room"].includes(event.kind)) return fail("无效事件");
  const teamId = trim(event.teamId, 80);
  if (!teamId) return fail("缺少队伍");
  const team = (await db.collection("teams").doc(teamId).get()).data;
  if (!teamExists(team)) return fail("队伍不存在");
  await recordTeamEvent(teamId, openid, event.kind);
  if (["detail_view", "share_view"].includes(event.kind)) await incrementTeamCounter(teamId, "viewCount");
  const shareCount = event.kind === "share_intent" ? await incrementTeamCounter(teamId, "shareCount") : undefined;
  await recordAction(openid, "trackTeamEvent");
  return shareCount === undefined ? ok() : ok({ shareCount });
}

async function myTeams(openid) {
  const mems = await findMembersByOpenid(openid);
  if (!mems.length) {
    return ok({ hosted: [], joined: [] });
  }
  const ids = mems.map((m) => m.teamId);
  const teamList = await getTeamsByIds(ids);
  const teamMap = {};
  (await decorateTeamCards(teamList, openid)).forEach((t) => {
    teamMap[t._id] = stripSecret(t, false);
  });
  const hosted = [];
  const joined = [];
  mems
    .slice()
    .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0))
    .forEach((m) => {
    const team = teamMap[m.teamId];
    if (!team) return;
    if (m.role === "host") hosted.push(team);
    else joined.push(team);
  });
  return ok({ hosted, joined });
}

function readEnv(name) {
  try {
    return String((process.env || {})[name] || "");
  } catch (e) {
    return "";
  }
}

function loadMailSecrets() {
  let local = {};
  try {
    const loaded = require("./mail.local");
    if (loaded && typeof loaded === "object" && !loaded.database) local = loaded;
  } catch (e) {
    // 没有本地密钥文件就只用环境变量
  }
  return {
    to: (readEnv("FEEDBACK_TO") || local.FEEDBACK_TO || FEEDBACK_TO).trim(),
    host: (readEnv("SMTP_HOST") || local.SMTP_HOST || "smtp.qq.com").trim(),
    port: Number(readEnv("SMTP_PORT") || local.SMTP_PORT || 465),
    user: (readEnv("SMTP_USER") || local.SMTP_USER || FEEDBACK_TO).trim().toLowerCase(),
    pass: String(readEnv("SMTP_PASS") || local.SMTP_PASS || "").replace(/\s+/g, ""),
  };
}

function feedbackFilled(text) {
  const stripped = String(text || "")
    .replace(/【我遇到的情况】/g, "")
    .replace(/【我希望怎样】/g, "")
    .replace(/\s/g, "");
  return stripped.length >= 4;
}

function explainMailError(err) {
  const msg = String((err && (err.response || err.message)) || err || "");
  if (/535|authentication failed|Invalid login/i.test(msg)) {
    return "邮箱认证失败。SMTP_PASS 必须是 QQ 邮箱生成的授权码，不是登录密码。在 foxmail.com 设置里开启 SMTP 后重新上传云函数。";
  }
  if (/ETIMEDOUT|ECONNECTION|ESOCKET|timeout/i.test(msg)) {
    return "云函数连不上 QQ 发信服务器，请确认已上传 mail.local.js 并勾选云端安装依赖。";
  }
  return msg.slice(0, 120) || "发信失败";
}

function createMailTransport(nodemailer, mail) {
  return nodemailer.createTransport({
    host: mail.host,
    port: mail.port,
    secure: mail.port === 465,
    requireTLS: mail.port === 587,
    tls: { minVersion: "TLSv1.2" },
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 15000,
    auth: { user: mail.user, pass: mail.pass },
  });
}

async function sendFeedbackMail({ kind, page, content, nickName, version, envVersion }) {
  const mail = loadMailSecrets();
  if (!mail.pass || !mail.user || !mail.host) {
    return { status: "skipped", error: "未配置发信授权码。请在 mail.local.js 填写 QQ 邮箱授权码后重新上传云函数。" };
  }
  let nodemailer;
  try {
    nodemailer = require("nodemailer");
  } catch (e) {
    return { status: "skipped", error: "云函数未安装发信组件。请右键 team → 上传并部署：云端安装依赖。" };
  }
  if (!nodemailer || typeof nodemailer.createTransport !== "function") {
    return { status: "skipped", error: "云函数未安装发信组件。请右键 team → 上传并部署：云端安装依赖。" };
  }
  const lines = [
    `类型：${kind}`,
    `页面：${page}`,
    `版本：${version || "未知"}${envVersion ? ` · ${envVersion}` : ""}`,
    `昵称：${nickName || "未填写"}`,
    "",
    content,
  ];
  try {
    await createMailTransport(nodemailer, mail).sendMail({
      from: `"开黑星球反馈" <${mail.user}>`,
      to: mail.to,
      subject: `【开黑星球反馈】${kind} · ${nickName || "未命名用户"}`,
      text: lines.join("\n"),
    });
    return { status: "sent" };
  } catch (e) {
    console.error("feedback mail fail", (e && (e.code || e.message)) || e);
    return { status: "failed", error: explainMailError(e) };
  }
}

async function submitFeedback(event, openid) {
  await requireNotBanned(openid);
  const kind = FEEDBACK_KINDS.includes(event.kind) ? event.kind : "";
  const page = FEEDBACK_PAGES.includes(event.page) ? event.page : "";
  const content = trim(event.content, FEEDBACK_MAX);
  const version = trim(event.version, 20);
  const envVersion = trim(event.envVersion, 20);
  if (!kind) return fail("请选择反馈类型");
  if (!page) return fail("请选择发生页面");
  if (!feedbackFilled(content)) return fail("请把遇到的情况写具体一点");
  if (BAD.test(content)) return fail("内容包含不允许提交的信息");
  const textError = await textSafeError(openid, [content], "内容包含不允许提交的信息");
  if (textError) return fail(textError);
  const limited = await rateLimitExceeded(openid, "submitFeedback");
  if (limited) return fail(limited);

  try {
    const recent = await db
      .collection("feedback")
      .where({ _openid: openid })
      .limit(20)
      .get();
    const last = (recent.data || [])
      .slice()
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0];
    if (last && nowMs() - Number(last.createdAt || 0) < FEEDBACK_COOLDOWN_MS) {
      return fail("刚刚已经收到一封，请稍后再写");
    }
  } catch (e) {
    // 集合尚未建好时继续提交
  }

  const user = await getUser(openid);
  const payload = {
    openid,
    _openid: openid,
    kind,
    page,
    content,
    nickName: (user && user.nickName) || "",
    version,
    envVersion,
    createdAt: nowMs(),
    mailed: false,
    mailError: "",
  };
  let result = { status: "skipped", error: "未尝试发信" };
  try {
    result = await sendFeedbackMail({ ...payload, nickName: payload.nickName });
  } catch (e) {
    result = { status: "failed", error: explainMailError(e) };
  }
  payload.mailed = result.status === "sent";
  payload.mailError = result.error || "";
  await db.collection("feedback").add({ data: payload });
  await recordAction(openid, "submitFeedback");
  return ok({ mailed: payload.mailed, mailError: payload.mailError });
}

// 用户报错：记录页面、现象、错误信息与版本，供管理端排查。同样过内容安全检测与限流。
async function submitBug(event, openid) {
  await requireNotBanned(openid);
  const page = FEEDBACK_PAGES.includes(event.page) ? event.page : "";
  const content = trim(event.content, BUG_MAX);
  const errorMsg = trim(event.errorMsg, BUG_ERR_MAX);
  const systemInfo = trim(event.systemInfo, 200);
  const version = trim(event.version, 20);
  const envVersion = trim(event.envVersion, 20);
  if (!page) return fail("请选择出问题的页面");
  // 前端预填了模板，剔除模板标题后再判断是否真的写了内容。
  const filled = content
    .replace(/【我做了什么】/g, "")
    .replace(/【出现了什么】/g, "")
    .replace(/\s/g, "");
  if (filled.length < 4) return fail("请简单说说发生了什么");
  if (BAD.test(`${content}${errorMsg}`)) return fail("内容包含不允许提交的信息");
  const textError = await textSafeError(
    openid,
    [content, errorMsg],
    "内容包含不允许提交的信息"
  );
  if (textError) return fail(textError);
  const limited = await rateLimitExceeded(openid, "submitBug");
  if (limited) return fail(limited);

  const user = await getUser(openid);
  await db.collection("reports").add({
    data: {
      openid,
      _openid: openid,
      kind: "bug",
      page,
      content,
      errorMsg,
      systemInfo,
      nickName: (user && user.nickName) || "",
      version,
      envVersion,
      status: "open",
      createdAt: nowMs(),
      handledAt: 0,
    },
  });
  await recordAction(openid, "submitBug");
  return ok();
}

// 举报：目前只支持举报队伍。校验目标存在、理由合法、24 小时内不重复举报同一目标。
async function submitReport(event, openid) {
  await requireNotBanned(openid);
  const targetType = event.targetType === "team" ? "team" : "";
  const targetId = trim(event.targetId, 60);
  const reason = REPORT_REASONS.includes(event.reason) ? event.reason : "";
  const content = trim(event.content, REPORT_MAX);
  const version = trim(event.version, 20);
  const envVersion = trim(event.envVersion, 20);
  if (!targetType || !targetId) return fail("缺少举报对象");
  if (!reason) return fail("请选择举报理由");
  if (BAD.test(content)) return fail("内容包含不允许提交的信息");

  let targetName = "";
  let hostOpenid = "";
  if (targetType === "team") {
    let team = null;
    try {
      team = (await db.collection("teams").doc(targetId).get()).data;
    } catch (e) {
      team = null;
    }
    if (!teamExists(team)) return fail("举报对象不存在或已结束");
    targetName = trim(team.gameName, 60);
    hostOpenid = hostUid(team);
  }

  const textError = await textSafeError(openid, [content], "内容包含不允许提交的信息");
  if (textError) return fail(textError);
  const limited = await rateLimitExceeded(openid, "submitReport");
  if (limited) return fail(limited);

  try {
    const mine = await db.collection("reports").where({ _openid: openid }).get();
    const dup = (mine.data || []).some(
      (r) =>
        r._openid === openid &&
        r.kind === "report" &&
        r.targetId === targetId &&
        nowMs() - Number(r.createdAt || 0) < REPORT_DUPLICATE_MS
    );
    if (dup) return fail("你已经举报过这趟了，我们会尽快处理");
  } catch (e) {
    // 集合尚未就绪时继续
  }

  const user = await getUser(openid);
  await db.collection("reports").add({
    data: {
      openid,
      _openid: openid,
      kind: "report",
      targetType,
      targetId,
      targetName,
      hostOpenid,
      reason,
      content,
      nickName: (user && user.nickName) || "",
      version,
      envVersion,
      status: "open",
      createdAt: nowMs(),
      handledAt: 0,
    },
  });
  await recordAction(openid, "submitReport");
  return ok();
}

// 管理端统计全部记录；事件仅读取近 7 天。读取失败会返回错误，不伪装成零。
async function adminOverview(openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const now = nowMs();
  const [teams, users, members, reports, feedback] = await Promise.all([
    readAllRows("teams"),
    readAllRows("users"),
    readAllRows("members"),
    readAllRows("reports"),
    readAllRows("feedback"),
  ]);

  const nameOf = (t) => (t && t.gameName ? String(t.gameName).trim() : "") || "未命名";
  const gameMap = {};
  teams.forEach((t) => {
    const name = nameOf(t);
    const row = gameMap[name] || (gameMap[name] = { gameName: name, teams: 0, active: 0, members: 0 });
    row.teams += 1;
    if (isOngoing(t, now)) row.active += 1;
  });
  const teamGame = {};
  teams.forEach((t) => {
    teamGame[t._id] = nameOf(t);
  });
  members.forEach((m) => {
    const name = teamGame[m.teamId];
    if (name && gameMap[name]) gameMap[name].members += 1;
  });
  const topGames = Object.values(gameMap)
    .map((g) => ({
      ...g,
      // 活跃度打分：进行中权重最高，其次总场次，再次乘客数。
      score: g.active * 3 + g.teams + Math.round(g.members / 2),
    }))
    .sort(
      (a, b) =>
        b.score - a.score || b.active - a.active || b.teams - a.teams
    )
    .slice(0, 10);

  const platformMap = {};
  teams.forEach((t) => {
    const p = t.platform || "未填";
    platformMap[p] = (platformMap[p] || 0) + 1;
  });
  const platforms = Object.entries(platformMap)
    .map(([platform, count]) => ({ platform, count }))
    .sort((a, b) => b.count - a.count);

  const trend = [];
  const dayMs = 24 * 60 * 60 * 1000;
  for (let i = 6; i >= 0; i -= 1) {
    const key = dayKey(now - i * dayMs);
    trend.push({
      date: key.slice(5),
      count: teams.filter((t) => dayKey(t.createdAt) === key).length,
    });
  }

  const recentTeams = teams.filter((t) => Number(t.createdAt) >= now - 7 * dayMs);
  const events = (await readAllRows("team_events", { createdAt: _.gte(now - 7 * dayMs) })).filter((e) => Number(e.createdAt) >= now - 7 * dayMs);
  const sharePairs = new Set(events.filter((e) => e.kind === "share_view").map((e) => `${e.teamId}:${e.openid}`));
  const joinedPairs = new Set(events.filter((e) => e.kind === "join").map((e) => `${e.teamId}:${e.openid}`));
  const stats = {
    funnel: {
      published: recentTeams.length,
      withMembers: recentTeams.filter((t) => t.memberCount > 1).length,
      full: recentTeams.filter((t) => t.memberCount >= t.capacity).length,
      shareVisitors: sharePairs.size,
      shareJoined: [...sharePairs].filter((key) => joinedPairs.has(key)).length,
      roomCopies: events.filter((e) => e.kind === "copy_room").length,
    },
    teams: {
      total: teams.length,
      active: teams.filter((t) => isOngoing(t, now)).length,
      recruiting: teams.filter((t) => resolveStatus(t, now) === "recruiting").length,
      full: teams.filter((t) => resolveStatus(t, now) === "full").length,
      cancelled: teams.filter((t) => t.status === "cancelled").length,
      expired: teams.filter((t) => resolveStatus(t, now) === "expired").length,
    },
    users: { total: users.length, profiled: users.filter((u) => u.nickName).length },
    members: { total: members.length },
    reports: {
      total: reports.length,
      open: reports.filter((r) => r.status !== "handled").length,
      bug: reports.filter((r) => r.kind === "bug").length,
      report: reports.filter((r) => r.kind === "report").length,
    },
    feedback: {
      total: feedback.length,
      open: feedback.filter((f) => f.status !== "handled").length,
    },
    topGames,
    platforms,
    trend,
    generatedAt: now,
  };
  return ok({ stats });
}

// 管理端统一用昵称指人：提交人昵称取 users 集合里的最新值，举报里的车头也换算成昵称。
async function nickNameMap() {
  const users = await fetchRecent("users", 1000);
  const map = {};
  (users || []).forEach((u) => {
    if (u && u._id && u.nickName) map[u._id] = u.nickName;
  });
  return map;
}

async function adminReports(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const kind = event.kind === "bug" ? "bug" : event.kind === "report" ? "report" : "";
  let list = await fetchRecent("reports", 500);
  if (kind) list = list.filter((r) => r.kind === kind);
  if (event.status === "open") list = list.filter((r) => r.status !== "handled");
  list.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const names = await nickNameMap();
  list = list.map((r) => ({
    ...r,
    nickName: names[r.openid] || r.nickName || "",
    hostNickName: names[r.hostOpenid] || "",
  }));
  return ok({ list: list.slice(0, 200) });
}

async function adminHandleReport(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const id = trim(event.reportId, 80);
  if (!id) return fail("缺少记录");
  const status = event.status === "open" ? "open" : "handled";
  try {
    const doc = (await db.collection("reports").doc(id).get()).data;
    if (!doc) return fail("记录不存在");
    await db.collection("reports").doc(id).update({
      data: { status, handledAt: status === "handled" ? nowMs() : 0 },
    });
  } catch (e) {
    return fail("记录不存在");
  }
  return ok({ status });
}

async function adminFeedback(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  let list = await fetchRecent("feedback", 500);
  if (event.status === "open") list = list.filter((f) => f.status !== "handled");
  list.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const names = await nickNameMap();
  list = list.map((f) => ({
    ...f,
    nickName: names[f.openid] || f.nickName || "",
  }));
  return ok({ list: list.slice(0, 200) });
}

async function adminHandleFeedback(event, openid) {
  const denied = await adminGuard(openid);
  if (denied) return denied;
  const id = trim(event.feedbackId, 80);
  if (!id) return fail("缺少记录");
  const status = event.status === "open" ? "open" : "handled";
  try {
    const doc = (await db.collection("feedback").doc(id).get()).data;
    if (!doc) return fail("记录不存在");
    await db.collection("feedback").doc(id).update({
      data: { status, handledAt: status === "handled" ? nowMs() : 0 },
    });
  } catch (e) {
    return fail("记录不存在");
  }
  return ok({ status });
}

function fixedTeamsService() {
  return require("./lib/fixed-teams").createFixedTeams(db, {
    now: nowMs,
    readPlans: () => readAllRows("fixed_team_plans", { enabled: true }),
    requireHost: requireProfile,
  });
}
async function adminFixedTeams(event, openid, { self = false } = {}) {
  if (!self) {
    const denied = await adminGuard(openid);
    if (denied) return denied;
  }
  const service = fixedTeamsService();
  async function generateFor(id) {
    // A generation failure after saving must not look like a failed plan write.
    try { return await service.generate(id); }
    catch (error) { return [{ id, message: error.message }]; }
  }
  if (event.type === (self ? "saveMyFixedTeam" : "adminSaveFixedTeam")) {
    if (self) {
      await requireProfile(openid);
      const limited = await rateLimitExceeded(openid, "createTeam");
      if (limited) return fail(limited);
    }
    const plan = require("./lib/fixed-teams").validatePlan(
      self
        ? { ...event.plan, hostOpenid: openid, enabled: true, platform: event.plan?.platform || "Steam", voice: "不限" }
        : event.plan
    );
    const textError = await textSafeError(openid, [plan.gameName], "游戏名称未通过安全检测，请修改或稍后重试", true);
    if (textError) return fail(textError);
    await service.save(plan, openid, { self });
    if (self) await recordAction(openid, "createTeam");
    return ok({ generationErrors: await generateFor(plan.id) });
  }
  if (event.type === (self ? "setMyFixedTeamEnabled" : "adminSetFixedTeamEnabled")) {
    if (self && event.enabled === true) await requireProfile(openid);
    await service.setEnabled(event.id, event.enabled, openid, { self });
    return ok({ generationErrors: event.enabled ? await generateFor(event.id) : [] });
  }
  const rows = await readAllRows("fixed_team_plans", self ? { hostOpenid: openid } : undefined);
  const list = rows.map(({ _id, updatedBy, ownerOpenid, hostOpenid, ...plan }) => ({
    ...plan,
    userCreated: Boolean(ownerOpenid),
    ...(!self ? { hostOpenid } : {}),
  }));
  return ok({ list });
}

exports.main = async (event) => {
  try {
    await ensureCollections();
    if (event && (event.TriggerName === "startRemind" || event.Type === "Timer")) {
      try { await fixedTeamsService().generate(); }
      catch (error) { console.error("fixed car timer failed", error.message); }
      try {
        await require("./lib/daily-play").createDailyPlay(db, {
          now: nowMs,
          history: () => readAllRows("teams"),
          votingEnabled: false,
        }).settle();
      } catch (error) { console.error("daily recommendation timer failed", error.message); }
      return await remindStartingTeams();
    }
    const openid = await getOpenid();
    switch (event.type) {
      case "saveProfile":
        return await saveProfile(event, openid);
      case "getPublicProfile":
        return await getPublicProfile(event);
      case "getProfile":
        return await getProfile(openid);
      case "createTeam":
        return await createTeam(event, openid);
      case "searchProxyUsers":
        return await searchProxyUsers(event, openid);
      case "updateTeam":
        return await updateTeam(event, openid);
      case "cancelTeam":
        return await cancelTeam(event, openid);
      case "joinTeam":
        return await joinTeam(event, openid);
      case "leaveTeam":
        return await leaveTeam(event, openid);
      case "setReaction":
        return await setReaction(event, openid);
      case "getTeam":
        return await getTeam(event, openid);
      case "listTeams":
        return await listTeams(event, openid);
      case "trackTeamEvent":
        return await trackTeamEvent(event, openid);
      case "myTeams":
        return await myTeams(openid);
      case "getUserRankings":
        return await getUserRankings();
      case "getDailyPlay":
      case "createPlayOption":
      case "votePlayOption":
      case "launchPlayOption":
      case "getWeeklyPlay":
      case "votePlay":
        return fail("此功能已下线，请到大厅查看队伍");
      case "submitFeedback":
        return await submitFeedback(event, openid);
      case "submitBug":
        return await submitBug(event, openid);
      case "submitReport":
        return await submitReport(event, openid);
      case "getGroupOptions":
        return ok(await groupsService.read());
      case "adminGroups":
      case "adminSaveGroup": {
        const denied = await adminGuard(openid);
        if (denied) return denied;
        if (event.type === "adminGroups") return ok(await groupsService.read());
        return ok(await groupsService.save(event.group, openid));
      }
      case "myFixedTeams":
      case "saveMyFixedTeam":
      case "setMyFixedTeamEnabled":
        return await adminFixedTeams(event, openid, { self: true });
      case "adminFixedTeams":
      case "adminSaveFixedTeam":
      case "adminSetFixedTeamEnabled":
        return await adminFixedTeams(event, openid);
      case "adminOverview":
        return await adminOverview(openid);
      case "adminReports":
        return await adminReports(event, openid);
      case "adminTeams":
        return await adminTeams(event, openid);
      case "adminUsers":
        return await adminUsers(event, openid);
      case "adminSetBan":
        return await adminSetBan(event, openid);
      case "adminSetOrganizer":
        return await adminSetOrganizer(event, openid);
      case "adminCancelTeam":
        return await adminCancelTeam(event, openid);
      case "adminHandleReport":
        return await adminHandleReport(event, openid);
      case "adminFeedback":
        return await adminFeedback(event, openid);
      case "adminHandleFeedback":
        return await adminHandleFeedback(event, openid);
      default:
        return fail("未知操作");
    }
  } catch (e) {
    if (e.code === "NEED_PROFILE" || e.code === "BANNED") {
      return { ok: false, errMsg: e.message, code: e.code };
    }
    return fail(e.message || "服务异常");
  }
};
