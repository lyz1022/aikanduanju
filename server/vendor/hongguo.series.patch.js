// ===== 本地补丁：官方系列剧（多季）列表通道 =====
// 这个文件不属于上游 hongguo.cjs，由 server/provider.mjs 的 loadVendor() 追加到
// vendor 源的同一 vm 作用域内执行，因此可以直接复用上文的 signedAppGet / APP_DEVICE /
// str / cleanUrl 等内部实现，而 vendor 源本体保持与上游逐字节一致。
// 对齐上游 spider.seriesSeasons（/reading/bookapi/plan/v + bookmall/cell/change/v）。
const HG_SERIES_BASE = 'https://reading.snssdk.com';
const HG_DISCOVERY_PATHS = new Set([
    '/reading/bookapi/plan/v',
    '/reading/bookapi/bookmall/cell/change/v',
]);

function hgPositiveInt(value) {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

// 上游的 signedAppGet 把目标地址写死成 APP_SEARCH_API（搜索接口），无法复用去请求 plan/v。
// 这里在同一作用域内用同名的签名原语复刻一份「可指定地址」的签名 GET：
// 签名算法（x-gorgon/x-argus/x-ladon/x-helios/x-medusa）与 pythonUrlEncode 全部复用上文实现，
// 只在 vendor 本体之外新增，因此 vendor 源仍与上游逐字节一致。
async function hgSignedGet(apiUrl, values, { metadataDeadline, metadataSignal } = {}) {
    const khronos = Math.floor(Date.now() / 1000);
    const ticket = Date.now();
    const query = pythonUrlEncode({ ...values, ts: String(khronos), _rticket: String(ticket) });
    const url = apiUrl + '?' + query;
    const random = Math.floor(Math.random() * 65536);
    const body = null;
    const headers = {
        'User-Agent': APP_UA, Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(ticket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, body, khronos, random), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, body, khronos), 'lc': '101', 'x-tt-dt': '',
    };
    const metadata = metadataDeadline !== undefined;
    const budget = metadata ? Math.min(5000, metadataDeadline - Date.now()) : 20000;
    if (!Number.isSafeInteger(budget) || budget <= 0 || (metadata && (!metadataSignal || metadataSignal.aborted))) throw new Error('MIGRATION_METADATA_TIMEOUT');
    const resp = await axios(url, { headers, timeout: budget, responseType: 'text',
        ...(metadata ? { maxRedirects: 0, maxContentLength: 8 * 1024 * 1024, signal: metadataSignal } : {}) });
    if(metadata && (metadataSignal.aborted || Date.now()>=metadataDeadline)) throw new Error('MIGRATION_METADATA_TIMEOUT');
    let data = null;
    try { data = JSON.parse(resp.data); } catch { data = null; }
    // 空正文 = 身份被风控：保持与 App 搜索一致的判据，交给 provider 换身份重试。
    if (resp.status !== 200 || !data) throw new Error('App search failed: ' + resp.status);
    return data;
}

// 只放行白名单路径，避免补丁被误用成任意官方接口代理（上游同款 SECURITY_BLOCKED 语义）。
async function hgDiscoveryGet(path, params, options) {
    if (!HG_DISCOVERY_PATHS.has(path)) throw new Error('不支持的官方接口：' + path);
    return hgSignedGet(HG_SERIES_BASE + path, { ...APP_DEVICE, ...params }, options);
}

// 预约副标题也含预约人数。只取官方明确的排期，不把月份推成某一天，也不推算跨年。
function hgSeasonRelease(video) {
    const labels = new Set();
    for (const items of [video.sub_title_list, video.subscribe_item?.sub_title_list]) {
        if (!Array.isArray(items)) continue;
        for (const item of items) {
            if (typeof item?.content !== 'string') continue;
            const text = item.content.trim();
            const parts = /^预计(?:(20\d{2})年)?(0?[1-9]|1[0-2])月(?:(0?[1-9]|[12]\d|3[01])日)?上线$/.exec(text);
            if (!parts) continue;
            const [, year, month, day] = parts;
            // 未标年份时仅校验月日组合，允许 2 月 29 日。
            if (day && Number(day) > new Date(Date.UTC(Number(year || 2000), Number(month), 0)).getUTCDate()) continue;
            labels.add(text);
        }
    }
    return labels.size === 1 ? [...labels][0] : '';
}

