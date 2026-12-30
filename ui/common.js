const $ = selector => document.querySelector(selector);
const root = document.documentElement;
if (!["dark","light"].includes(root.dataset.theme)) {
  root.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
$("#theme").onclick = () => {
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.theme = root.dataset.theme; } catch {}
};

function message(error) {
  if (error.name === "NotAllowedError") return "验证已取消或超时，请重试";
  return error.message || String(error);
}

async function api(path, body) {
  const r = await fetch("/api/" + path, body === undefined ? {} : {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
  });
  if (r.status === 401) throw expired();
  const data = await r.json().catch(() => null);
  if (!r.ok || !data) throw new Error(data?.error || "服务响应异常（" + r.status + "）");
  return data;
}

function expired() {
  location.assign("/login?expired=1");
  return Object.assign(new Error("登录已过期，请重新登录"), {loginExpired:true});
}
