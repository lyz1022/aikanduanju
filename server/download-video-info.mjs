// 只读取新下载时已经缓冲的 MP4 首部。只认完整的普通视频采样表，不能用文件总大小、
// 音频轨或平台声明的码率替代视频轨。此处不读取视频内容，也不验证文件能否解码。
export const VIDEO_INFO_HEAD_BYTES = 2 * 1024 * 1024;

function requireValid(ok) {
  if (!ok) throw new Error("无法核实视频轨");
}

// 限制层数（只逐层进入已知的容器）及同层盒子数量。仅最外层允许在 moov 后截断。
function boxes(data, prefix = false, totalBytes) {
  const parts = [];
  for (let offset = 0; offset < data.length;) {
    const left = data.length - offset;
    if (prefix && left < 8) break;
    requireValid(left >= 8 && parts.length < 256);
    const type = data.toString("latin1", offset + 4, offset + 8);
    let size = data.readUInt32BE(offset);
    const header = size === 1 ? 16 : 8;
    if (prefix && type === "mdat" && (!size || left < header)) break;
    requireValid(left >= header);
    if (header === 16) size = Number(data.readBigUInt64BE(offset + 8));
    requireValid(Number.isSafeInteger(size) && size >= header);
    if (totalBytes !== undefined) requireValid(size <= totalBytes - offset);
    if (prefix && size > left && type !== "moov" && type !== "moof") break;
    requireValid(size <= left);
    parts.push({ type, body: data.subarray(offset + header, offset + size), size });
    offset += size;
  }
  return parts;
}

function one(parts, type) {
  const matches = parts.filter(part => part.type === type);
  requireValid(matches.length === 1);
  return matches[0].body;
}

function description(stsd) {
  requireValid(stsd.readUInt32BE(0) === 0 && stsd.readUInt32BE(4) === 1);
  const entries = boxes(stsd.subarray(8));
  requireValid(entries.length === 1);
  const { type, body } = entries[0];
  // VisualSampleEntry 的宽高位于数据区 +24/+26，子配置从 +78 开始。
  requireValid(body.length >= 78);
  const width = body.readUInt16BE(24), height = body.readUInt16BE(26);
  requireValid(width && height && width * height <= 33554432);
  const configs = boxes(body.subarray(78)).filter(box => ["avcC", "hvcC", "vvcC", "bv2C"].includes(box.type));
  requireValid(configs.length === 1 && configs[0].body.length);
  const config = configs[0];
  // 红果的 VVC 也可能沿用 hvc1 标签，必须核对配置盒。
  let codec;
  if (["avc1", "avc3"].includes(type) && config.type === "avcC" &&
      config.body[0] === 1 && config.body.length >= 7) codec = "h264";
  if (["hvc1", "hev1"].includes(type) && config.type === "hvcC" &&
      config.body[0] === 1 && config.body.length >= 23) codec = "hevc";
  // 与转码入口支持的 SampleEntry 对齐，未支持的 vvi1 不应进入整集下载。
  if (["vvc1", "bv2C", "hvc1"].includes(type) && ["vvcC", "bv2C"].includes(config.type)) codec = "vvc";
  requireValid(codec);
  return { width, height, codec };
}

function timeScale(header) {
  const version = header.readUInt32BE(0);
  requireValid(version === 0 || version === 0x01000000);
  const scale = header.readUInt32BE(version ? 20 : 12);
  requireValid(scale);
  return scale;
}

// 只有原本无法核实的剪辑才展开显示时间表。固定样本大小和重复计数均可把
// 数十亿帧压缩到很小的文件头，先将时间戳数组限定在 2 MiB 内。
function checkPresentation(stts, ctts, frames, start, declared) {
  const version = ctts.readUInt32BE(0);
  requireValid(version === 0 || version === 0x01000000);
  requireValid(ctts.length === 8 + ctts.readUInt32BE(4) * 8);
  requireValid(frames <= VIDEO_INFO_HEAD_BYTES / Float64Array.BYTES_PER_ELEMENT);
  const times = new Float64Array(frames);
  let pos = 8, remaining = 0, offset = 0, frame = 0, dts = 0;
  let last = -1, tail = 0;
  for (let i = 8; i < stts.length; i += 8) {
    const count = stts.readUInt32BE(i), delta = stts.readUInt32BE(i + 4);
    for (let j = 0; j < count; j++) {
      if (!remaining) {
        requireValid(pos + 8 <= ctts.length);
        remaining = ctts.readUInt32BE(pos);
        requireValid(remaining && remaining <= frames - frame);
        offset = version ? ctts.readInt32BE(pos + 4) : ctts.readUInt32BE(pos + 4);
        pos += 8;
      }
      const pts = dts + offset;
      requireValid(Number.isSafeInteger(pts) && pts >= 0);
      times[frame++] = pts;
      // 最后显示的帧未必最后解码。显示区间以这帧自身的解码间隔结束。
      if (pts > last) { last = pts; tail = delta; }
      dts += delta;
      remaining--;
    }
  }
  requireValid(remaining === 0 && pos === ctts.length && frame === frames);
  requireValid(BigInt(last) + BigInt(tail) === start + BigInt(declared));
  times.sort();
  requireValid(BigInt(times[0]) === start);
  for (let i = 1; i < frames; i++) requireValid(times[i] > times[i - 1]);
}