// 返回 { list: [{vod_id, vod_name, vod_pic, vod_content, vod_episodes, vod_remarks,
//               vod_release_status, season, playable, status}] }，按季号升序。
async function appSeriesSeasons(rawId) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    let response;
    try {
        response = await hgDiscoveryGet('/reading/bookapi/plan/v', {
            scene: 10, from: 'single_col_same_ip_series', book_id: id, filter_ids: id,
        });
    } catch (error) {
        throw new Error('SERIES_REJECTED: ' + ((error && error.message) || error));
    }
    if (Number(response.code) !== 0) throw new Error('SERIES_REJECTED');
    let cell = (Array.isArray(response.data) ? response.data : []).find((value) =>
        Array.isArray(value?.video_data) && value.video_data.some((video) => hgPositiveInt(video?.season_index) > 0));
    if (!cell) {
        // 有时“系列剧”只提供关联原著。此标记仅说明本次未给出视频季表，不证明是单季。
        const noSeasonTable = response.code === 0 && Array.isArray(response.data) &&
            response.data.every(row => row?.cell_name === '系列剧' && row.show_type === 547 &&
                row.has_more === false && !Object.hasOwn(row, 'video_data') &&
                Array.isArray(row.book_data) && row.book_data.length > 0 &&
                row.book_data.every(book => typeof book?.book_name === 'string' && book.book_name.trim()));
        return noSeasonTable ? { list: [], noSeasonTable: true } : { list: [] };
    }
    const rows = new Map();
    const seasonIds = new Map();
    const cursors = new Set();
    for (let page = 0; page < 10; page += 1) {
        for (const video of cell.video_data || []) {
            const raw = video.series_id_str || video.series_id;
            const vid = typeof raw === 'string' ? raw : Number.isSafeInteger(raw) ? String(raw) : '';
            const season = hgPositiveInt(video.season_index);
            if (!/^[1-9]\d{9,29}$/.test(vid) || !season || season > 200 || !str(video.title)) continue;
            const episodes = hgPositiveInt(video.episode_cnt);
            const upcoming = !episodes && !!video.subscribe_item;
            const playable = video.disable_play !== true && (!upcoming || episodes > 0);
            const status = upcoming ? (hgSeasonRelease(video) || '待上线') : (video.disable_play === true ? '暂不可播放' : '');
            // 分页可重复返回同一条。先核对全部行，避免 Map 覆盖较早的冲突证据。
            const previous = rows.get(vid);
            if ((seasonIds.has(season) && seasonIds.get(season) !== vid) ||
                (previous && (previous.season !== season || previous.vod_episodes !== episodes ||
                    previous.playable !== playable || previous.status !== status))) throw new Error('SERIES_CONFLICT');
            if (previous) continue;
            seasonIds.set(season, vid);
            rows.set(vid, {
                vod_id: vid, vod_name: str(video.title), vod_pic: cleanUrl(str(video.cover)),
                vod_content: str(video.video_desc), vod_episodes: episodes,
                vod_remarks: episodes ? episodes + '集' : status,
                vod_release_status: upcoming ? 'upcoming' : '',
                season, playable, status,
            });
        }
        if (cell.has_more !== true) break;
        const cursor = {
            cell_id: str(cell.cell_id_str), offset: hgPositiveInt(cell.next_offset),
            session_id: str(cell.session_id), filter_ids: id,
        };
        const key = cursor.cell_id + ':' + cursor.offset;
        if (!cursor.cell_id || !cursor.offset || cursors.has(key) || page === 9) throw new Error('INVALID_SERIES_CURSOR');
        cursors.add(key);
        const next = await hgDiscoveryGet('/reading/bookapi/bookmall/cell/change/v', cursor);
        if (Number(next.code) !== 0 || !next.data || !next.data.cell_view) throw new Error('INVALID_RESPONSE');
        cell = next.data.cell_view;
    }
    return { list: [...rows.values()].sort((a, b) => a.season - b.season) };
}


