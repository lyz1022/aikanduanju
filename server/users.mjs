import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { fail } from "./errors.mjs";
import { isMature } from "./recommend-pool.mjs";

const DAY = 24 * 60 * 60 * 1000;
const TOKEN_TTL = 30 * DAY;
const USER_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{3,20}$/;
// 允许的播放倍速（与前端 RATES 保持一致），服务端只落库这几个合法值。
const RATES = [0.75, 1, 1.25, 1.5, 2, 3];

function hashPassword(pw, salt) {
  return scryptSync(String(pw), salt, 64).toString("hex");
}
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(String(b), "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}
function str(value, max = 200) {
  return String(value == null ? "" : value).slice(0, max);
}
function num(value, def = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : def;
}

export class UserStore {
  constructor(db) {
    this.db = db;
    // 头像独立保存。旧版 prefs 的倍速和更新时间、电视账号的头像都不随这项偏好变化。
    db.exec(`CREATE TABLE IF NOT EXISTS profile_avatars (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      avatar INTEGER NOT NULL CHECK(typeof(avatar)='integer' AND avatar BETWEEN 0 AND 29)
    ) WITHOUT ROWID`);
    // 只保留本账号这一条记录的分级及续播证据。旧表结构不变，删除原记录时附表同步清除。
    for (const table of ["history","favorites","follows"]) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${table}_display (
        user_id INTEGER NOT NULL, source TEXT NOT NULL, vod_id TEXT NOT NULL,
        adult INTEGER NOT NULL, episode_id TEXT NOT NULL DEFAULT '', stamp INTEGER NOT NULL,
        PRIMARY KEY (user_id,source,vod_id),
        FOREIGN KEY (user_id,source,vod_id) REFERENCES ${table}(user_id,source,vod_id) ON DELETE CASCADE
      ) WITHOUT ROWID`);
    }
    // 历史主表仍只保留最近一次。分集完成证据随该用户的此条历史删除。
    db.exec(`CREATE TABLE IF NOT EXISTS history_completed (
      user_id INTEGER NOT NULL,source TEXT NOT NULL,series TEXT NOT NULL,episode TEXT NOT NULL,local INTEGER NOT NULL,
      PRIMARY KEY(user_id,source,series,episode,local),
      FOREIGN KEY(user_id,source,series) REFERENCES history(user_id,source,vod_id) ON DELETE CASCADE
    ) WITHOUT ROWID`);
    try { this.db.prepare("DELETE FROM auth_tokens WHERE expires_at < ?").run(Date.now()); } catch { /* 清理过期令牌失败不影响启动 */ }
  }

  // ---- 账号 ----
  register(username, pw) {
    const user = this.createUser(username, pw);
    return { token: this.issueToken(user.id), user };
  }

  // 管理员创建成员时不代其登录，也不在后台生成可用于该成员的凭据。
  createUser(username, pw) {
    const name = String(username || "").trim();
    const pass = String(pw || "");
    if (!USER_RE.test(name)) throw fail("BAD_INPUT", "用户名需为 3–20 位中文、字母、数字或下划线");
    if (pass.length < 6 || pass.length > 64) throw fail("BAD_INPUT", "密码长度需为 6–64 位");
    const exists = this.db.prepare("SELECT id FROM users WHERE username = ?").get(name);
    if (exists) throw fail("USER_EXISTS", "用户名已被占用");
    const salt = randomBytes(16).toString("hex");
    const now = Date.now();
    let info;
    try {
      info = this.db
        .prepare("INSERT INTO users (username, phash, salt, created_at) VALUES (?, ?, ?, ?)")
        .run(name, hashPassword(pass, salt), salt, now);
    } catch (error) {
      // 并发注册同名用户时，唯一约束会把竞态暴露到这里，统一转成 409。
      if (/unique constraint failed:\s*users\.username/i.test(String((error && error.message) || error)))
        throw fail("USER_EXISTS", "用户名已被占用");
      throw error;
    }
    return { id: Number(info.lastInsertRowid), username: name };
  }

  verifyPassword(userId, pw) {
    if (typeof pw !== "string" || pw.length > 64) return false;
    const row = this.db.prepare("SELECT phash, salt FROM users WHERE id = ?").get(userId);
    return !!row && safeEqualHex(row.phash, hashPassword(pw, row.salt));
  }

  // 仅供账号服务在核验调用方之后使用。即使会话撤销失败也不会单独提交口令。
  resetPassword(userId, pw) {
    if (typeof pw !== "string" || pw.length < 6 || pw.length > 64)
      throw fail("BAD_INPUT", "密码长度需为 6–64 位");
    const salt = randomBytes(16).toString("hex");
    this.db.exec("SAVEPOINT reset_password");
    try {
      const row = this.db.prepare("UPDATE users SET phash = ?, salt = ? WHERE id = ?")
        .run(hashPassword(pw, salt), salt, userId);
      if (row.changes !== 1) throw fail("NOT_FOUND", "账号不存在");
      this.db.prepare("DELETE FROM auth_tokens WHERE user_id = ?").run(userId);
      this.db.exec("RELEASE reset_password");
    } catch (error) {
      this.db.exec("ROLLBACK TO reset_password; RELEASE reset_password");
      throw error;
    }
  }

  login(username, pw) {
    const name = String(username || "").trim();
    const row = this.db.prepare("SELECT id, username, phash, salt FROM users WHERE username = ?").get(name);
    if (!row) {
      // 用户不存在时也做一次等价开销的哈希，避免通过响应时间枚举用户名。
      hashPassword(String(pw || ""), "0".repeat(32));
      throw fail("UNAUTHORIZED", "用户名或密码错误");
    }
    if (!safeEqualHex(row.phash, hashPassword(String(pw || ""), row.salt)))
      throw fail("UNAUTHORIZED", "用户名或密码错误");
    const user = { id: Number(row.id), username: row.username };
    return { token: this.issueToken(user.id), user };
  }

  issueToken(userId) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare("INSERT INTO auth_tokens (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(token, userId, now, now + TOKEN_TTL);
    return token;
  }

  auth(token) {
    const t = String(token || "").trim();
    if (!t) return null;
    const row = this.db
      .prepare("SELECT u.id, u.username, t.expires_at FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?")
      .get(t);
    if (!row) return null;
    if (Number(row.expires_at) < Date.now()) {
      this.db.prepare("DELETE FROM auth_tokens WHERE token = ?").run(t);
      return null;
    }
    return { id: Number(row.id), username: row.username, token: t };
  }

  logout(token) {
    const t = String(token || "").trim();
    if (t) this.db.prepare("DELETE FROM auth_tokens WHERE token = ?").run(t);
    return { ok: true };
  }

  // 自助删除账号（issue #35）：先校验当前密码，再删除 users 行。
  // auth_tokens/history/favorites/follows/prefs 都是 ON DELETE CASCADE，openDb 已开启 foreign_keys，
  // 一次删除会同时清掉该账号的全部服务端数据，其它账号不受影响。
  deleteAccount(userId, pw) {
    const row = this.db.prepare("SELECT phash, salt FROM users WHERE id = ?").get(userId);
    if (!row) throw fail("UNAUTHORIZED", "请先登录");
    if (!safeEqualHex(row.phash, hashPassword(String(pw || ""), row.salt)))
      throw fail("UNAUTHORIZED", "密码不正确");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 事务已经结束 */ }
      throw error;
    }
    return { ok: true };
  }

  // ---- 观看历史 ----
  // 两次写入在同一保存点完成，过期的历史更新也不能改掉稳定 ID。
  #writeDisplay(table, userId, item, stamp, write) {
    const episodeId=table==="history" && typeof item.episodeId==="string" &&
      /^[\w.:-]{1,160}$/.test(item.episodeId) ? item.episodeId : "";
    this.db.exec("SAVEPOINT user_display");
    try {
      if (write().changes) {
        this.db.prepare(`INSERT INTO ${table}_display(user_id,source,vod_id,adult,episode_id,stamp) VALUES(?,?,?,?,?,?)
          ON CONFLICT(user_id,source,vod_id) DO UPDATE SET adult=max(adult,excluded.adult),
          episode_id=excluded.episode_id,stamp=excluded.stamp`)
          .run(userId,str(item.source,64),str(item.id,128),Number(isMature(item)),episodeId,stamp);
        if(episodeId&&stamp>0&&Number.isFinite(item.dur)&&item.dur>0&&Number.isFinite(item.pos)&&
            item.pos>=item.dur*.95&&item.pos<=item.dur&&!isMature(item)){
          this.db.prepare("INSERT OR IGNORE INTO history_completed VALUES(?,?,?,?,?)")
            .run(userId,str(item.source,64),str(item.id,128),episodeId,Number(item.lineName==='本地播放'));
        }
      }
    } catch (error) {
      this.db.exec("ROLLBACK TO user_display");
      throw error;
    } finally { this.db.exec("RELEASE user_display"); }
  }

  listHistory(userId, limit = 100) {
    const rows = this.db
      .prepare("SELECT * FROM history LEFT JOIN history_display USING(user_id,source,vod_id) WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?")
      .all(userId, Math.min(200, Math.max(1, Math.floor(Number(limit) || 100))));
    return rows.map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      ...(r.adult && {adult:true}), ...(r.episode_id && r.stamp===r.updated_at && {episodeId:r.episode_id}),
      lineIdx: r.line_idx, lineName: r.line_name, epIdx: r.ep_idx, epName: r.ep_name,
      pos: r.pos, dur: r.dur, at: r.updated_at,
    }));
  }

  // 推荐用：按用户聚合全部观看记录（只读，仅用于协同过滤打分；不对外暴露原始数据）。
  allHistory(maxUsers = 400) {
    // 推荐只吃最近的行为：不加 LIMIT 时全表扫描会随历史线性变慢（review S10）。
    const rows = this.db
      .prepare("SELECT user_id, source, vod_id, title, cover, updated_at FROM history ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, maxUsers) * 50);
    const byUser = new Map();
    for (const row of rows) {
      const uid = Number(row.user_id);
      if (!byUser.has(uid)) {
        if (byUser.size >= maxUsers) continue;
        byUser.set(uid, []);
      }
      byUser.get(uid).push({ source: row.source, id: row.vod_id, title: row.title, cover: row.cover, at: row.updated_at });
    }
    return [...byUser.entries()].map(([userId, items]) => ({ userId, items }));
  }

  putHistory(userId, item) {
    const source = str(item.source, 64);
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    // 允许客户端上报的 at 略早于服务端，但不接受未来时间，避免提前占位。
    // at=0 是合法值（1970），不能被 `|| Date.now()` 吞掉，否则客户端显式给 0 会变成「现在」（review S14）。
    const rawAt = num(item.at, NaN);
    const at = Number.isFinite(rawAt)
      ? Math.min(Date.now() + 5 * 60 * 1000, Math.max(0, Math.floor(rawAt)))
      : Date.now();
    const lineIdx = Math.max(0, Math.floor(num(item.lineIdx)));
    const epIdx = Math.max(0, Math.floor(num(item.epIdx)));
    const pos = Math.max(0, num(item.pos));
    const dur = Math.max(0, num(item.dur));
    const elapsed = item.watchedMs ?? pos * 1000;
    if (!Number.isFinite(elapsed) || elapsed <= 10000) return { ok: true, ignored: true };
    this.#writeDisplay("history",userId,item,at,()=>this.db.prepare(
      `INSERT INTO history (user_id, source, vod_id, title, cover, line_idx, line_name, ep_idx, ep_name, pos, dur, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET
         title=excluded.title, cover=excluded.cover, line_idx=excluded.line_idx, line_name=excluded.line_name,
         ep_idx=excluded.ep_idx, ep_name=excluded.ep_name, pos=excluded.pos, dur=excluded.dur, updated_at=excluded.updated_at
       WHERE excluded.updated_at >= history.updated_at`,
    ).run(userId, source, vodId, str(item.title), str(item.cover, 500), lineIdx, str(item.lineName),
      epIdx, str(item.epName), pos, dur, at));
    return { ok: true };
  }

  deleteHistory(userId, source, vodId) {
    this.db.prepare("DELETE FROM history WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  clearHistory(userId) {
    this.db.prepare("DELETE FROM history WHERE user_id = ?").run(userId);
    return { ok: true };
  }

  // ---- 收藏 ----
  listFavorites(userId) {
    return this.db.prepare("SELECT * FROM favorites LEFT JOIN favorites_display USING(user_id,source,vod_id) WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      ...(r.adult && {adult:true}),
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover, remarks: r.remarks, at: r.created_at,
    }));
  }

  addFavorite(userId, item) {
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    this.#writeDisplay("favorites",userId,item,0,()=>this.db.prepare(
      `INSERT INTO favorites (user_id, source, vod_id, title, cover, remarks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET title=excluded.title, cover=excluded.cover, remarks=excluded.remarks`,
    ).run(userId, str(item.source, 64), vodId, str(item.title), str(item.cover, 500), str(item.remarks), Date.now()));
    return { ok: true };
  }

  removeFavorite(userId, source, vodId) {
    this.db.prepare("DELETE FROM favorites WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  // ---- 追剧（更新提醒） ----
  listFollows(userId) {
    return this.db.prepare("SELECT * FROM follows LEFT JOIN follows_display USING(user_id,source,vod_id) WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      ...(r.adult && {adult:true}),
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      epCount: Number(r.ep_count), lastChecked: Number(r.last_checked), at: r.created_at,
    }));
  }

  addFollow(userId, item) {
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    this.#writeDisplay("follows",userId,item,0,()=>this.db.prepare(
      `INSERT INTO follows (user_id, source, vod_id, title, cover, ep_count, last_checked, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET title=excluded.title, cover=excluded.cover`,
    ).run(userId, str(item.source, 64), vodId, str(item.title), str(item.cover, 500), Date.now()));
    return { ok: true };
  }

  removeFollow(userId, source, vodId) {
    this.db.prepare("DELETE FROM follows WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  // 集数只增不减：上游偶发少返回几集时不能把基线降下去，否则下次恢复正常会被误判成「更新」。
  touchFollow(userId, source, vodId, epCount, adult=false) {
    const update=()=>this.db.prepare("UPDATE follows SET ep_count = MAX(ep_count, ?), last_checked = ? WHERE user_id = ? AND source = ? AND vod_id = ?")
      .run(Math.max(0, Math.floor(epCount)), Date.now(), userId, str(source, 64), str(vodId, 128));
    if(adult)this.#writeDisplay("follows",userId,{source,id:vodId,adult:true},0,update);
    else update();
  }

  // 只更新检查时间（取不到集数、上游失败时用），避免每次请求都重打同一个上游。
  markFollowChecked(userId, source, vodId) {
    this.db.prepare("UPDATE follows SET last_checked = ? WHERE user_id = ? AND source = ? AND vod_id = ?")
      .run(Date.now(), userId, str(source, 64), str(vodId, 128));
  }

  // ---- 个人偏好（播放倍速、网页头像，跨设备同步） ----
  getPrefs(userId) {
    const row = this.db.prepare("SELECT playback_rate, updated_at FROM prefs WHERE user_id = ?").get(userId);
    const avatar = this.db.prepare("SELECT avatar FROM profile_avatars WHERE user_id = ?").get(userId)?.avatar;
    // 旧版 0.5× 仅在读出时回到 1×，保留原值和更新时间。未设置过的账号仍返回 null。
    const rate = row ? (RATES.includes(row.playback_rate) ? row.playback_rate : 1) : null;
    return { rate, updatedAt: Number(row?.updated_at) || 0,
      ...(Number.isInteger(avatar) ? { avatar } : {}) };
  }

  setPrefs(userId, item) {
    if (Object.hasOwn(item || {}, "avatar")) {
      if (Object.keys(item).length !== 1 || !Number.isInteger(item.avatar) || item.avatar < 0 || item.avatar >= 30)
        throw fail("BAD_INPUT", "请选择内置头像");
      this.db.prepare(`INSERT INTO profile_avatars (user_id, avatar) VALUES (?, ?)
        ON CONFLICT(user_id) DO UPDATE SET avatar = excluded.avatar`).run(userId, item.avatar);
      return this.getPrefs(userId);
    }
    const rate = item?.rate;
    if (!RATES.includes(rate))
      throw fail("BAD_INPUT", "倍速取值无效（" + RATES.join(" / ") + "）");
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO prefs (user_id, playback_rate, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET playback_rate = excluded.playback_rate, updated_at = excluded.updated_at`,
    ).run(userId, rate, now);
    return { rate, updatedAt: now };
  }
}