// 只接受单段正常速度剪辑。保留按解码时长校验的路径；可变间隔重排还可由
// 完整显示时间表、媒体时长、轨道时长与剪辑起止共同证明，不设时间容差。
function checkEdit(movie, track, table, {ticks, scale, declared, stts, frames}) {
  const elst = one(boxes(one(track, "edts")), "elst");
  const version = elst.readUInt32BE(0);
  requireValid((version === 0 || version === 0x01000000) && elst.length === (version ? 28 : 20));
  requireValid(elst.readUInt32BE(4) === 1 && elst.readUInt32BE(elst.length - 4) === 0x10000);
  const start = version ? elst.readBigInt64BE(16) : BigInt(elst.readInt32BE(12));
  requireValid(start >= 0n);
  const duration = version ? elst.readBigUInt64BE(8) : BigInt(elst.readUInt32BE(8));
  const movieScale = timeScale(one(movie, "mvhd"));
  const movieTicks = n => (BigInt(n) * BigInt(movieScale) + BigInt(scale) - 1n) / BigInt(scale);
  if (duration === movieTicks(ticks)) return;
  requireValid(duration === movieTicks(declared));
  const tkhd = one(track, "tkhd");
  requireValid(tkhd[0] === 0 || tkhd[0] === 1);
  const trackDuration = tkhd[0] ? tkhd.readBigUInt64BE(28) : BigInt(tkhd.readUInt32BE(20));
  requireValid(trackDuration === duration && duration !== (tkhd[0] ? 0xffffffffffffffffn : 0xffffffffn));
  checkPresentation(stts, one(table, "ctts"), frames, start, declared);
}

function timing(mdhd, table, movie, track) {
  const stts = one(table, "stts");
  const scale = timeScale(mdhd);
  const version = mdhd.readUInt32BE(0);
  requireValid(mdhd.length >= (version ? 36 : 24));
  const declared = version ? Number(mdhd.readBigUInt64BE(24)) : mdhd.readUInt32BE(16);
  const count = stts.readUInt32BE(4);
  requireValid(count && stts.readUInt32BE(0) === 0 && stts.length === 8 + count * 8);
  let frames = 0, ticks = 0;
  for (let i = 8; i < stts.length; i += 8) {
    const samples = stts.readUInt32BE(i), delta = stts.readUInt32BE(i + 4);
    requireValid(samples && delta);
    frames += samples;
    ticks += samples * delta;
  }
  requireValid(Number.isSafeInteger(ticks) && Number.isSafeInteger(declared) && ticks <= declared);
  requireValid(version || declared !== 0xffffffff);
  if (ticks < declared) checkEdit(movie, track, table, {ticks, scale, declared, stts, frames});
  return { frames, scale, ticks };
}

function videoBytes(stsz, frames) {
  const fixed = stsz.readUInt32BE(4);
  requireValid(stsz.readUInt32BE(0) === 0 && stsz.readUInt32BE(8) === frames);
  requireValid(stsz.length === 12 + (fixed ? 0 : frames * 4));
  if (fixed) return fixed * frames;
  let bytes = 0;
  for (let pos = 12; pos < stsz.length; pos += 4) {
    const sample = stsz.readUInt32BE(pos);
    requireValid(sample > 0);
    bytes += sample;
  }
  return bytes;
}

// duration 是视频轨的秒数，fps 为平均帧率，bitrate 为视频轨每秒比特数。
export function probeDownloadVideoInfo(head, totalBytes) {
  if (!(head instanceof Uint8Array)) return null;
  if (totalBytes !== undefined && (!Number.isSafeInteger(totalBytes) || totalBytes < head.byteLength)) return null;
  try {
    const prefix = Buffer.from(head.buffer, head.byteOffset, Math.min(head.byteLength, VIDEO_INFO_HEAD_BYTES));
    const top = boxes(prefix, true, totalBytes);
    const movie = boxes(one(top, "moov"));
    if (top.some(part => part.type === "moof") || movie.some(part => part.type === "mvex")) return null;
    let video;
    for (const part of movie) {
      if (part.type !== "trak") continue;
      const track = boxes(part.body);
      const media = boxes(one(track, "mdia"));
      const handler = one(media, "hdlr");
      requireValid(handler.length >= 12 && handler.readUInt32BE(0) === 0);
      if (handler.toString("latin1", 8, 12) !== "vide") continue;
      if (video) return null;
      video = { track, media };
    }
    if (!video) return null;
    const table = boxes(one(boxes(one(video.media, "minf")), "stbl"));
    if (table.some(part => part.type === "stz2")) return null;
    const picture = description(one(table, "stsd"));
    const { frames, scale, ticks } = timing(one(video.media, "mdhd"), table, movie, video.track);
    const duration = ticks / scale, fps = frames / duration;
    requireValid(fps >= 1 && fps <= 240);
    const bytes = videoBytes(one(table, "stsz"), frames);
    const overhead = top.reduce((sum, box) => sum + (box.type === "mdat" ? 0 : box.size), 0);
    requireValid(Number.isSafeInteger(bytes));
    if (totalBytes !== undefined && bytes > totalBytes - overhead - 8) return null;
    // 与 ffprobe 的整数 bps 对齐，避免先转为浮点秒数再截断时出现一位误差。
    const bitrate = Number(BigInt(bytes) * 8n * BigInt(scale) / BigInt(ticks));
    requireValid(Number.isSafeInteger(bitrate) && bitrate > 0);
    return { ...picture, frames, duration, fps, bitrate };
  } catch {
    // 截断、异常盒子和不支持的格式均不产生可信参数。
    return null;
  }
}