// ===== 本地补丁：App 端完整分集列表（video_detail/v1） =====
// 2026-11 起官网详情页对匿名访客只公开前 5 集，且分集 ID 换成不透明的 v1_ 字符串；
// 继续读官网 vid_list 会让所有剧详情报「分集数据异常」。App 的签名接口
// /novel/player/video_detail/v1/ 仍返回完整分集（纯数字 vid），这里复刻上游 openhongguo
// 的实现：注册匿名设备身份 → 签名 POST → 解析 data.video_data。
// 只读接口，不涉及解密；播放仍走既有 official / web 通道。
const HG_VIDEO_DETAIL_API = 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_detail/v1/';
const HG_VIDEO_DETAIL_BIZ = {
    caller_scene: 'single_col', detail_page_version: 0, from_video_id: '',
    need_all_video_definition: false, need_mp4_align: false, source: 4, video_id_type: 1,
};

async function hgSignedPost(apiUrl, values, bodyText) {
    const khronos = Math.floor(Date.now() / 1000);
    const ticket = Date.now();
    const query = pythonUrlEncode({ ...values, ts: String(khronos), _rticket: String(ticket) });
    const url = apiUrl + '?' + query;
    const random = Math.floor(Math.random() * 65536);
    const bodyBuf = Buffer.from(bodyText);
    const headers = {
        'User-Agent': APP_UA, Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(ticket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, bodyBuf, khronos, random), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, bodyBuf, khronos), 'x-tt-dt': '',
        'Content-Type': 'application/json; charset=UTF-8',
        'x-ss-stub': crypto.createHash('md5').update(bodyBuf).digest('hex').toUpperCase(),
    };
    const resp = await axios.post(url, bodyText, { headers, timeout: 20000, responseType: 'text', transformResponse: [(value) => value] });
    const text = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    // 空正文 = 身份被风控（与 App 搜索同判据），交给 provider 换身份重试。
    if (resp.status !== 200 || !data) throw new Error('App detail failed: ' + resp.status);
    return data;
}

// 备用详情也必须绑定原剧、视频身份和明确集号。长 ID 的数值影子可能已丢精度，只取可核实的值。
function hgDetailId(...values) {
    const ids = new Set();
    for (const value of values) {
        if (value == null || value === '' || (typeof value === 'number' && !Number.isSafeInteger(value))) continue;
        const text = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
        if (!/^[1-9]\d{9,29}$/.test(text)) throw new Error('DIRECTORY_NUMBER_CONFLICT');
        ids.add(text);
    }
    if (ids.size !== 1) throw new Error('DIRECTORY_NUMBER_CONFLICT');
    return [...ids][0];
}

function hgDetailNumber(value) {
    const n = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('DIRECTORY_NUMBER_CONFLICT');
    return n;
}

