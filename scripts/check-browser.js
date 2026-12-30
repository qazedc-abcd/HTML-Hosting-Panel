// Optional smoke test. Expose playwright via NODE_PATH. BROWSER_CHANNEL defaults to msedge.
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

if (process.argv[2] === "--serve" && process.send) {
  const server = require("../server").listen(Number(process.env.PORT), "127.0.0.1", () => process.send("ready"));
  process.on("disconnect", () => server.close());
} else {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}

async function run() {
  const { chromium } = require("playwright");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hosting-browser-"));
  const shots = await fs.mkdtemp(path.join(os.tmpdir(), "hosting-screens-"));
  console.log("Screenshots", shots);
  const socket = require("node:net").createServer().listen(0,"127.0.0.1");
  await once(socket,"listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = "http://localhost:" + port;
  const token = crypto.randomUUID();
  let server, browser, page;
  async function start() {
    server = fork(__filename,["--serve"],{ env:{
      ...process.env, PORT:String(port), ORIGIN:origin, RP_ID:"localhost", SITES_DOMAIN:"sites.localhost",
      SETUP_TOKEN:token, DATA_DIR:path.join(dir,"data"), UPLOAD_DIR:path.join(dir,"uploads")
    }});
    await Promise.race([once(server,"message"), once(server,"exit").then(() => {throw Error("Server exited");})]);
  }
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode) return;
    const exited = once(server,"exit");
    server.kill();
    await exited;
  }
  const errors = [];
  try {
    await start();
    browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || "msedge"});
    page = await browser.newPage({viewport:{width:1180,height:850},colorScheme:"light"});
    page.setDefaultTimeout(8000);
    page.on("pageerror",e => errors.push(e.message));
    page.on("console",msg => { if (/Content Security Policy/i.test(msg.text())) errors.push(msg.text()); });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
      protocol:"ctap2",transport:"internal",hasResidentKey:true,hasUserVerification:true,
      isUserVerified:true,automaticPresenceSimulation:true
    }});
    async function shot(name) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      await page.screenshot({path:path.join(shots,name+".png"),fullPage:true});
    }
    await page.goto(origin);
    await page.fill("#token",token);
    await shot("login");
    await page.click("#go");
    await page.waitForSelector("#choose:enabled");
    await page.click('a[href="/logout"]');
    await page.waitForSelector("#go:enabled");
    await stop();
    await start();
    await page.click("#go");
    await page.waitForSelector("#choose:enabled");
    await shot("empty");
    const upload = html => page.setInputFiles("#picker",{name:"Portfolio.html",mimeType:"text/html",buffer:Buffer.from(html)});
    const settled = async () => {
      await page.waitForSelector("#progress",{state:"hidden"});
      assert.equal(await page.textContent("#errors"),"");
    };
    const snapshot = async () => (await (await page.request.get(origin + "/api/files")).json()).sites;
    await upload("<h1>1</h1>");
    await page.waitForSelector(".row");
    await settled();
    const [original] = await snapshot();
    await upload("<h1>Version 2</h1>");
    await page.click("#ask .primary");
    await settled();
    const [updated] = await snapshot();
    assert.equal(updated.url,original.url);
    assert.equal(updated.hasPrevious,true);
    assert.notEqual(updated.size,original.size);
    await shot("light");
    await page.click("#theme");
    await page.waitForSelector("html[data-theme=dark]");
    await shot("dark");
    await page.setViewportSize({width:360,height:820});
    await shot("mobile-dark");
    await page.click("#theme");
    await shot("mobile-light");
    await page.click("summary");
    await page.click('button[title="回退上一版"]');
    const rollback = page.waitForResponse(r => r.url().endsWith("/api/files"));
    await page.click("#ask .primary");
    await rollback;
    assert.equal((await snapshot())[0].size,original.size);
    await page.click("summary");
    await page.click(".menu .danger");
    await page.click("#ask .danger");
    await page.waitForSelector(".empty");
    assert.deepEqual(await snapshot(),[]);
    const folder = path.join(dir,"Landing");
    async function createFixture(root,name) {
      await fs.mkdir(path.join(root,"assets","data"),{recursive:true});
      await fs.writeFile(path.join(root,"index.html"),
        '<!doctype html><output></output><script type="module" src="/assets/app.js"></script>');
      await fs.writeFile(path.join(root,"assets","data","content.json"),JSON.stringify({name}));
      await fs.writeFile(path.join(root,"assets","app.js"),`
        const moduleName = ${JSON.stringify(name)};
        const data = await (await fetch("./assets/data/content.json")).json();
        const prior = localStorage.getItem("site") || "empty";
        localStorage.setItem("site",moduleName);
        document.querySelector("output").textContent = [moduleName,data.name,prior].join("/");
      `);
    }
    await createFixture(folder,"Landing");


    await page.setInputFiles("#folder",folder);
    await page.waitForSelector("article:has-text('Landing')");
    await settled();
    assert.equal((await snapshot())[0].fileCount,3);

    // Tiny archive containing a.html and b.html without a default index.
    const zip = Buffer.from("UEsDBBQAAAAIAKa2nV2LntnTAwAAAAEAAAAGAAAAYS5odG1scwQAUEsDBBQAAAAIAKa2nV2LntnTAwAAAAEAAAAGAAAAYi5odG1scwQAUEsBAhQAFAAAAAgApradXYue2dMDAAAAAQAAAAYAAAAAAAAAAAAAAAAAAAAAAGEuaHRtbFBLAQIUABQAAAAIAKa2nV2LntnTAwAAAAEAAAAGAAAAAAAAAAAAAAAAACcAAABiLmh0bWxQSwUGAAAAAAIAAgBoAAAATgAAAAAA","base64");
    await page.setInputFiles("#picker",{name:"Archive.zip",mimeType:"application/zip",buffer:zip});
    await page.selectOption("#ask select","b.html");
    await page.click("#ask .primary");
    await settled();
    assert.equal((await snapshot())[0].entry,"b.html");
    await page.selectOption("#type","single");
    assert.match(await page.innerText("#list"),/没有符合条件/);
    await page.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(["<h1>Notes</h1>"],"Notes.html",{type:"text/html"}));
      document.dispatchEvent(new ClipboardEvent("paste",{clipboardData}));
    });
    await page.waitForSelector("article:has-text('Notes')");
    await settled();
    await page.selectOption("#type","");
    await shot("mobile-sites");
    await page.setViewportSize({width:1180,height:850});
    await shot("desktop-sites");
    const dragFolder = path.join(dir,"Drop");
    await createFixture(dragFolder,"Drop");
    const drag = {x:450,y:180,data:{items:[],files:[dragFolder],dragOperationsMask:1}};
    for (const type of ["dragEnter","dragOver","drop"]) await cdp.send("Input.dispatchDragEvent",{...drag,type});
    await page.waitForSelector("article:has-text('Drop')");
    await settled();
    const sites = await snapshot();
    // Use a shared anonymous context so both origins have the same browser profile.
    const visitor = await browser.newContext();
    const tabs = [];
    for (const name of ["Landing","Drop"]) {
      const site = sites.find(s => s.name === name);
      assert.equal(site.fileCount,3);
      assert.match(site.slug,/^[a-z0-9-]+$/);
      const tab = await visitor.newPage();
      tab.setDefaultTimeout(8000);
      tab.on("pageerror",e => errors.push(e.message));
      const response = await tab.goto("http://" + site.slug + ".sites.localhost:" + port + "/");
      assert.equal(response.status(),200);
      assert.equal(await tab.locator("output:visible").innerText(),[name,name,"empty"].join("/"));
      tabs.push({tab,name});
    }
    for (const {tab,name} of tabs) {
      await tab.reload();
      assert.equal(await tab.locator("output:visible").innerText(),[name,name,name].join("/"));
    }
    await visitor.close();
    await page.context().clearCookies();
    await upload("<p>expired</p>");
    await page.waitForSelector("#go:enabled");
    assert.match(await page.innerText("#sub"),/登录已过期/);
    assert.deepEqual(errors,[]);
    console.log("Browser checks passed");
  } catch (e) {
    if (page) console.error(errors, await page.locator("body").innerText());
    throw e;
  } finally {
    await browser?.close();
    await stop();
    await fs.rm(dir,{recursive:true,force:true});
  }
}
