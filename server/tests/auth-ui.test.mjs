import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const script = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
function block(start, end) {
  const a = script.indexOf(start), b = script.indexOf(end, a + 1);
  assert.ok(a >= 0 && b > a);
  return script.slice(a,b);
}

// 直接运行应用中的认证表单与请求构建逻辑，使用内存替身，不创建真实会话。
function account() {
  const nodes = new Map(), calls = [], saved = {};
  const get = id => {
    if (!nodes.has(id)) {
      assert.ok(html.includes('id="' + id + '"'), "缺少控件 " + id);
      const classes = new Set(["hidden"]), attrs = {};
      nodes.set(id, {
        value: "", textContent: "", focus() {},
        classList: {
          remove: key => classes.delete(key), add: key => classes.add(key), contains: key => classes.has(key),
          toggle: (key,on) => on ? classes.add(key) : classes.delete(key)
        },
        getAttribute: key => attrs[key], setAttribute: (key,val) => { attrs[key] = val; },
        querySelectorAll: () => [],
        reset() {
          const prefix = id === "registerForm" ? "register" : "auth";
          for (const [key,el] of nodes) if (key.startsWith(prefix)) el.value = "";
        }
      });
    }
    return nodes.get(id);
  };
  const ctx = {
    $:get, state:{ tokenRequired:false }, authMode:"login", PW_FIELD:"password",
    readToken: () => saved.access || "", userToken: () => saved.user || "",
    setAccessToken: v => { saved.access = v; }, setUserToken: v => { saved.user = v; },
    location:{ reload() { saved.reload = true; } },
    fetch: async (url,opts) => {
      calls.push([url,opts]);
      return { ok:true, status:200, json:async () => ({sources:[]}) };
    },
    api: async (url,params,opts) => {
      calls.push([url,ctx.headers(opts.headers)]);
      if (opts.headers["X-Auth-Token"] === "expired") throw { code:"UNAUTHORIZED" };
      return {user:{id:1,username:"demo"}};
    },
    postJson: async (url,body) => {
      calls.push([url,body]);
      return {token:"session",user:{id:1,username:"demo"}};
    },
    closeMenus(){}, closeMobileMenu(){}, renderAccount(){}, toast(){}, loadRate(){}, applyRate(){},
    mergeServerHistory(){}, loadFavs(){}, loadFollows(){}, syncRateFromServer(){}, checkUpdates(){}
  };
  vm.runInNewContext(block("function headers(", "function request(") +
    block("function setAccountMessage(", "function logout()"),ctx);
  return {ctx,get,calls,saved};
}

test("账号密码和个人 Token 使用不同凭证，失败不覆盖原会话",async()=>{
  const {ctx,get,calls,saved}=account();
  ctx.openAuth("login");
  get("authUser").value="demo";
  get("authPass").value="demo-password";
  await ctx.doAuth();
  assert.equal(calls[0][0],"/api/auth/login");
  assert.equal(calls[0][1].password,"demo-password");
  assert.equal(saved.user,"session");
  saved.access="site";
  ctx.openAuth("token");
  assert.equal(get("authPass").disabled,true);
  assert.equal(get("authToken").disabled,false);
  get("authToken").value="expired";
  await ctx.doAuth();
  assert.equal(saved.user,"session");
  assert.match(get("authMsg").textContent,/过期/);
  get("authToken").value="valid-session";
  await ctx.doAuth();
  assert.equal(calls[2][0],"/api/auth/me");
  assert.equal(calls[2][1].Authorization,"Bearer site");
  assert.equal(calls[2][1]["X-Auth-Token"],"valid-session");
  assert.equal(saved.user,"valid-session");
  assert.equal(saved.access,"site");
  assert.equal(get("authToken").value,"");
});

test("独立注册表单检查用户名、长度和确认密码，只提交用户名和密码",async()=>{
  const {ctx,get,calls}=account();
  ctx.openAuth("register");
  assert.equal(get("registerModal").classList.contains("hidden"),false);
  assert.equal(get("authModal").classList.contains("hidden"),true);
  get("registerUser").value="短";
  get("registerPass").value="a";
  await ctx.doAuth();
  assert.match(get("registerMsg").textContent,/用户名/);
  get("registerUser").value="用户abc";
  await ctx.doAuth();
  assert.match(get("registerMsg").textContent,/密码长度/);
  get("registerPass").value="example";
  await ctx.doAuth();
  assert.match(get("registerMsg").textContent,/不一致/);
  assert.equal(calls.length,0);
  get("registerConfirm").value="example";
  await ctx.doAuth();
  assert.equal(calls[0][0],"/api/auth/register");
  assert.deepEqual(Object.keys(calls[0][1]),["username","password"]);
  assert.equal(get("registerModal").classList.contains("hidden"),true);
});

test("未配置站点口令时不接受任意值，已配置时只在验证通过后保存",async()=>{
  const {ctx,get,calls,saved}=account();
  ctx.showGate();
  assert.match(get("gateHint").textContent,/未启用/);
  get("gateInput").value="example";
  await ctx.submitGate();
  assert.equal(calls.length,0);
  assert.equal(saved.access,undefined);
  ctx.closeGate();
  ctx.state.tokenRequired=true;
  saved.access="current-site";
  saved.user="current-user";
  ctx.showGate();
  const original=ctx.fetch;
  ctx.fetch=async()=>({status:401});
  get("gateInput").value="wrong";
  await ctx.submitGate();
  assert.equal(saved.access,"current-site");
  assert.equal(saved.reload,undefined);
  ctx.fetch=original;
  get("gateInput").value="new-site";
  await ctx.submitGate();
  assert.equal(calls[0][1].headers.Authorization,"Bearer new-site");
  assert.equal(saved.access,"new-site");
  assert.equal(saved.user,"current-user");
  assert.equal(saved.reload,true);
});

test("站点 Token 菜单只替换本机口令，已加载的账号和页面保持原状", async () => {
  const {ctx,get,saved}=account();
  ctx.state.tokenRequired=true;
  ctx.state.sources=[{id:"hongguo"}];
  saved.user="signed-in";
  saved.access="previous";
  ctx.showGate();
  assert.equal(get("gateTitle").textContent,"修改站点 Token");
  get("gateInput").value="replacement";
  await ctx.submitGate();
  assert.equal(saved.user,"signed-in");
  assert.equal(saved.access,"replacement");
  assert.equal(saved.reload,undefined);
  assert.ok(!script.includes("btnTokenLogin"));
});