// 返回 { series_id, title, cover, description, episode_count, pay_type, episodes:[{id,title,number,duration}] }。
async function appSeriesDetail(rawId, identityOverride) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    const identity = identityOverride || await playbackIdentity();
    const device = {
        ...APP_DEVICE, ...identity,
        cdid: identity.cdid || crypto.randomUUID(),
        version_code: '73932', version_name: '7.3.9.32',
        manifest_version_code: '73932', update_version_code: '73932', pv_player: '73932',
    };
    const data = await hgSignedPost(HG_VIDEO_DETAIL_API, device, JSON.stringify({ series_id: id, biz_param: HG_VIDEO_DETAIL_BIZ }));
    if (Number(data.code) !== 0) throw new Error('DETAIL_REJECTED: ' + (data.message || data.code));
    const videoData = data && data.data && data.data.video_data;
    const rows = Array.isArray(videoData && videoData.video_list) ? videoData.video_list : [];
    if (!rows.length) throw new Error('DETAIL_EMPTY');
    const seriesId = hgDetailId(videoData.series_id_str, videoData.series_id);
    if (seriesId !== id) throw new Error('DIRECTORY_NUMBER_CONFLICT');
    const total = hgDetailNumber(videoData.episode_cnt);
    const firstCover = cleanUrl(str(rows[0] && (rows[0].cover || rows[0].episode_cover)));
    const seriesCover = cleanUrl(str(videoData.series_cover));
    // App 的 series_cover 常是 HEIC（Chrome 不渲染），此时用首集封面兜底。
    const cover = /^https?:\/\//i.test(seriesCover) && !/\.heic(?:\?|$)/i.test(seriesCover) ? seriesCover : firstCover;
    const seen = new Set(), numbers = new Set();
    const episodes = [];
    for (const video of rows) {
        const vid = hgDetailId(video?.vid_str, video?.vid);
        const number = hgDetailNumber(video?.vid_index);
        if (seen.has(vid) || numbers.has(number) || number > total) throw new Error('DIRECTORY_NUMBER_CONFLICT');
        seen.add(vid);
        numbers.add(number);
        episodes.push({
            id: vid,
            title: '第 ' + number + ' 集',
            number,
            duration: hgPositiveInt(video.duration),
        });
    }
    episodes.sort((a,b) => a.number - b.number);
    return {
        series_id: seriesId,
        title: str(videoData.series_title),
        cover,
        description: str(videoData.series_intro),
        episode_count: total,
        pay_type: videoData.pay_info ? hgPositiveInt(videoData.pay_info.pay_type) : 0,
        episodes,
    };
}


// ===== 本地补丁：App 浏览态完整分集目录（directory/all_items） =====
// 2026-12 起官网详情只公开 3 条预览、video_detail/v1 对新匿名身份返回 200 空正文。
// 上游 hongguoTV 0.16.30 的 ContentRepository.directoryEpisodes 改用浏览态签名接口
// GET /reading/bookapi/directory/all_items/v/（普通 Signer，非播放设备身份）取得完整
// 纯数字分集。这里复用同作用域的 hgSignedGet 与 APP_DEVICE 实现同样的只读请求。
// Electron/部分本地 Node 构建的 OpenSSL 未编译 SM3；本补丁的浏览态签名需要 SM3，
// 因此用项目内置的纯 JS 实现覆盖 vendor 里的 crypto.createHash('sm3')（生产 Node 22 同样适用）。
function sm3(value) { return Buffer.from(sm3Fallback(value)); }

const HG_DIRECTORY_PATH = '/reading/bookapi/directory/all_items/v/';
const HG_DIRECTORY_HOSTS = ['api5-normal-sinfonlinea.fqnovel.com', 'api5-normal-sinfonlineb.fqnovel.com'];

// 预约作品与同名预告短视频都可能返回空数组。仅保留同号、明确预约类型和预约状态的标题，
// 交由上层与官方榜单/分享页独立核对。内部 schedule_publish_time 不等同于公开预计日期。
function hgReservationTitle(id, payload) {
    const book = payload.book_info;
    if (book?.book_id !== id || typeof book.book_name !== 'string' ||
        book.genre !== '267' || book.genre_type !== '2770' || book.serial_count !== '0' ||
        book.first_chapter_item_id !== '' || book.last_chapter_item_id !== '' ||
        ![undefined, false, 0, '0'].includes(payload.has_more)) return '';
    let reservation;
    try { reservation = JSON.parse(book.reservation_breach_status); } catch { return ''; }
    return [2, 3].includes(reservation?.normal) && reservation.count === 0 ? book.book_name.trim() : '';
}

