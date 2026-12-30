"use strict";

const express = require("express");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { randomBytes, createHash } = require("node:crypto");
const { prepareSite, SiteError } = require("./site-upload");

const token = () => randomBytes(12).toString("hex");
const ID = /^[a-f0-9]{24}$/;
const MARKER = "html-host-panel-sites-v1";
function makeSlug(name, id, domain) {
  const maxPrefix = Math.min(46, 253 - domain.length - 18);
  if (maxPrefix < 4) throw new SiteError("站点域名过长，请缩短 SITES_DOMAIN");
  const prefix = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "")
    .slice(0, maxPrefix).replace(/-$/, "") || "site";
  return prefix + "-" + id.slice(0, 16);
}
const remove = dir => fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
const cleanup = dir => remove(dir).catch(err => console.warn("站点文件清理失败", err.code));

function positive(key, fallback, unit = 1) {
  const n = Number(process.env[key] || fallback);
  if (!Number.isSafeInteger(n) || n <= 0 || !Number.isSafeInteger(n * unit)) throw new Error(key + " 必须为正整数");
  return n * unit;
}

function directory(dir) {
  try { fs.mkdirSync(dir); } catch (err) { if (err.code !== "EEXIST") throw err; }
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("站点存储目录异常：" + dir);
}

function initialize(root, temp, store) {
  directory(root);
  const marker = path.join(root, "format");
  if (!fs.readdirSync(root).length) fs.writeFileSync(marker, MARKER, { flag: "wx" });
  if (!fs.existsSync(marker) || !fs.lstatSync(marker).isFile() || fs.readFileSync(marker, "utf8") !== MARKER) {
    throw new Error("已有 .sites 目录格式不明，请先备份并核实目录");
  }
  directory(temp);
  directory(store);
  const records = new Map();
  for (const id of fs.readdirSync(store)) {
    if (!ID.test(id)) continue;
    const dir = path.join(store, id);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error("站点目录异常");
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    meta.slug ||= id;
    if (meta.id !== id || !meta.current || !fs.lstatSync(path.join(dir, "versions")).isDirectory()) {
      throw new Error("站点索引异常：" + id);
    }
    for (const v of [meta.current, meta.previous].filter(Boolean)) {
      if (!ID.test(v.id) || !fs.lstatSync(path.join(dir, "versions", v.id)).isDirectory()) {
        throw new Error("站点版本丢失：" + id);
      }
    }
    records.set(id, meta);
  }
  return records;
}

