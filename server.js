const express = require("express");
const { loginPage, panelPage } = require("./ui");
const { sitesDomain, rp, fixedOrigin, classify } = require("./lib/config").configure(process.env);
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require("@simplewebauthn/server");

const PORT = parseInt(process.env.PORT || "3000", 10);
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, "uploads"));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const RP_NAME = process.env.RP_NAME || "HTML 托管面板";
const SETUP_TOKEN = process.env.SETUP_TOKEN || "";
const CRED_FILE = path.join(DATA_DIR, "credentials.json");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // 单跳反代(1Panel/nginx)取真实域名与协议;多层反代改为对应跳数
const sites = require("./lib/sites").createSites({ uploadDir: UPLOAD_DIR, sitesDomain });

app.use((req, res, next) => {
  const target = classify(req.headers.host);
  if (!target) return res.sendStatus(421);
  if (target.slug) {
    req.siteSlug = target.slug;
    const finish = error => {
      if (res.headersSent) return res.destroy();
      res.sendStatus(error ? 500 : 404);
    };
    return Promise.resolve(sites.serve(req, res, finish)).catch(finish);
  }
  req.adminHostname = target.hostname;
  res.set("Cache-Control", "no-store");
  next();
});

// ---------- 基础安全头 ----------
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  if (req.protocol === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// ---------- 写操作 Origin 校验(防同源托管页面/跨站带 cookie 调接口) ----------
app.use("/api", (req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  // 写操作要求 Origin 必须存在且等于面板自身 host(防 CSRF;与 SameSite=Lax 双保险)
  // 浏览器同源/跨源 POST 必带 Origin;sandbox 托管页 Origin 为 "null" 会被拒
  const o = req.get("origin");
  if (!o) return res.status(403).json({ error: "缺少 Origin 头" });
  if (o !== origin(req)) return res.status(403).json({ error: "跨源请求被拒绝" });
  next();
});

// ---------- 内存限流(认证与上传接口) ----------
function rateLimit(max, windowMs) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const arr = (buckets.get(req.ip) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      buckets.set(req.ip, arr);
      return res.status(429).json({ error: "请求过于频繁,请稍后再试" });
    }
    arr.push(now);
    buckets.set(req.ip, arr);
    capMap(buckets, MAX_BUCKETS);
    next();
  };
}
app.use("/api/webauthn", rateLimit(20, 60 * 1000));
const limitWrites = rateLimit(30, 60 * 1000);
app.use("/api/sites", requireAuth, (req, res, next) => {
  if (!sitesDomain) return res.status(503).json({ error: "请先配置 SITES_DOMAIN" });
  if (["GET", "HEAD"].includes(req.method)) return next();
  limitWrites(req, res, next);
}, sites.router);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));

// ---------- 工具 ----------
const MAX_CHALLENGES = 10000;
const MAX_BUCKETS = 10000;
function capMap(map, max) {
  // 超出上限则删最早 key(Map 保持插入顺序),防内存 DoS
  while (map.size > max) map.delete(map.keys().next().value);
}
function safeTokenEqual(a, b) {
  // 常量时间比较,防时序侧信道
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function legacyFile(name) {
  if (/[/\\:\x00-\x1f]/.test(name) || !/\.(html?|svg)$/i.test(name)) return;
  const file = path.join(UPLOAD_DIR, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile()) return { file, stat };
}

function listFiles() {
  const files = [];
  for (const name of fs.readdirSync(UPLOAD_DIR)) {
    const item = legacyFile(name);
    if (!item) continue;
    files.push({ name, url: "/f/" + encodeURIComponent(name), size: item.stat.size, mtime: item.stat.mtimeMs });
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

// 只有全新安装允许缺少凭证文件。文件一旦出现，损坏或消失应阻止注册。
let initialized = false;
function loadCreds() {
  const stat = fs.lstatSync(CRED_FILE, { throwIfNoEntry: false });
  if (!initialized && !stat && fs.statSync(DATA_DIR).isDirectory()) return [];
  initialized = true;
  if (!stat?.isFile()) throw new Error("通行密钥文件不可用");
  const creds = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
  if (!Array.isArray(creds) || !creds.length || !creds.every(c =>
      typeof c?.id === "string" && c.id && typeof c.publicKey === "string" && c.publicKey &&
      Number.isSafeInteger(c.counter) && c.counter >= 0)) throw new Error("通行密钥文件格式异常");
  return creds;
}
function saveCreds(creds) {
  const tmp = CRED_FILE + "." + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(creds, null, 2), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, CRED_FILE);
    initialized = true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function rpID(req) {
  return rp || req.adminHostname;
}
function origin(req) {
  return fixedOrigin || req.protocol + "://" + req.headers.host.toLowerCase();
}

// ---------- 会话与挑战 ----------
const sessions = new Map(); // sid -> expires(30 天,与 cookie 同寿)
const challenges = new Map(); // challengeKey -> { challenge, expires }
const SESSION_TTL = 30 * 24 * 3600 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of challenges) if (v.expires < now) challenges.delete(k);
  for (const [k, v] of sessions) if (v < now) sessions.delete(k);
}, 60 * 1000).unref();