async function appSeriesDirectory(rawId, withMetadata = false) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    let last = null;
    for (const host of HG_DIRECTORY_HOSTS) {
        try {
            const data = await hgSignedGet('https://' + host + HG_DIRECTORY_PATH, {
                ...APP_DEVICE, book_id: id, need_version: 'true',
            });
            if (Number(data.code) !== 0) throw new Error('DIRECTORY_REJECTED: ' + (data.message || data.code));
            const rows = data && data.data && data.data.item_data_list;
            if (!Array.isArray(rows)) throw new Error('DIRECTORY_EMPTY');
            if (withMetadata && !rows.length && data.code === 0) {
                const reservationTitle = hgReservationTitle(id, data.data);
                if (reservationTitle) return { bookId: id, reservationTitle, rowCount: 0 };
            }
            const seen = new Set();
            const duplicates = new Set();
            const entries = [];
            const numbers = new Set();
            for (const row of rows) {
                const raw = row && (row.item_id || row.vid || row.video_id);
                const vid = typeof raw === 'string' ? raw.trim() : Number.isSafeInteger(raw) ? String(raw) : '';
                if (!/^[1-9]\d{9,29}$/.test(vid)) continue;
                if (seen.has(vid)) { duplicates.add(vid); continue; }
                seen.add(vid);
                // 目录可能跳集。以官方标题中的集号命名，不能把第 149 集顺移到第 148 集。
                const match = /^第\s*(\d+)\s*集$/.exec(str(row.title).trim());
                const number = match ? Number(match[1]) : 0;
                if (number) numbers.add(number);
                entries.push({ id: vid, number });
            }
            if (withMetadata && rows.length) {
                const book = data.data.book_info || {};
                return { entries: entries.filter(e => !duplicates.has(e.id)), rowCount: rows.length,
                    bookId: str(book.book_id), count: Number(book.drama_chapter_number) || 0,
                    bookTitle: book.book_id === id && typeof book.book_name === 'string' ? book.book_name.trim() : '',
                    chapterCount: book.chapter_number, finalCount: book.final_chapter_number, serialCount: book.serial_count,
                    hasMore: ![undefined, false, 0, '0'].includes(data.data.has_more) };
            }
            if (!entries.length) throw new Error('DIRECTORY_EMPTY');
            if (!numbers.size) return entries.map(e => e.id);
            if (numbers.size !== entries.length || entries.some(e => !Number.isSafeInteger(e.number) || e.number < 1))
                throw new Error('DIRECTORY_NUMBER_CONFLICT');
            return entries.sort((a,b) => a.number - b.number);
        } catch (error) {
            last = error;
        }
    }
    if (withMetadata && last) throw last;
    throw new Error('DIRECTORY_FAILED: ' + ((last && last.message) || last));
}


// ===== 旧档案迁移专用的源目录证据 =====
// 只使用既有浏览态metadata目录、独立季表；不采用普通详情的缓存、网页、播放编号或补号兜底。
// 原始字段无法证实则拒绝整份证据，而不是过滤不明行后把剩余行认作完整来源。
const HG_MIGRATION_LIMIT = 20000;
function hgMigrationId(...values) {
    const exact = new Set();
    for (const value of values) {
        if (value === undefined || value === null || value === '') continue;
        // 某些官方响应同时提供字符串ID和丢精度的数字影子；数字影子不构成证据。
        if (typeof value === 'number' && !Number.isSafeInteger(value)) continue;
        const text = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
        if (!/^[1-9]\d{9,29}$/.test(text)) throw new Error('MIGRATION_METADATA_ID');
        exact.add(text);
    }
    if (exact.size !== 1) throw new Error('MIGRATION_METADATA_ID');
    return [...exact][0];
}
function hgMigrationInt(value, allowZero = false) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)))
        throw new Error('MIGRATION_METADATA_NUMBER');
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < (allowZero ? 0 : 1) || number > HG_MIGRATION_LIMIT)
        throw new Error('MIGRATION_METADATA_NUMBER');
    return number;
}
function hgMigrationText(value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value))
        throw new Error('MIGRATION_METADATA_TEXT');
    // 仅保留不含链接的原始短文本。不得将封面/播放地址传给迁移层。
    if (/https?:\/\//i.test(value)) throw new Error('MIGRATION_METADATA_TEXT');
    return value.trim();
}
function hgMigrationCode(data) { return data?.code === 0 || data?.code === '0'; }
function hgMigrationDeadline(deadline,signal) {
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || !signal ||
        typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' ||
        signal.aborted) throw new Error('MIGRATION_METADATA_TIMEOUT');
    return { metadataDeadline:deadline, metadataSignal:signal };
}

