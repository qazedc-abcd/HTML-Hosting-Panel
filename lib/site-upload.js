"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const Busboy = require("busboy");
const yauzl = require("yauzl");
const crc32 = require("node:zlib").crc32 || require("buffer-crc32").unsigned;

class SiteError extends Error {
  constructor(message, status = 400, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const MiB = 1024 ** 2;
const DOCUMENT = /\.(html?|svg)$/i;
const INDEX = /(^|\/)index\.html?$/i;

async function checkSpace(dir, bytes) {
  const { bavail, bsize } = await fsp.statfs(dir);
  if (bavail * bsize < bytes + 8 * MiB) throw new SiteError("服务器磁盘空间不足，请清理后重试", 507);
}

// Count the actual stream, including requests without Content-Length.
function meter(onBytes) {
  return new Transform({
    transform(chunk, encoding, done) {
      try {
        onBytes(chunk);
        done(null, chunk);
      } catch (err) {
        done(err);
      }
    },
  });
}

async function receive(req, dir, { maxFiles, maxUploadBytes }) {
  const fields = Object.create(null);
  const files = [];
  const tooLarge = new SiteError("上传文件合计超过 " + maxUploadBytes / MiB + " MiB", 413);
  const tooMany = new SiteError("站点文件数超过 " + maxFiles, 413);
  const overhead = 16 * MiB + maxFiles * 1024;
  const length = Number(req.headers["content-length"]) || 0;
  if (length > maxUploadBytes + overhead) throw tooLarge;
  await checkSpace(dir, Math.min(length, maxUploadBytes));
  let parser;
  try {
    parser = Busboy({
      // Backpressure must apply even when each individual file is tiny.
      headers: req.headers, defParamCharset: "utf8", preservePath: true, fileHwm: 1,
      limits: { files: maxFiles, fields: 5, parts: maxFiles + 6, fieldSize: 12 * MiB },
    });
  } catch {
    throw new SiteError("请选择文件后重新上传");
  }

  let total = 0, raw = 0, failure;
  const input = meter((chunk) => {
    raw += chunk.length;
    if (raw > maxUploadBytes + overhead) throw tooLarge;
  });
  function fail(err) {
    if (failure) return;
    failure = err;
    input.destroy(err);
    queueMicrotask(() => parser.destroy(err));
  }
  parser.on("filesLimit", () => fail(tooMany));
  parser.on("fieldsLimit", () => fail(new SiteError("表单字段过多")));
  parser.on("partsLimit", () => fail(new SiteError("表单内容过多")));
  parser.on("field", (key, value, info) => {
    if (info.valueTruncated || !["paths", "mode", "name", "entry", "targetId"].includes(key) ||
        key in fields || (key !== "paths" && value.length > 1024)) {
      return fail(new SiteError("上传参数重复、过长或无效"));
    }
    fields[key] = value;
  });

  // Serialize file writers even when thousands of tiny parts arrive in one packet.
  let writing = Promise.resolve();
  parser.on("file", (key, stream, { filename }) => {
    stream.on("error", fail);
    if (key !== "files" || !filename) {
      stream.resume();
      return fail(new SiteError("缺少上传文件名"));
    }
    const file = { filename, source: path.join(dir, String(files.length)), size: 0 };
    files.push(file);
    writing = writing.then(async () => {
      if (failure) return stream.resume();
      await pipeline(stream, meter(chunk => {
        file.size += chunk.length;
        total += chunk.length;
        if (total > maxUploadBytes) throw tooLarge;
      }), fs.createWriteStream(file.source, { flags: "wx" }));
    }).catch(fail);
  });
  const abort = () => fail(new SiteError("上传中断，请重试"));
  req.on("aborted", abort);
  req.on("error", abort);
  try {
    const parsed = pipeline(input, parser);
    if (req.destroyed) abort();
    else req.pipe(input);
    await parsed;
  } catch (err) {
    failure ||= err;
    req.unpipe(input);
    req.resume();
  } finally {
    req.off("aborted", abort);
    req.off("error", abort);
    await writing;
  }
  if (failure) {
    if (failure instanceof SiteError || failure.code) throw failure;
    throw new SiteError("上传数据不完整，请重试");
  }
  if (!files.length) throw new SiteError("请上传网页、ZIP 或文件夹");
  return { fields, files };
}

function safePath(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 1024) throw new SiteError("文件路径过长或无效");
  const relative = raw.replace(/^(\.\/)+/, "").normalize("NFC");
  const parts = relative.split("/");
  if (parts.length > 48 || parts.some(p => !p || p === ".." || p === "." ||
      /[\\:\x00-\x1f\x7f*?"<>|]|[. ]$/.test(p) || Buffer.byteLength(p) > 255 ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) {
    throw new SiteError("文件路径不安全或不受支持：" + relative.slice(0, 120));
  }
  if (parts.includes("__MACOSX") || /^(thumbs\.db|\.DS_Store|desktop\.ini)$/i.test(parts.at(-1))) return null;
  if (parts.some(p => p.startsWith(".") ||
      /^(node_modules|credentials\.json|id_rsa|id_ed25519|docker-compose\.ya?ml)$/i.test(p) ||
      /\.(pem|key|pfx|p12|keystore|env|sqlite3?|sql|bak)$/i.test(p))) {
    throw new SiteError("请先移除隐藏文件、密钥或私有数据：" + relative.slice(0, 120));
  }
  return relative;
}

function zipPath(entry) {
  let raw = entry.fileName;
  // Some Windows ZIP writers omit the UTF-8 flag, or encode names in GBK.
  if (!(entry.generalPurposeBitFlag & 0x800) && !entry.extraFields.some(x => x.id === 0x7075)) {
    for (const encoding of ["utf-8", "gbk"]) {
      try {
        raw = new TextDecoder(encoding, { fatal: true }).decode(entry.fileNameRaw);
        break;
      } catch { /* try the next encoding */ }
    }
  }
  return raw.replaceAll("\\", "/");
}

async function unpack(source, dir, add, limits) {
  let archive;
  try {
    archive = await yauzl.openPromise(source);
    if (archive.entryCount > limits.maxFiles * 3 + 128) throw new SiteError("ZIP 条目过多", 413);
    let checked = 0;
    for await (const entry of archive.eachEntry()) {
      const type = (entry.externalFileAttributes >>> 16) & 0xf000;
      const raw = zipPath(entry);
      if (entry.isEncrypted()) throw new SiteError("请先解除 ZIP 加密");
      if ((type && type !== 0x8000 && type !== 0x4000) || (entry.externalFileAttributes & 0x400)) {
        throw new SiteError("ZIP 含有符号链接或特殊文件");
      }
      if (raw.endsWith("/")) {
        if (raw !== "./") safePath(raw.slice(0, -1));
        if (entry.uncompressedSize) throw new SiteError("ZIP 目录格式异常");
        continue;
      }
      if (type === 0x4000) throw new SiteError("ZIP 文件类型异常");
      const dest = await add(raw, entry.uncompressedSize);
      if (!dest) continue;
      if (checked < entry.uncompressedSize) {
        checked = Math.max(16 * MiB, entry.uncompressedSize);
        await checkSpace(dir, entry.uncompressedSize);
      }
      checked -= entry.uncompressedSize;
      let crc = 0, bytes = 0;
      const verify = meter(chunk => {
        bytes += chunk.length;
        if (bytes > entry.uncompressedSize) throw new SiteError("ZIP 文件长度异常");
        crc = crc32(chunk, crc);
      });
      await pipeline(await archive.openReadStreamPromise(entry), verify, fs.createWriteStream(dest, { flags: "wx" }));
      if (crc !== entry.crc32 || bytes !== entry.uncompressedSize) throw new SiteError("ZIP 内容校验失败，请重新打包");
    }
  } catch (err) {
    if (err instanceof SiteError || ["ENOSPC", "EDQUOT", "EACCES", "EIO"].includes(err.code)) throw err;
    throw new SiteError("ZIP 损坏、路径不安全或压缩格式不支持，请重新打包");
  } finally {
    archive?.close();
  }
}

function selectEntry(paths, requested) {
  const docs = paths.filter(p => DOCUMENT.test(p));
  const html = docs.filter(p => /\.html?$/i.test(p));
  const candidates = html.length ? html : docs;
  if (!candidates.length) throw new SiteError("没有找到 HTML 或 SVG 入口，请上传构建后的静态网页");
  if (requested && candidates.includes(requested)) return requested;
  if (!requested) {
    const indexes = candidates.filter(p => INDEX.test(p));
    const first = indexes.sort((a, b) => a.split("/").length - b.split("/").length);
    if (first.length && (!first[1] || first[0].split("/").length < first[1].split("/").length)) return first[0];
    if (candidates.length === 1) return candidates[0];
  }
  throw new SiteError("请选择站点入口", 422, { code: "ENTRY_REQUIRED", entries: candidates });
}

async function prepareSite(req, dir, limits) {
  const { fields, files } = await receive(req, dir, limits);
  if (fields.mode && !["new", "update"].includes(fields.mode)) throw new SiteError("无效的发布方式");
  const tree = path.join(dir, "tree");
  await fsp.mkdir(tree);
  const paths = new Map();
  let size = 0;
  async function add(raw, bytes) {
    const p = safePath(raw);
    if (!p) return null;
    if (paths.size >= limits.maxFiles) throw new SiteError("站点文件数超过 " + limits.maxFiles, 413);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || (size += bytes) > limits.maxExtractedBytes) {
      throw new SiteError("站点内容超过 " + limits.maxExtractedBytes / MiB + " MiB", 413);
    }
    if (paths.has(p)) throw new SiteError("站点存在重复文件：" + p);
    paths.set(p, bytes);
    const dest = path.join(tree, p);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    return dest;
  }

  const { filename, source } = files[0];
  let defaultName = path.parse(filename).name;
  if (fields.paths !== undefined) {
    let names;
    try { names = JSON.parse(fields.paths); } catch { /* invalid paths handled below */ }
    if (!Array.isArray(names) || names.length !== files.length) throw new SiteError("文件夹路径与文件数量不一致");
    for (const [i, file] of files.entries()) {
      const dest = await add(names[i], file.size);
      if (dest) {
        // On a case-insensitive volume avoid silently replacing another path.
        if (await fsp.stat(dest).catch(err => {
          if (err.code !== "ENOENT") throw err;
        })) throw new SiteError("站点存在重复文件：" + names[i]);
        await fsp.rename(file.source, dest);
      }
    }
    defaultName = names[0].includes("/") ? names[0].split("/")[0] : defaultName;
  } else {
    if (files.length !== 1) throw new SiteError("请每次上传一个站点");
    if (/\.zip$/i.test(filename)) await unpack(source, dir, add, limits);
    else if (DOCUMENT.test(filename)) {
      const dest = await add(filename, files[0].size);
      if (dest) await fsp.rename(source, dest);
    } else throw new SiteError("仅支持 HTML、HTM、SVG、ZIP 或文件夹");
  }

  const entry = selectEntry([...paths.keys()], fields.entry);
  const name = (fields.name?.trim() || defaultName).normalize("NFC");
  if (!name.trim() || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) throw new SiteError("请使用 1 到 200 字的站点名");
  // Strip wrapper directories. If siblings outside the entry folder exist,
  // retain the common root so ../ assets remain usable via a relative redirect.
  let prefix = entry.slice(0, entry.lastIndexOf("/") + 1);
  if (!/(^|\/)(dist|build|out)\/$/i.test(prefix)) {
    for (const p of paths.keys()) {
      while (!p.startsWith(prefix)) prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1);
    }
  }
  let fileCount = 0;
  for (const [p, bytes] of paths) {
    if (p.startsWith(prefix)) fileCount++;
    else size -= bytes;
  }
  return {
    fields, name, tree: path.join(tree, prefix),
    version: { entry: entry.slice(prefix.length), size, fileCount },
  };
}

module.exports = { prepareSite, SiteError };
