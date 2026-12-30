const fs = require("node:fs");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname, file), "utf8");

const css = read("style.css");
const base = read("common.js");
const login = read("login.js");
const panel = read("panel.js");

const paths = {
  mark: "M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  moon: "M21 14A9 9 0 0 1 10 3a8 8 0 0 0 11 11Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  key: "M10 11a6 6 0 1 1 3 3l-3 3H7v3H3v-4ZM17 7h.1",
  exit: "M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5",
  upload: "M12 16V3M6 9l6-6 6 6M3 15v4q0 2 2 2h14q2 0 2-2v-4",
  folder: "M3 6q0-2 2-2h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2ZM3 10h18",
  file: "M5 3h9l5 5v13H5ZM14 3v6h5M9 14h6m-6 3h4",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18Z",
  copy: "M9 9h12v12H9ZM15 6V3H3v12h3",
  open: "M14 4h6v6m0-6-10 10M9 5H4v15h15v-5",
  more: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  close: "M6 6l12 12M18 6 6 18",
  back: "M4 10h11a5 5 0 1 1 0 10h-4M9 5l-5 5 5 5",
  trash: "M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15M10 10v7m4-7v7"
};
const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24"><use href="#i-${name}"/></svg>`;
const symbols = Object.entries(paths).map(([name,d]) =>
  `<symbol id="i-${name}" viewBox="0 0 24 24"><path d="${d}"/></symbol>`).join("");
const theme = `<button id="theme" class="plain" aria-label="切换主题" title="切换主题">${icon("moon")}${icon("sun")}</button>`;
const brand = `<span class="mark">${icon("mark")}</span>HTML 托管`;

function page(nonce, helpers, body, script, title) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${css}</style>
<script nonce="${nonce}">try{document.documentElement.dataset.theme=localStorage.theme||""}catch{}</script>
</head><body><svg width="0" height="0" style="position:absolute" aria-hidden="true">${symbols}</svg>
${body}<script nonce="${nonce}">
${helpers}
${base}
${script}
</script></body></html>`;
}

function loginPage(nonce, helpers) {
  return page(nonce, helpers, `<main class="login">${theme}
<form id="login" class="card">
<h1>${brand}</h1><p id="sub">正在检查通行密钥…</p>
<input id="token" type="password" aria-label="首次注册口令" autocomplete="off" placeholder="首次注册口令" hidden>
<button class="primary" disabled id="go">${icon("key")}<span>请稍候</span></button>
<div role="alert" class="danger" id="err"></div></form></main>`, login, "登录 · HTML 托管");
}

function panelPage(nonce, helpers) {
  return page(nonce, helpers, `<header><nav>
<h1>${brand}</h1>
<button class="plain" id="keys" aria-label="通行密钥" title="通行密钥">${icon("key")}<span>通行密钥</span></button>
${theme}<a class="plain" href="/logout" aria-label="退出登录" title="退出登录">${icon("exit")}</a>
</nav></header>
<main class="panel">
<section id="drop" class="card">
<div class="badge">${icon("upload")}</div>
<h2 id="heading">拖放文件或文件夹到这里</h2>
<p id="hint">支持 HTML、SVG、ZIP 或完整站点文件夹，也可直接粘贴文件</p>
<div class="actions">
<button class="primary" id="choose" disabled>${icon("file")}选择文件 / ZIP</button>
<button id="directory" disabled>${icon("folder")}选择文件夹</button>
<button id="cancel" hidden>取消更新</button></div>
<input hidden type="file" id="picker" multiple accept=".html,.htm,.svg,.zip">
<input hidden type="file" id="folder" webkitdirectory multiple>
<small id="limits"></small>
<div id="progress" hidden><div role="status"></div><progress max="100"></progress></div>
</section>
<div id="published" role="status"></div><div id="errors" role="alert"></div>
<section>
<div class="toolbar"><h2>托管列表 <span id="count"></span></h2>
<label>${icon("search")}<input id="search" type="search" placeholder="搜索名称或地址" aria-label="搜索名称或地址"></label>
<select id="type" aria-label="类型筛选"><option value="">全部类型</option><option value="single">单文件站点</option><option value="multi">多文件站点</option><option value="old">旧文件</option></select>
</div>
<div class="card" id="list">正在加载…</div>
</section></main>
<dialog id="credentials"><div class="line"><h2>通行密钥</h2><button class="plain" aria-label="关闭">${icon("close")}</button></div>
<div id="keyList"></div><form id="add"><input placeholder="设备名称" aria-label="设备名称" maxlength="60"><button class="primary">添加此设备</button></form>
<div role="alert" class="danger"></div></dialog>
<dialog id="ask"></dialog>
<div id="toast" role="status" hidden></div>`, panel, "HTML 托管面板");
}
module.exports = {loginPage, panelPage};