function secureFlag(req) {
  return origin(req).startsWith("https://") ? "; Secure" : "";
}

function cookieName(req, key) {
  return (secureFlag(req) ? "__Host-" : "") + key;
}
function cookieValue(req, key) {
  const pattern = new RegExp("(?:^|;\\s*)" + cookieName(req, key) + "=([a-f0-9]+)(?:;|$)");
  return (req.headers.cookie || "").match(pattern)?.[1];
}

function makeSession(req, res) {
  const sid = crypto.randomBytes(32).toString("hex");
  sessions.set(sid, Date.now() + SESSION_TTL);
  res.setHeader("Set-Cookie", `${cookieName(req, "wb_sess")}=${sid}; Path=/; HttpOnly; Max-Age=2592000; SameSite=Lax${secureFlag(req)}`);
}

function setChallenge(req, res, challenge) {
  const key = crypto.randomBytes(16).toString("hex");
  challenges.set(key, { challenge, expires: Date.now() + 5 * 60 * 1000 });
  capMap(challenges, MAX_CHALLENGES);
  res.setHeader("Set-Cookie", `${cookieName(req, "wb_chal")}=${key}; Path=/; HttpOnly; Max-Age=300; SameSite=Lax${secureFlag(req)}`);
}

function takeChallenge(req) {
  const key = cookieValue(req, "wb_chal");
  if (!key) return null;
  const rec = challenges.get(key);
  challenges.delete(key);
  return rec && rec.expires > Date.now() ? rec.challenge : null;
}

function authed(req) {
  const key = cookieValue(req, "wb_sess");
  if (!key) return false;
  const exp = sessions.get(key);
  if (!exp) return false;
  if (exp < Date.now()) {
    sessions.delete(key);
    return false;
  }
  return true;
}

function requireAuth(req, res, next) {
  if (authed(req)) return next();
  if (/^\/api(?:\/|$)/i.test(req.originalUrl)) return res.status(401).json({ error: "unauthorized" });
  return res.redirect("/login");
}

// Express 4 不会自动转发异步路由中的异常。
function postAsync(path, handler) {
  app.post(path, (req, res, next) => handler(req, res).catch(next));
}

// ---------- WebAuthn 接口 ----------
app.get("/api/auth/status", (req, res) => {
  const n = loadCreds().length;
  res.json({ passkeys: n, authed: authed(req), setupRequired: n === 0 && !!SETUP_TOKEN });
});

// 首次注册闸门:设置了 SETUP_TOKEN 且尚无密钥时,注册必须带对口令
function setupGate(req, res, creds) {
  if (creds.length === 0 && SETUP_TOKEN && !safeTokenEqual(req.body.token, SETUP_TOKEN)) {
    res.status(403).json({ error: "首次注册口令错误或缺失" });
    return false;
  }
  return true;
}

// 注册:仅当(尚未注册任何密钥)或(已登录)时允许
postAsync("/api/webauthn/register/options", async (req, res) => {
  const creds = loadCreds();
  if (creds.length > 0 && !authed(req)) return res.status(401).json({ error: "unauthorized" });
  if (!setupGate(req, res, creds)) return;
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rpID(req),
    userName: "owner",
    userDisplayName: "Owner",
    attestationType: "none",
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    excludeCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })),
  });
  setChallenge(req, res, options.challenge);
  res.json(options);
});

