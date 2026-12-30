"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const express = require("express");
const { unsigned: crc32 } = require("buffer-crc32");
const { deflateRawSync } = require("node:zlib");
const { createSites } = require("../lib/sites");

async function setup(t, sitesDomain = "pages.example.test") {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-test-"));
  const sites = createSites({ uploadDir, sitesDomain });
  const app = express();
  app.use("/api/sites", sites.router);
  app.use("/:slug", (req, res, next) => {
    req.siteSlug = req.params.slug;
    sites.serve(req, res, next);
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(uploadDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = (p, options) => fetch("http://127.0.0.1:" + server.address().port + "/" + p, options);
  async function post(p, body, status = 200) {
    const r = await request("api/sites/" + p, { method: "POST", body });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  }
  function upload(files, fields = {}, status) {
    const body = new FormData();
    for (const [filename, content] of files) body.append("files", new Blob([content]), filename);
    for (const [key, value] of Object.entries(fields)) body.append(key, value);
    return post("upload", body, status);
  }
  return { sites, request, upload, post, uploadDir, sitesDomain };
}

// Small independent ZIP fixture, including UTF-8 names and DEFLATE.
function zip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, value, mode = 0x81a4, badCrc] of entries) {
    const filename = Buffer.from(name);
    const data = Buffer.from(value);
    const packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(badCrc ? 0 : crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(0x0314, 4);
    local.copy(header, 6, 4);
    header.writeUInt16LE(mode, 40);
    header.writeUInt32LE(offset, 42);
    central.push(header, filename);
    locals.push(local, filename, packed);
    offset += local.length + filename.length + packed.length;
  }
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(entries.length, 8);
  footer.writeUInt16LE(entries.length, 10);
  footer.writeUInt32LE(Buffer.concat(central).length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, footer]);
}

test("legacy name, duplicate, stable updates, restart, rollback, delete", async t => {
  const { upload, post, request, sites, uploadDir, sitesDomain } = await setup(t);
  const old = path.join(uploadDir, "报告.html");
  await fs.writeFile(old, "old");
  const send = (content, fields, status) => upload([["报告.html", content]], fields, status);
  const { site } = await send("one");
  assert.equal(site.name, "报告");
  assert.equal(site.url, "https://" + site.slug + "." + sitesDomain + "/");
  assert.equal((await send("two", {}, 409)).code, "NAME_CONFLICT");
  assert.notEqual((await send("other", { mode: "new" })).site.slug, site.slug);
  const options = { mode: "update", targetId: site.id };
  await send("two", options);
  const last = await send("three", options);
  assert.equal(last.site.url, site.url);
  assert.equal(last.site.hasPrevious, true);
  assert.equal(await (await request(site.slug + "/")).text(), "three");
  const versions = path.join(uploadDir, ".sites", "sites", site.id, "versions");
  assert.equal((await fs.readdir(versions)).length, 2);
  await post(site.id + "/rollback");
  assert.equal(await (await request(site.slug + "/")).text(), "two");
  assert.deepEqual(await createSites({ uploadDir, sitesDomain }).list(), await sites.list());
  await post(site.id + "/delete");
  assert.equal((await request(site.slug + "/")).status, 404);
  assert.equal(await fs.readFile(old, "utf8"), "old");
});

test("ZIP dist root, Unicode, module types and isolated paths", async t => {
  const { upload, request } = await setup(t);
  const bytes = zip([["包/dist/index.html", "index"], ["包/dist/assets/模块.mjs", "export default 1"],
    ["包/dist/data.json", "{}"], ["包/dist/目录/index.html", "inner"]]);
  const { site } = await upload([["打包.zip", bytes]]);
  const read = p => request(site.slug + "/" + p);
  assert.equal(await (await read("")).text(), "index");
  assert.equal(await (await read("目录/")).text(), "inner");
  assert.match((await read("assets/模块.mjs")).headers.get("content-type"), /javascript/);
  assert.deepEqual(await (await read("data.json")).json(), {});
  for (const p of [".sites/format", "meta.json", "..%2Fmeta.json", "assets%5C模块.mjs", "api/files"]) {
    assert.equal((await read(p)).status, 404);
  }
});

test("folder entry selection preserves paths and rejects duplicate names", async t => {
  const { upload, request } = await setup(t);
  const files = [["甲.htm", "a"], ["乙.html", "b"], ["X.png", "x"]];
  const paths = ["网站/甲.htm", "网站/乙.html", "网站/images/X.png"];
  const fields = { paths: JSON.stringify(paths) };
  const prompt = await upload(files, fields, 422);
  assert.equal(prompt.code, "ENTRY_REQUIRED");
  assert.deepEqual(prompt.entries, paths.slice(0, 2));
  const { site } = await upload(files, { ...fields, entry: paths[1] });
  assert.equal(site.name, "网站");
  assert.equal(await (await request(site.slug + "/")).text(), "b");
  assert.equal(await (await request(site.slug + "/images/X.png")).text(), "x");
  await upload(files, { paths: JSON.stringify(["a", "a", "b"]) }, 400);
});

