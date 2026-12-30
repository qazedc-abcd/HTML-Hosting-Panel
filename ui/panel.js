let items = [], limits, enabled = false, busy = false, target = null, timer;
const list = $("#list"), drop = $("#drop"), keys = $("#credentials");
const fmtTime = t => new Date(t).toLocaleString("zh-CN", {
  year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit"
});
function size(bytes) {
  const unit = Math.max(0, Math.min(3, Math.floor(Math.log2(bytes || 1) / 10)));
  return Number((bytes / 1024 ** unit).toFixed(1)) + " " + ["B","KB","MB","GB"][unit];
}
function el(tag, cls = "", text = "") {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function symbol(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}
function button(label, action, icon, cls = "plain", show = !icon) {
  const b = el("button", cls, show ? label : "");
  b.title = label;
  b.setAttribute("aria-label", label);
  if (icon) b.prepend(symbol(icon));
  b.onclick = action;
  return b;
}
function toast(text) {
  clearTimeout(timer);
  $("#toast").textContent = text;
  $("#toast").hidden = false;
  timer = setTimeout(() => $("#toast").hidden = true, 2500);
}
function report(error) {
  const line = el("div", "line", message(error));
  line.append(button("关闭", () => line.remove(), "close"));
  $("#errors").append(line);
  if (!busy) line.scrollIntoView({block:"nearest"});
}
function ask(title, description, choices, field) {
  return new Promise(resolve => {
    const modal = $("#ask"), actions = el("div","actions");
    modal.replaceChildren(el("h2","",title), el("p","",description));
    if (field) modal.append(field);
    modal.append(actions);
    modal.returnValue = "";
    actions.append(button("取消", () => modal.close(), null, ""));
    for (const [key,label,cls] of choices) {
      actions.append(button(label, () => modal.close(key), null, cls ?? "primary"));
    }
    modal.onclose = () => resolve(modal.returnValue);
    modal.showModal();
  });
}

async function load() {
  const data = await api("files");
  items = [...data.sites.map(s => ({...s,type:"site"})), ...data.files.map(f => ({...f,type:"old"}))]
    .sort((a,b) => b.mtime - a.mtime);
  limits = data.limits;
  enabled = Boolean(data.sitesDomain);
  $("#limits").textContent = enabled ?
    "上传 " + size(limits.maxUploadBytes) + " · 解压后 " + size(limits.maxExtractedBytes) + " · " + limits.maxFiles.toLocaleString("zh-CN") + " 个文件" : "";
  refresh();
  render();
}
function render() {
  const query = $("#search").value.trim().toLowerCase(), type = $("#type").value;
  const visible = items.filter(i => (!type || (i.type === "old" ? "old" : i.fileCount === 1 ? "single" : "multi") === type) &&
    (i.name + " " + (i.url || "")).toLowerCase().includes(query));
  $("#count").textContent = visible.length;
  list.replaceChildren();
  if (!visible.length) {
    const empty = el("div","empty"), badge = el("div","badge");
    badge.append(symbol(items.length ? "search" : "globe"));
    empty.append(badge, items.length ? "没有符合条件的结果" : "暂无托管内容");
    list.append(empty);
  }
  for (const item of visible) list.append(row(item));
}
function row(item) {
  const site = item.type === "site";
  const row = el("article","row"), badge = el("div","badge"), info = el("div","info");
  badge.append(symbol(site ? "globe" : "file"));
  const name = el("strong","",item.name);
  name.title = item.name;
  info.append(name);
  const stats = el("div","stats"), controls = el("div","controls");
  const detail = (site ? item.fileCount === 1 ? "单文件站点" : "多文件站点 · " + item.fileCount + " 个文件" : "旧文件") + " · " + size(item.size);
  stats.append(el("div","meta",detail),el("div","meta",fmtTime(item.mtime)));
  let url;
  try {
    if (item.url && (!site || enabled)) url = new URL(item.url, location.origin);
  } catch {}
  if (url && ["http:","https:"].includes(url.protocol)) {
    const address = el("span","url",site ? url.host : item.url);
    address.title = url.href;
    info.append(address);
    const open = el("a","plain");
    open.href = url.href;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.title = "打开";
    open.setAttribute("aria-label","打开");
    open.append(symbol("open"));
    controls.append(button("复制链接",async () => {
      try { await navigator.clipboard.writeText(url.href); toast("链接已复制"); }
      catch { prompt("请手动复制链接", url.href); }
    },"copy"),open);
  }
  info.append(el("div","meta compact",detail + " · " + fmtTime(item.mtime)));
  if (site && enabled) {
    const update = button("更新",() => {
      target = item;
      refresh();
      drop.scrollIntoView({block:"center"});
      $("#choose").focus();
    },null,"update");
    update.disabled = busy;
    controls.append(update);
  }
  const more = el("details"), summary = el("summary"), menu = el("div","menu card");
  summary.append(symbol("more"));
  summary.setAttribute("aria-label","更多操作");
  summary.title = "更多操作";
  function add(action, label, icon) {
    const b = button(label, () => {
      more.open = false;
      mutate(item,action).catch(report);
    },icon,action === "delete" ? "plain danger" : "plain",true);
    b.disabled = busy || (site && !enabled);
    menu.append(b);
  }
  if (site && item.hasPrevious && enabled) add("rollback","回退上一版","back");
  add("delete","删除","trash");
  more.append(summary,menu);
  controls.append(more);
  row.append(badge,info,stats,controls);
  return row;
}
document.addEventListener("click",e => {
  for (const node of document.querySelectorAll("details[open]")) if (!node.contains(e.target)) node.open = false;
});
document.addEventListener("keydown",e => {
  if (e.key === "Escape") for (const node of document.querySelectorAll("details[open]")) node.open = false;
});
$("#search").oninput = $("#type").onchange = render;

async function mutate(item,action) {
  const remove = action === "delete";
  if (!await ask(remove ? "确认删除？" : "回退上一版？",
    "「" + item.name + "」" + (item.url || "") + (remove ? "删除后无法恢复。" : "将切换到上一个版本，访问链接保持不变。"),
    [["ok",remove ? "删除" : "确认回退",remove ? "danger" : "primary"]])) return;
  const path = item.type === "site" ? "sites/" + encodeURIComponent(item.id) + "/" + action :
    "delete/" + encodeURIComponent(item.name);
  await api(path,{});
  if (target?.id && target.id === item.id) target = null;
  $("#published").replaceChildren();
  toast(remove ? "已删除" : "已回退上一版");
  await load();
}

$("#keys").onclick = () => {
  keys.showModal();
  loadKeys().catch(keyError);
};
$("#credentials button").onclick = () => keys.close();
const keyError = e => $("#credentials [role=alert]").textContent = message(e);
async function loadKeys() {
  $("#credentials [role=alert]").textContent = "";
  const {credentials} = await api("webauthn/credentials");
  $("#keyList").replaceChildren();
  for (const c of credentials) {
    const row = el("div","row"), info = el("div","info");
    info.append(el("strong","",c.name),el("div","meta","注册于 " + fmtTime(c.createdAt)));
    row.append(symbol("key"),info,button("删除",async () => {
      if (!await ask("删除通行密钥？","「" + c.name + "」将无法再用于登录。",[["ok","删除","danger"]])) return;
      try {
        await api("webauthn/credentials/delete",{id:c.id});
        await loadKeys();
      } catch (e) { keyError(e); }
    },"trash","plain danger"));
    $("#keyList").append(row);
  }
}
$("#add").onsubmit = async e => {
  e.preventDefault();
  $("#add button").disabled = true;
  try {
    await doRegister($("#add input").value.trim() || "新设备");
    $("#add input").value = "";
    await loadKeys();
  } catch (e) {
    keyError(e);
    await api("webauthn/credentials").catch(keyError);
  } finally { $("#add button").disabled = false; }
};

function refresh() {
  $("#choose").disabled = $("#directory").disabled = !enabled || busy;
  $("#cancel").hidden = !target || busy;
  $("#picker").multiple = !target;
  $("#heading").textContent = !enabled ? "尚未配置站点域名" :
    target ? "更新「" + target.name + "」" : "拖放文件或文件夹到这里";
  $("#hint").textContent = !enabled ? "请先设置 SITES_DOMAIN 以启用站点发布。旧文件仍可访问。" :
    target ? "拖放或选择文件以更新 " + target.url :
    "支持 HTML、SVG、ZIP 或完整站点文件夹，也可直接粘贴文件";
  $("#progress").hidden = !busy;
}
function progress(text, percent) {
  $("#progress div").textContent = text;
  if (percent === undefined) $("progress").removeAttribute("value");
  else $("progress").value = percent;
}
function upload(job, options, label) {
  const form = new FormData();
  for (const [key,value] of Object.entries(options)) form.append(key,value);
  if (job.paths) form.append("paths", JSON.stringify(job.paths));
  for (const file of job.files) form.append("files",file);
  return new Promise((resolve,reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST","/api/sites/upload");
    xhr.responseType = "json";
    progress(label + " · 正在上传",0);
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      const percent = Math.floor(100 * e.loaded / e.total);
      progress(label + " · 正在上传 " + percent + "%",percent);
    };
    xhr.upload.onload = () => progress(label + (/\.zip$/i.test(job.name) ? " · 正在解压并发布…" : " · 正在发布…"));
    xhr.onerror = () => reject(new Error("网络连接中断，请刷新列表确认发布结果"));
    xhr.onload = () => {
      const data = xhr.response;
      if (xhr.status === 401) return reject(expired());
      if ((xhr.status === 409 && data?.code === "NAME_CONFLICT") ||
          (xhr.status === 422 && data?.code === "ENTRY_REQUIRED") ||
          (xhr.status === 200 && data?.ok) || (xhr.status === 201 && data?.ok)) return resolve(data);
      reject(new Error(data?.error || (xhr.status === 413 ? "请求体过大，请检查反向代理上传限制" :
        "发布失败（HTTP " + xhr.status + "）")));
    };
    xhr.send(form);
  });
}
async function conflict(site,options) {
  const mode = await ask("已有同名站点","「" + site.name + "」更新后将继续使用 " + site.url,
    [["new","另建站点",""],["update","更新原站点"]]);
  if (!mode) return false;
  options.mode = mode;
  if (mode === "update") options.targetId = site.id;
  else delete options.targetId;
  return true;
}
async function publish(job,label) {
  if (!job.paths && !/\.(html?|svg|zip)$/i.test(job.name)) throw new Error("仅支持 HTML、SVG、ZIP 或文件夹");
  if (!job.files.length) throw new Error("文件夹为空");
  if (job.files.length > limits.maxFiles) throw new Error("文件数超过 " + limits.maxFiles);
  if (job.files.reduce((n,f) => n + f.size,0) > limits.maxUploadBytes)
    throw new Error("上传内容超过 " + size(limits.maxUploadBytes));
  const options = target ? {mode:"update",targetId:target.id} : {};
  const name = job.paths ? job.name : job.name.replace(/\.[^.]+$/,"");
  const match = items.find(i => i.type === "site" && i.name === name);
  if (!target && match && !await conflict(match,options)) return;
  for (;;) {
    const result = await upload(job,options,label);
    if (result.ok) return result.site;
    if (result.code === "ENTRY_REQUIRED") {
      const select = el("select");
      select.setAttribute("aria-label","入口文件");
      for (const entry of result.entries) select.add(new Option(entry,entry));
      if (!await ask("选择入口文件",result.error,[["ok","重新上传并发布"]],select)) return;
      options.entry = select.value;
    } else if (!await conflict(result.site,options)) return;
  }
}
async function run(readJobs) {
  if (busy || !enabled || $("dialog[open]")) return;
  $("#toast").hidden = true;
  busy = true;
  refresh();
  render();
  progress("正在读取文件…");
  $("#errors").replaceChildren();
  $("#published").replaceChildren();
  let count = 0, latest;
  try {
    const jobs = await readJobs();
    if (!jobs.length) throw new Error("未读取到文件，请使用选择按钮重试");
    if (target && jobs.length !== 1) throw new Error("更新时只能选择一个站点");
    for (const [index,job] of jobs.entries()) {
      try {
        const site = await publish(job,(index+1) + "/" + jobs.length + " · " + job.name);
        if (site) {
          items = [ {...site,type:"site"}, ...items.filter(i => i.id !== site.id) ];
          count++;
          latest = site;
          target = null;
          render();
        }
      } catch (e) {
        if (e.loginExpired) break;
        report(job.name + " · " + message(e));
      }
    }
    if (count) {
      if (count === 1) published(latest);
      else toast("已发布 " + count + " 个站点");
      await load();
    }
  } catch (e) { report(e); }
  finally { busy = false; refresh(); render(); }
}
const single = file => ({name:file.name,files:[file]});
async function readFolder(root) {
  const job = {name:root.name,files:[],paths:[]};
  async function walk(entry,path) {
    if (entry.isFile) {
      if (job.files.length >= limits.maxFiles) throw new Error("文件数超过 " + limits.maxFiles);
      job.files.push(await new Promise((resolve,reject) => entry.file(resolve,reject)));
      job.paths.push(path);
    } else {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve,reject) => reader.readEntries(resolve,reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child,path + "/" + child.name);
      }
    }
  }
  await walk(root,root.name);
  return job;
}
function transfer(data) {
  const entries = Array.from(data.items).filter(i => i.kind === "file").map(i => ({
    entry:i.webkitGetAsEntry?.(), file:i.getAsFile()
  }));
  const fallback = Array.from(data.files);
  run(async () => {
    if (!entries.length) return fallback.map(single);
    const jobs = [];
    for (const {entry,file} of entries) {
      if (entry?.isDirectory) jobs.push(await readFolder(entry));
      else if (file) jobs.push(single(file));
      else throw new Error("无法读取拖放内容，请使用选择按钮");
    }
    return jobs;
  });
}
$("#cancel").onclick = () => { target = null; refresh(); };
$("#choose").onclick = () => $("#picker").click();
$("#directory").onclick = () => $("#folder").click();
for (const input of [$("#folder"),$("#picker")]) input.onchange = () => {
  const files = [...input.files];
  input.value = "";
  if (!files.length) return;
  run(() => {
    if (input.id === "picker") return files.map(single);
    const paths = files.map(f => f.webkitRelativePath);
    return [{files,paths,name:paths[0].split("/")[0]}];
  });
};
document.ondragover = e => {
  e.preventDefault();
  if (enabled && !busy && e.dataTransfer.types.includes("Files")) drop.classList.add("over");
};
document.ondragleave = e => { if (!e.relatedTarget) drop.classList.remove("over"); };
document.ondrop = e => {
  e.preventDefault();
  drop.classList.remove("over");
  if (e.dataTransfer.files.length) transfer(e.dataTransfer);
};
document.onpaste = e => {
  if (!e.clipboardData?.files.length) return;
  e.preventDefault();
  transfer(e.clipboardData);
};
load().catch(e => {
  list.textContent = "无法加载托管列表，请刷新重试";
  report(e);
});


function published(site) {
  const url = new URL(site.url);
  if (!["http:", "https:"].includes(url.protocol)) return;
  const link = el("a","plain","打开");
  link.href = url.href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.prepend(symbol("open"));
  const actions = el("div","actions");
  actions.append(button("复制链接",async () => {
    try { await navigator.clipboard.writeText(url.href); toast("链接已复制"); }
    catch { prompt("请手动复制链接", url.href); }
  },"copy","plain",true), link, button("关闭",() => $("#published").replaceChildren(),"close"));
  $("#published").replaceChildren(el("strong","","已发布 · " + site.name),actions);
}