function createSites({ uploadDir, sitesDomain }) {
  const limits = {
    maxUploadBytes: positive("MAX_UPLOAD_MB", 512, 1024 ** 2),
    maxExtractedBytes: positive("MAX_EXTRACTED_MB", 2048, 1024 ** 2),
    maxFiles: positive("MAX_SITE_FILES", 10000),
  };
  const root = path.resolve(uploadDir, ".sites");
  const temp = path.join(root, "tmp");
  const store = path.join(root, "sites");
  const records = initialize(root, temp, store);
  const domains = new Map([...records.values()].map(site => [site.slug, site.id]));
  const router = express.Router();
  const versionDir = (id, version) => path.join(store, id, "versions", version.id);
  const url = slug => sitesDomain ? "https://" + slug + "." + sitesDomain + "/" : "";
  function describe({ id, name, slug, mtime, current, previous }) {
    const { size, fileCount, entry } = current;
    return { id, name, slug, url: url(slug), size, mtime, fileCount, entry, hasPrevious: !!previous };
  }
  async function list() {
    return [...records.values()].map(describe).sort((a, b) => b.mtime - a.mtime);
  }
  function lookup(id) {
    if (!records.has(id)) throw new SiteError("站点不存在", 404);
    return records.get(id);
  }

  // One process owns this volume. Only serialize commits, never network uploads.
  async function recover() {
    for (const name of await fsp.readdir(temp)) {
      if (/^(upload|delete|meta)-[0-9a-f]{24}$/.test(name)) await cleanup(path.join(temp, name));
    }
    for (const { id, current, previous } of records.values()) {
      const dir = path.join(store, id, "versions");
      for (const name of await fsp.readdir(dir)) {
        if (ID.test(name) && name !== current.id && name !== previous?.id) await cleanup(path.join(dir, name));
      }
    }
  }
  let queue = recover().catch(err => console.warn("站点暂存区清理失败", err.code));
  const ready = queue;
  function commit(action) {
    const work = queue.then(action);
    queue = work.catch(() => {});
    return work;
  }

  async function switchVersion(meta) {
    const file = path.join(temp, "meta-" + token());
    try {
      await fsp.writeFile(file, JSON.stringify(meta), { flag: "wx" });
      await fsp.rename(file, path.join(store, meta.id, "meta.json"));
      records.set(meta.id, meta);
    } finally {
      await cleanup(file);
    }
  }

  async function publish({ name, fields, tree, version }, dir) {
    const existing = fields.mode === "update" ? lookup(fields.targetId) : null;
    if (!fields.mode) {
      const match = (await list()).find(site => site.name === name);
      if (match) throw new SiteError("已有同名站点，请选择更新或另建", 409, { code: "NAME_CONFLICT", site: match });
    }
    const id = existing?.id || token();
    const slug = existing?.slug || makeSlug(name, id, sitesDomain);
    if (!existing && domains.has(slug)) throw new SiteError("站点地址冲突，请重新发布", 409);
    const meta = {
      slug,
      id, name: existing && !fields.name?.trim() ? existing.name : name, mtime: Date.now(),
      current: { ...version, id: token() }, previous: existing?.current || null,
    };
    if (!existing) {
      const staged = path.join(dir, "new");
      await fsp.mkdir(path.join(staged, "versions"), { recursive: true });
      await fsp.rename(tree, path.join(staged, "versions", meta.current.id));
      await fsp.writeFile(path.join(staged, "meta.json"), JSON.stringify(meta));
      await fsp.rename(staged, path.join(store, id));
      records.set(id, meta);
      domains.set(slug, id);
    } else {
      const dest = versionDir(id, meta.current);
      await fsp.rename(tree, dest);
      try { await switchVersion(meta); }
      catch (err) { await cleanup(dest); throw err; }
      if (existing.previous) await cleanup(versionDir(id, existing.previous));
    }
    return describe(meta);
  }

  function endpoint(handler) {
    return async (req, res) => {
      try {
        await ready;
        res.json({ ok: true, ...await handler(req) });
      } catch (err) {
        req.resume();
        if (err instanceof SiteError) return res.status(err.status).json({ error: err.message, ...err.details });
        if (["ENOSPC", "EDQUOT"].includes(err.code)) return res.status(507).json({ error: "服务器磁盘空间不足" });
        if (["ENOTDIR", "EEXIST", "EISDIR"].includes(err.code)) return res.status(400).json({ error: "文件路径存在冲突" });
        console.error("站点操作失败", err.code || err.message);
        res.status(500).json({ error: "站点操作失败，请检查服务器存储和目录权限" });
      }
    };
  }

  router.post("/upload", endpoint(async req => {
    if (!sitesDomain) throw new SiteError("请先配置站点域名和通配 HTTPS 证书", 503);
    const dir = path.join(temp, "upload-" + token());
    await fsp.mkdir(dir);
    try {
      const prepared = await prepareSite(req, dir, limits);
      return { site: await commit(() => publish(prepared, dir)) };
    } finally {
      await cleanup(dir);
    }
  }));
  router.post("/:id/rollback", endpoint(req => commit(async () => {
    const old = lookup(req.params.id);
    if (!old.previous) throw new SiteError("暂无可回退的版本", 409);
    const meta = { ...old, current: old.previous, previous: old.current, mtime: Date.now() };
    await switchVersion(meta);
    return { site: describe(meta) };
  })));
  router.post("/:id/delete", endpoint(req => commit(async () => {
    const { id, slug } = lookup(req.params.id);
    const trash = path.join(temp, "delete-" + token());
    await fsp.rename(path.join(store, id), trash);
    records.delete(id);
    domains.delete(slug);
    await cleanup(trash);
    return {};
  })));

  function serve(req, res, next) {
    const meta = sitesDomain && records.get(domains.get(req.siteSlug));
    if (!meta || !["GET", "HEAD"].includes(req.method)) return next();
    let relative;
    try { relative = decodeURIComponent(req.path).slice(1).normalize("NFC"); }
    catch { return res.sendStatus(400); }
    if (relative.startsWith("/") || relative.includes("\\") || relative.includes(":") || relative.includes("\0") ||
        relative.split("/").some(p => p.startsWith("."))) return next();
    res.set("Cache-Control", "no-store");
    if (!relative && meta.current.entry.includes("/")) {
      return res.redirect(302, "/" + meta.current.entry.split("/").map(encodeURIComponent).join("/") + req.url.slice(req.path.length));
    }
    if (!relative) relative = meta.current.entry;
    else if (relative.endsWith("/")) relative += "index.html";
    const base = versionDir(meta.id, meta.current);
    res.set("Cache-Control", "no-cache");
    res.set("ETag", '"' + createHash("sha256").update(meta.current.id + relative).digest("base64url") + '"');
    res.set("X-Content-Type-Options", "nosniff");
    if (/\.mjs$/i.test(relative)) res.type("application/javascript");
    if (/\.wasm$/i.test(relative)) res.type("application/wasm");
    res.sendFile(relative, { root: base, dotfiles: "deny", lastModified: false }, err => {
      if (!err) return;
      if (res.headersSent) return next(err);
      if (err.code === "EISDIR" && !req.path.endsWith("/")) {
        res.set("Cache-Control", "no-store");
        res.removeHeader("ETag");
        return res.redirect(302, "/" + relative.split("/").map(encodeURIComponent).join("/") + "/" + req.url.slice(req.path.length));
      }
      if (err.status === 404 || err.status === 403 || err.code === "ENOENT") return next();
      next(err);
    });
  }
  return { router, serve, list, limits };
}

module.exports = { createSites };