test("invalid ZIP, symlink, private files and traversal never replace a live site", async t => {
  const { upload, request, uploadDir } = await setup(t);
  const { site } = await upload([["index.html", "live"]]);
  for (const bad of [
    zip([["../outside", "x"]]), zip([["..\\outside", "x"]]), zip([["C:\\file", "x"]]),
    zip([[".env", "x"]]), zip([["link", "y", 0xa1ff]]),
    zip([["index.html", "corrupted", undefined, true]]), zip([["index.html", "truncated"]]).subarray(0, -8),
  ]) {
    await upload([["bad.zip", bad]], { mode: "update", targetId: site.id }, 400);
  }
  assert.equal(await (await request(site.slug + "/")).text(), "live");
  assert.deepEqual(await fs.readdir(path.join(uploadDir, ".sites", "tmp")), []);
});

test("concurrent uploads serialize duplicate checks", async t => {
  const { upload, sites } = await setup(t);
  const attempts = await Promise.allSettled([upload([["a.svg", "a"]]), upload([["a.svg", "b"]])]);
  assert.equal(attempts.filter(x => x.status === "fulfilled").length, 1);
  assert.match(attempts.find(x => x.status === "rejected").reason.message, /NAME_CONFLICT/);
  assert.equal((await sites.list()).length, 1);
});

test("domain required", async t => {
  const { upload } = await setup(t, "");
  await upload([["index.html", "a"]], {}, 503);
});

test("count, aggregate size and expanded size limits", async t => {
  const keys = ["MAX_UPLOAD_MB", "MAX_EXTRACTED_MB", "MAX_SITE_FILES"];
  const before = keys.map(k => process.env[k]);
  const { upload, request } = await (async () => {
    try {
      Object.assign(process.env, { MAX_UPLOAD_MB: "1", MAX_EXTRACTED_MB: "1", MAX_SITE_FILES: "2" });
      return await setup(t);
    } finally {
      keys.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
    }
  })();
  await upload([["a.html", "a"], ["b.html", "b"], ["c.html", "c"]], {}, 413);
  await upload([["a.html", Buffer.alloc(600000)], ["b.html", Buffer.alloc(600000)]], {}, 413);
  await upload([["a.zip", zip([["index.html", Buffer.alloc(1200000)]])]], {}, 413);
  await upload([["a.html", Buffer.alloc(1024 ** 2)]]);
  async function* chunked(n, complete) {
    yield '--testboundary\r\nContent-Disposition: form-data; name="files"; filename="test.html"\r\n\r\n';
    for (let i = 0; i < n; i++) yield Buffer.alloc(65536);
    if (complete) yield "\r\n--testboundary--\r\n";
  }
  for (const [n, complete, status] of [[17, true, 413], [1, false, 400]]) {
    const response = await request("api/sites/upload", {
      method: "POST", body: chunked(n, complete), duplex: "half",
      headers: { "Content-Type": "multipart/form-data; boundary=testboundary" },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, status);
    assert.ok((await response.json()).error);
  }
});

test("Windows ZIP, two sites with identical /assets URLs, same-size replacements", async t => {
  const { upload, request } = await setup(t);
  const publish = (name, text, options) => upload([[name + ".zip", zip([
    ["网页 包\\dist\\index.html", '<script type="module" src="/assets/测试 a.js"></script>'],
    ["网页 包\\dist\\assets\\测试 a.js", text],
    ["网页 包\\README.txt", "unpublished"],
  ])]], options);
  const a = (await publish("Resume v1", "one")).site;
  const b = (await publish("简历", "two")).site;
  assert.equal(a.fileCount, 2);
  assert.match(a.slug, /^resume-v1-[a-f0-9]+$/);
  assert.match(b.slug, /^site-[a-f0-9]+$/);
  const read = (site, opts) => request(site.slug + "/assets/测试 a.js", opts);
  const first = await read(a);
  assert.equal(await first.text(), "one");
  assert.equal(await (await read(b)).text(), "two");
  assert.equal((await request(a.slug + "/README.txt")).status, 404);
  const tag = first.headers.get("etag");
  assert.ok(tag);
  const refreshed = (await publish("renamed", "new", { mode: "update", targetId: a.id })).site;
  assert.equal(refreshed.slug, a.slug);
  const latest = await read(a, { headers: { "If-None-Match": tag } });
  assert.equal(await latest.text(), "new");
  assert.notEqual(latest.headers.get("etag"), tag);
  assert.equal((await request(a.slug + "/%2Fassets", { redirect: "manual" })).status, 404);
});

test("nested entry keeps shared sibling assets and redirects without caching", async t => {
  const { upload, request } = await setup(t);
  const { site } = await upload([["site.zip", zip([
    ["包/pages/index.html", "../assets/a.png"], ["包/assets/a.png", "image"],
  ])]]);
  const redirect = await request(site.slug + "/?x=1", { redirect: "manual" });
  assert.equal(redirect.headers.get("location"), "/pages/index.html?x=1");
  assert.equal(redirect.headers.get("cache-control"), "no-store");
  assert.equal(await (await request(site.slug + "/assets/a.png")).text(), "image");
});

test("many tiny folder members use a single writer and preserve order", async t => {
  const { upload, request } = await setup(t);
  const files = [["index.html", "homepage"], ...Array.from({ length: 180 }, (_, i) => [i + ".txt", String(i)])];
  const paths = files.map(([p]) => "文件夹/" + p);
  const { site } = await upload(files, { paths: JSON.stringify(paths) });
  assert.equal(site.fileCount, files.length);
  assert.equal(await (await request(site.slug + "/179.txt")).text(), "179");
});
