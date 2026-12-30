const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { configure } = require("../lib/config");
const ORIGIN = "https://admin.example.test";
const RP_ID = "admin.example.test";
const SITES_DOMAIN = "sites.example.test";

test("分域配置拒绝缺失、冲突和通配符", () => {
  for (const invalid of [{ ORIGIN }, { RP_ID }, { ORIGIN, RP_ID, SITES_DOMAIN: "*.sites.test" },
    { ORIGIN, RP_ID, SITES_DOMAIN: "example.test" }, { ORIGIN, RP_ID: "another.test" }]) {
    assert.throws(() => configure({ SITES_DOMAIN, ...invalid }));
  }
  assert.ok(configure({}).classify("localhost:3000"));
  assert.ok(configure({ ORIGIN, RP_ID: "example.test", SITES_DOMAIN }).classify(RP_ID));
  for (const suffix of [RP_ID, "nested." + RP_ID]) {
    const { classify } = configure({ ORIGIN, RP_ID, SITES_DOMAIN: suffix });
    assert.equal(classify(RP_ID).hostname, RP_ID);
    assert.equal(classify("abc." + suffix).slug, "abc");
  }
  const local = configure({ ORIGIN: "http://localhost:3000", RP_ID: "localhost", SITES_DOMAIN: "sites.localhost" });
  assert.equal(local.classify("localhost:3001"), null);
  assert.equal(local.classify("one.sites.localhost:3000").slug, "one");
});

async function start(t, sitesDomain = SITES_DOMAIN) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-panel-"));
  const config = { ORIGIN, RP_ID, SITES_DOMAIN: sitesDomain, SETUP_TOKEN: "setup",
    DATA_DIR: path.join(dir, "data"), UPLOAD_DIR: path.join(dir, "uploads") };
  const saved = { ...process.env };
  Object.assign(process.env, config);
  delete require.cache[require.resolve("../server")];
  const app = require("../server");
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const key of Object.keys(config)) {
      if (saved[key] == null) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  function call(route, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port: server.address().port, path: route, method: body ? "POST" : "GET",
        headers: { host: RP_ID, origin: ORIGIN, "content-type": "application/json", ...headers }
      }, res => {
        let data = "";
        res.setEncoding("utf8").on("data", chunk => data += chunk).on("end", () => {
          resolve({ status: res.statusCode, headers: res.headers, data,
            cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] });
        });
      });
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  }
  return { call, uploads: config.UPLOAD_DIR, file: path.join(config.DATA_DIR, "credentials.json") };
}

// 生成临时 ES256 凭证，按旧版 JSON 格式存入公钥，用签名断言跑真实登录校验。
async function login({ call, file }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x, "base64url"),
    Buffer.from("225820", "hex"), Buffer.from(y, "base64url")]);
  const id = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(file, JSON.stringify([{ id, publicKey: cose.toString("base64url"), counter: 0, transports: [] }]));
  const options = await call("/api/webauthn/login/options", {});
  const { challenge, rpId } = JSON.parse(options.data);
  assert.equal(rpId, RP_ID);
  const hash = data => crypto.createHash("sha256").update(data).digest();
  const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN }));
  const auth = Buffer.concat([hash(rpId), Buffer.from([5, 0, 0, 0, 1])]);
  const signature = crypto.sign("sha256", Buffer.concat([auth, hash(client)]), privateKey);
  const assertion = { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
    authenticatorData: auth.toString("base64url"), clientDataJSON: client.toString("base64url"),
    signature: signature.toString("base64url")
  } };
  const session = await call("/api/webauthn/login/verify", { assertion }, { cookie: options.cookie });
  assert.equal(session.status, 200, session.data);
  assert.match(session.cookie, /^__Host-wb_sess=/);
  assert.match(session.headers["set-cookie"][0], /Secure/);
  assert.equal(JSON.parse(fs.readFileSync(file))[0].counter, 1);
  return { cookie: session.cookie };
}

test("按 Host 分流，站点和陌生域都不能进入管理路由", async t => {
  const { call } = await start(t);
  for (const host of ["other.test", SITES_DOMAIN, "a.b." + SITES_DOMAIN, RP_ID + ":9999"]) {
    assert.equal((await call("/login", null, { host, "x-forwarded-host": RP_ID })).status, 421);
  }
  for (const route of ["/", "/login", "/api/auth/status", "/f/test.html"]) {
    const response = await call(route, null, { host: "abc." + SITES_DOMAIN, "x-forwarded-host": RP_ID });
    assert.equal(response.status, 404);
  }
  const page = await call("/login");
  const nonce = page.headers["content-security-policy"].match(/'nonce-([^']+)'/)[1];
  assert.ok(page.data.includes('nonce="' + nonce + '"'));
  assert.equal((await call("/api/sites", {})).status, 401);
  assert.equal((await call("/api/upload", {})).status, 404);
  for (const origin of ["", "null", "http://" + RP_ID, "https://a." + SITES_DOMAIN]) {
    assert.equal((await call("/api/sites", {}, { origin })).status, 403);
  }
});

test("旧凭证登录、列表、沙箱及删除，未配置站点域仍可使用", async t => {
  const ctx = await start(t, "");
  const { uploads, call } = ctx;
  const session = await login(ctx);
  for (const name of ["首页.htm", "a.html", "b.svg", "hidden.txt"]) fs.writeFileSync(path.join(uploads, name), "OK");
  fs.mkdirSync(path.join(uploads, "dir.html"));
  if (process.platform !== "win32") fs.symlinkSync(ctx.file, path.join(uploads, "link.html"));
  const list = JSON.parse((await call("/api/files", null, session)).data);
  assert.equal(list.sitesDomain, "");
  assert.deepEqual(list.files.map(f => f.name).sort(), ["a.html", "b.svg", "首页.htm"]);
  assert.equal((await call("/api/sites", {}, session)).status, 503);
  for (const item of list.files) {
    const file = await call(item.url);
    assert.equal(file.data, "OK");
    assert.match(file.headers["content-security-policy"], /^sandbox /);
    assert.doesNotMatch(file.headers["content-security-policy"], /allow-same-origin/);
  }
  for (const bad of ["..%2Fa.html", "..%5Ca.html", "dir.html", "link.html", "hidden.txt"]) {
    assert.equal((await call("/f/" + bad)).status, 404);
    assert.equal((await call("/api/delete/" + bad, {}, session)).status, 404);
  }
  assert.equal((await call("/api/delete/a.html", {})).status, 401);
  assert.equal((await call("/api/delete/a.html", {}, session)).status, 200);
  assert.equal((await call("/f/a.html")).status, 404);
});

test("首次注册、异常凭证及认证限流", async t => {
  const { call, file } = await start(t);
  const route = "/api/webauthn/register/options";
  assert.equal((await call(route, {})).status, 403);
  assert.equal((await call(route, { token: "setup" })).status, 200);
  for (const invalid of ["{", "[]", "{}", "[{}]", null]) {
    if (invalid) fs.writeFileSync(file, invalid);
    else fs.unlinkSync(file);
    assert.equal((await call(route, { token: "setup" })).status, 500);
  }
  for (let i = 7; i < 20; i++) await call("/api/webauthn/credentials");
  assert.equal((await call(route, {})).status, 429);
});