postAsync("/api/webauthn/register/verify", async (req, res) => {
  const creds = loadCreds();
  if (creds.length > 0 && !authed(req)) return res.status(401).json({ error: "unauthorized" });
  if (!setupGate(req, res, creds)) return;
  const expectedChallenge = takeChallenge(req);
  if (!expectedChallenge) return res.status(400).json({ error: "挑战已过期,请重试" });
  try {
    const verification = await verifyRegistrationResponse({
      response: req.body.attestation,
      expectedChallenge,
      expectedOrigin: origin(req),
      expectedRPID: rpID(req),
    });
    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: "验证失败" });
    }
    const { credential } = verification.registrationInfo;
    if (JSON.stringify(loadCreds()) !== JSON.stringify(creds)) return res.status(409).json({ error: "密钥已变更，请重试" });
    creds.push({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports || [],
      name: (req.body.name || "我的设备").slice(0, 50),
      createdAt: Date.now(),
    });
    saveCreds(creds);
    makeSession(req, res);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: "验证失败" });
  }
});

postAsync("/api/webauthn/login/options", async (req, res) => {
  const options = await generateAuthenticationOptions({
    rpID: rpID(req),
    userVerification: "required", // 登录强制用户验证(指纹/人脸/PIN)
    // 带上已注册凭证 ID,认证器按 ID 匹配,兼容性最好
    allowCredentials: loadCreds().map((c) => ({ id: c.id, transports: c.transports })),
  });
  setChallenge(req, res, options.challenge);
  res.json(options);
});

postAsync("/api/webauthn/login/verify", async (req, res) => {
  const expectedChallenge = takeChallenge(req);
  if (!expectedChallenge) return res.status(400).json({ error: "挑战已过期,请重试" });
  const creds = loadCreds();
  const cred = creds.find((c) => c.id === req.body.assertion?.id);
  if (!cred) return res.status(400).json({ error: "未注册的密钥" });
  try {
    const verification = await verifyAuthenticationResponse({
      response: req.body.assertion,
      expectedChallenge,
      expectedOrigin: origin(req),
      expectedRPID: rpID(req),
      credential: {
        id: cred.id,
        transports: cred.transports,
        publicKey: Buffer.from(cred.publicKey, "base64url"),
        counter: cred.counter,
      },
    });
    if (!verification.verified) return res.status(400).json({ error: "验证失败" });
    if (JSON.stringify(loadCreds()) !== JSON.stringify(creds)) return res.status(409).json({ error: "密钥已变更，请重试" });
    cred.counter = verification.authenticationInfo.newCounter;
    saveCreds(creds);
    makeSession(req, res);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: "验证失败" });
  }
});

app.get("/api/webauthn/credentials", requireAuth, (req, res) => {
  res.json({
    credentials: loadCreds().map((c) => ({ id: c.id, name: c.name, createdAt: c.createdAt })),
  });
});

app.post("/api/webauthn/credentials/delete", requireAuth, (req, res) => {
  let creds = loadCreds();
  if (creds.length <= 1) return res.status(400).json({ error: "至少保留一个通行密钥" });
  const before = creds.length;
  creds = creds.filter((c) => c.id !== req.body.id);
  if (creds.length === before) return res.status(404).json({ error: "not found" });
  saveCreds(creds);
  res.json({ ok: true });
});