async function appLegacyMigrationDirectory(rawId, deadline, signal) {
    const id = hgMigrationId(rawId);
    // 单次固定官方宿主查询；失败、错误bookId或不明原始行直接停，不向另一通道索取替代证据。
    const data = await hgSignedGet('https://' + HG_DIRECTORY_HOSTS[0] + HG_DIRECTORY_PATH, {
        ...APP_DEVICE, book_id:id, need_version:'true',
    }, hgMigrationDeadline(deadline,signal));
    const book=data?.data?.book_info, rows=data?.data?.item_data_list;
    if (!hgMigrationCode(data)||!book||!Array.isArray(rows)||!rows.length||rows.length>HG_MIGRATION_LIMIT||
        (Object.hasOwn(data.data,'has_more')&&data.data.has_more!==false&&data.data.has_more!==0))
        throw new Error('MIGRATION_METADATA_DIRECTORY');
    const bookId=hgMigrationId(book.book_id_str,book.book_id);
    const count=hgMigrationInt(book.drama_chapter_number);
    if(bookId!==id||rows.length>count) throw new Error('MIGRATION_METADATA_DIRECTORY');
    const seen=new Set(), numbers=new Set(), entries=[];
    for(const row of rows){
        const epId=hgMigrationId(row?.item_id_str,row?.item_id,row?.vid,row?.video_id);
        const name=hgMigrationText(row?.title);
        const match=/^第\s*([1-9]\d*)\s*集$/.exec(name);
        if(!match) throw new Error('MIGRATION_METADATA_NUMBER');
        const number=hgMigrationInt(match[1]);
        for(const original of [row.realChapterOrder,row.real_chapter_order]){
            if(original!==undefined&&original!==null&&hgMigrationInt(original)!==number)
                throw new Error('MIGRATION_METADATA_NUMBER');
        }
        if(number>count||seen.has(epId)||numbers.has(number))throw new Error('MIGRATION_METADATA_DUPLICATE');
        seen.add(epId);numbers.add(number);entries.push({id:epId,number});
    }
    return {bookId,count,entries,completionText:hgMigrationText(book.episode_right_text)};
}

