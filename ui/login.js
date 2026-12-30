(async () => {
  if (!window.PublicKeyCredential) throw new Error("请通过 HTTPS 访问，并使用支持通行密钥的浏览器");
  const status = await api("auth/status");
  const first = status.passkeys === 0;
  const token = $("#token");
  token.hidden = !(first && status.setupRequired);
  token.required = !token.hidden;
  $("#sub").textContent = first ? "首次使用，请为此设备创建通行密钥。" :
    new URLSearchParams(location.search).has("expired") ? "登录已过期，请重新验证身份。" : "使用指纹、面容或设备 PIN 验证身份。";
  $("#go span").textContent = first ? "创建通行密钥" : "使用通行密钥登录";
  $("#go").disabled = false;
  $("#login").onsubmit = async event => {
    event.preventDefault();
    $("#go").disabled = true;
    $("#err").textContent = "";
    try {
      if (first) await doRegister("主设备", token.value);
      else await doLogin();
      location.assign("/");
    } catch (e) {
      $("#err").textContent = message(e);
      $("#go").disabled = false;
    }
  };
})().catch(e => {
  $("#sub").textContent = message(e);
  $("#go").hidden = true;
});