function sendPage(res, render) {
  const nonce = crypto.randomBytes(16).toString("base64");
  res.set("Content-Security-Policy",
    `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
  res.send(render(nonce, WEBAUTHN_JS));
}
app.get("/", requireAuth, (req, res) => sendPage(res, panelPage));
app.get("/login", (req, res) => authed(req) ? res.redirect("/") : sendPage(res, loginPage));

app.get("/logout", (req, res) => {
  const key = cookieValue(req, "wb_sess");
  if (key) sessions.delete(key);
  res.setHeader("Set-Cookie", `${cookieName(req, "wb_sess")}=; Path=/; Max-Age=0${secureFlag(req)}`);
  res.redirect("/login");
});

app.get("/api/files", requireAuth, async (req, res, next) => {
  try {
    res.json({ files: listFiles(), sites: await sites.list(), limits: sites.limits, sitesDomain });
  } catch (error) { next(error); }
});

app.post("/api/delete/:name", requireAuth, (req, res) => {
  const item = legacyFile(req.params.name);
  if (!item) return res.status(404).json({ error: "文件不存在" });
  fs.unlinkSync(item.file);
  res.json({ ok: true });
});

app.get("/f/:name", (req, res) => {
  const item = legacyFile(req.params.name);
  if (!item) return res.sendStatus(404);
  res.set("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads");
  res.sendFile(item.file, { dotfiles: "allow" });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) console.error(error.code || error.name, "请求失败，请检查数据目录和凭证文件");
  res.status(status).json({ error: status === 500 ? "服务异常，请检查数据目录和凭证文件" : "请求无效" });
});

// 登录页与面板页共用的 WebAuthn 前端助手
const WEBAUTHN_JS = `
function b64ToBuf(b){const s=b.replace(/-/g,"+").replace(/_/g,"/");const bin=atob(s);const a=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)a[i]=bin.charCodeAt(i);return a.buffer;}
function bufToB64(buf){const a=new Uint8Array(buf);let s="";a.forEach(b=>s+=String.fromCharCode(b));return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");}

async function doRegister(name, token){
  const r = await fetch("/api/webauthn/register/options",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token})});
  if(!r.ok) throw new Error((await r.json()).error || "获取注册选项失败");
  const options = await r.json();
  options.challenge = b64ToBuf(options.challenge);
  options.user.id = b64ToBuf(options.user.id);
  (options.excludeCredentials||[]).forEach(c=>c.id=b64ToBuf(c.id));
  const cred = await navigator.credentials.create({publicKey: options});
  const attestation = {
    id: cred.id, rawId: bufToB64(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: bufToB64(cred.response.clientDataJSON),
      attestationObject: bufToB64(cred.response.attestationObject),
      transports: cred.response.getTransports ? cred.response.getTransports() : [],
    },
    clientExtensionResults: cred.getClientExtensionResults(),
  };
  const v = await fetch("/api/webauthn/register/verify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({attestation,name,token})});
  const d = await v.json();
  if(!v.ok) throw new Error(d.error || "注册失败");
}

async function doLogin(){
  const r = await fetch("/api/webauthn/login/options",{method:"POST"});
  if(!r.ok) throw new Error((await r.json()).error || "获取登录选项失败");
  const options = await r.json();
  options.challenge = b64ToBuf(options.challenge);
  (options.allowCredentials||[]).forEach(c=>c.id=b64ToBuf(c.id));
  const cred = await navigator.credentials.get({publicKey: options});
  const assertion = {
    id: cred.id, rawId: bufToB64(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: bufToB64(cred.response.clientDataJSON),
      authenticatorData: bufToB64(cred.response.authenticatorData),
      signature: bufToB64(cred.response.signature),
      userHandle: cred.response.userHandle ? bufToB64(cred.response.userHandle) : null,
    },
    clientExtensionResults: cred.getClientExtensionResults(),
  };
  const v = await fetch("/api/webauthn/login/verify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({assertion})});
  const d = await v.json();
  if(!v.ok) throw new Error(d.error || "登录失败");
}
`;

if (require.main === module) {
  let n;
  try { n = loadCreds().length; } catch {
    console.error("无法读取通行密钥，请检查 " + CRED_FILE + " 的内容及权限");
    process.exit(1);
  }
  const server = app.listen(PORT, () => {
    console.log(`HTML 托管面板已启动，端口 ${PORT}，已注册 ${n} 个通行密钥`);
    if (!n && !SETUP_TOKEN) console.warn("尚未设置 SETUP_TOKEN，请勿开放首次注册");
  });
  // 限制完整请求的接收时间，给慢速大文件上传留出余量。
  server.requestTimeout = 30 * 60 * 1000;
}
module.exports = app;