async function appLegacyMigrationSeasons(rawId, deadline, signal) {
    const id=hgMigrationId(rawId);
    const response=await hgDiscoveryGet('/reading/bookapi/plan/v',{
        scene:10,from:'single_col_same_ip_series',book_id:id,filter_ids:id,
    },hgMigrationDeadline(deadline,signal));
    if(!hgMigrationCode(response)||!Array.isArray(response.data))throw new Error('MIGRATION_METADATA_SEASONS');
    const cells=response.data.filter(c=>Array.isArray(c?.video_data)&&
        c.video_data.some(v=>v&&Object.hasOwn(v,'season_index')));
    if(cells.length!==1)throw new Error('MIGRATION_METADATA_SEASONS');
    let cell=cells[0];
    const rows=[],seen=new Set(),numbers=new Set(),cursors=new Set();
    for(let page=0;page<10;page++){
        if(!Array.isArray(cell?.video_data)||!cell.video_data.length)throw new Error('MIGRATION_METADATA_SEASONS');
        for(const video of cell.video_data){
            const seriesId=hgMigrationId(video?.series_id_str,video?.series_id);
            const season=hgMigrationInt(video?.season_index);
            const upcoming=!!video.subscribe_item && (video.episode_cnt===undefined||video.episode_cnt===null||
                video.episode_cnt===0||video.episode_cnt==='0');
            const episodes=upcoming?0:hgMigrationInt(video.episode_cnt);
            if(season>200||seen.has(seriesId)||numbers.has(season)||
                (video.disable_play!==undefined&&typeof video.disable_play!=='boolean'))
                throw new Error('MIGRATION_METADATA_SEASONS');
            const title=hgMigrationText(video.title);
            const playable=!upcoming&&video.disable_play!==true;
            if(!title)throw new Error('MIGRATION_METADATA_SEASONS');
            seen.add(seriesId);numbers.add(season);
            rows.push({id:seriesId,season,episodes,title,playable,completionText:hgMigrationText(video.episode_right_text)});
        }
        if(typeof cell.has_more!=='boolean')throw new Error('MIGRATION_METADATA_CURSOR');
        if(cell.has_more!==true)break;
        const cellId=hgMigrationText(cell.cell_id_str),sessionId=hgMigrationText(cell.session_id);
        const offset=hgMigrationInt(cell.next_offset);
        const key=cellId+':'+offset;
        if(!cellId||!sessionId||cursors.has(key)||page===9)throw new Error('MIGRATION_METADATA_CURSOR');
        cursors.add(key);
        const next=await hgDiscoveryGet('/reading/bookapi/bookmall/cell/change/v',{
            cell_id:cellId,offset,session_id:sessionId,filter_ids:id,
        },hgMigrationDeadline(deadline,signal));
        if(!hgMigrationCode(next)||!next.data?.cell_view)throw new Error('MIGRATION_METADATA_CURSOR');
        cell=next.data.cell_view;
    }
    const current=rows.filter(r=>r.id===id);
    if(current.length!==1||!current[0].playable||!current[0].episodes)
        throw new Error('MIGRATION_METADATA_SEASONS');
    return rows.sort((a,b)=>a.season-b.season);
}


// ===== 本地补丁：官网公开播放地址（2026-12 起官网匿名态仅前 N 集公开 v1_ 播放 id） =====
// 背景：App 详情返回的纯数字 vid 不能用于官网 fallback-play-info（会 400），
// 但官网详情页的 seriesDetail.vid_list 里保存着前 accessible_episode_cnt 集的不透明 v1_ id，
// 用它请求 /api/video/protected/fallback-play-info 或直接拼 /video/public/<vid>/360p.mp4 都能拿到 360P 明文。
// 只读取官网公开页面，不涉及登录态；第 N 集之后官网不公开，因此只能覆盖前几集。
async function webSeriesDetail(seriesId) {
    const id = str(seriesId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    const resp = await axios(SITE + '/detail?series_id=' + id, {
        headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeout: 20000,
        responseType: 'text',
    });
    if (resp.status !== 200) throw new Error('web 详情页 HTTP ' + resp.status);
    const data = extractAssignedJson(String(resp.data || ''));
    return (data && data.loaderData && data.loaderData.detail_page && data.loaderData.detail_page.seriesDetail) || null;
}

// 返回 { vidList: [v1_...], episodeCount, accessible }；vidList 与第 1..N 集一一对应。
async function webSeriesVidList(seriesId) {
    const series = await webSeriesDetail(seriesId);
    if (!series) throw new Error('web 详情页缺少剧集数据');
    const list = Array.isArray(series.vid_list) ? series.vid_list.map((v) => str(v).trim()).filter((v) => /^v1_[A-Za-z0-9_-]{20,40}$/.test(v)) : [];
    return {
        vidList: list,
        episodeCount: hgPositiveInt(series.episode_cnt),
        accessible: hgPositiveInt(series.accessible_episode_cnt) || list.length,
    };
}

// 官网静态公开地址：只有 360p 存在（实测 720p 为 404）。仅作 fallback-play-info 的兜底。
function webPublicUrl(vid, quality) {
    const id = str(vid).trim();
    const q = /^(360|720|1080)p$/i.test(str(quality)) ? str(quality).toLowerCase() : '360p';
    return SITE + '/video/public/' + encodeURIComponent(id) + '/' + q + '.mp4';
}


