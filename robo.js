"use strict";

/**
 * robo.js — instrumentacao do Robo de teste da Cupula
 * ===================================================
 *
 * O Robo de teste vive no painel da Cupula e carrega o funil dentro de um
 * iframe. Para o robo enxergar o que acontece la dentro, a pagina precisa
 * avisar. Como o funil agora e um projeto externo, esse aviso mora AQUI, no
 * proprio funil, e nao mais no `pixel-dominio.ts` da Cupula (que servia os
 * funis internos antigos).
 *
 * Ligado apenas quando a URL traz `?robo=<sessao>`; sem isso nenhum byte do
 * HTML muda. Com a sessao, o servidor injeta um script no `<head>` que:
 *
 *   - guarda `window.__CUPULA_ROBO__` / `__CUPULA_PIXEL__`;
 *   - avisa a Cupula (postMessage) de cada pagina carregada;
 *   - envolve `fbq` para reportar os eventos do pixel do navegador;
 *   - marca o `test_event_code` nos envios de CAPI (cai em evento de teste);
 *   - segura os cliques/redirecionamentos para o checkout e reporta a URL;
 *   - preenche o alvo (usuario do Instagram ou telefone) e avanca o funil.
 *
 * Tudo em try/catch: se algo falhar, a pagina do visitante segue normal.
 * `server.js` e o mesmo nos cinco funis; este modulo tambem (ver o cabecalho
 * do template em `_ferramentas/modelo`).
 */

/** Sessao do robo vinda da query (`?robo=...`). Vazia quando nao ha robo. */
function sessaoRobo(req) {
  const bruto = req && req.query ? String(req.query.robo || "") : "";
  return bruto.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
}

function ehRobo(req) {
  return Boolean(sessaoRobo(req));
}

/**
 * Bloco `<script>` do robo, para o `<head>`. Devolve "" quando nao ha sessao.
 * `pixelId` e o pixel do dominio (pode ser vazio; o robo ainda navega).
 *
 * `cfg` vem do bloco `robo` do funnel.config.json: o que e especifico do funil
 * (rota de config, seletores do formulario) mora la, e este modulo fica igual
 * em todos. Os padroes abaixo sao os do funil Insta, que serviram de origem.
 */
function blocoRobo(pixelId, sessao, cfg) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const p = String(pixelId || "").replace(/\D/g, "");
  const s = String(sessao || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  if (!s) return "";
  const rotaConfig = String(c.rotaConfig || "/api/insta/config");
  const chaveLead = String(c.chaveLead || "insta_lead_captured");
  const seletorTelefone = String(c.seletorTelefone || "#phoneInput");
  const seletorCodigoPais = String(c.seletorCodigoPais || "#countryCode");
  const seletorUsuario = String(c.seletorUsuario || "#username");
  const seletorIniciar = String(c.seletorIniciar || "#startBtn");
  const seletorGenero = String(c.seletorGenero || ".gender-opt");
  const seletorSpy = String(c.seletorSpy || ".spy-btn");
  const fnGenero = String(c.fnGenero || "pickGender");
  const fnIniciar = String(c.fnIniciar || "startSpy");
  const generoPadrao = c.generoPadrao ? String(c.generoPadrao) : "";
  const seletorAvancar = String(c.seletorAvancar || "#vipBtn");
  const cfgJs = JSON.stringify({ rotaConfig, chaveLead, seletorTelefone, seletorCodigoPais, seletorUsuario, seletorIniciar, seletorGenero, seletorSpy, fnGenero, fnIniciar, generoPadrao, seletorAvancar });
  const corpo = `(function(p,s,C){
window.__CUPULA_ROBO__=s;if(p)window.__CUPULA_PIXEL__=p;
try{if(!(localStorage.getItem("userEmail")||"").trim()){localStorage.setItem("userEmail","robo@cupula.test");localStorage.setItem("userName","Robo Cupula")}localStorage.setItem(C.chaveLead,"1")}catch(e){}
try{var q=new URLSearchParams(location.search);var aff=(q.get("aff")||q.get("ref")||q.get("src")||"").trim();if(sessionStorage.getItem("cupula_robo_sess")!==s){sessionStorage.setItem("cupula_robo_sess",s);var novo={};q.forEach(function(v,k){if(v&&k!=="robo"&&k!=="px"&&k!=="alvo")novo[k]=v});localStorage.setItem("cupula_jornada",JSON.stringify(novo));if(!aff){sessionStorage.removeItem("aff_ref_session");localStorage.removeItem("affiliateRef");localStorage.removeItem("pp_ref");localStorage.removeItem("affiliateRefName")}}if(aff){sessionStorage.setItem("aff_ref_session",JSON.stringify({value:aff,paramName:q.get("aff")?"aff":"ref"}));localStorage.setItem("affiliateRef",aff);localStorage.setItem("pp_ref",aff);localStorage.setItem("affiliateRefName",q.get("aff")?"aff":"ref")}}catch(e){}
try{Object.defineProperty(window,"ZAPSPY_API_URL",{configurable:true,enumerable:true,get:function(){return location.origin},set:function(){}})}catch(e){try{window.ZAPSPY_API_URL=location.origin}catch(x){}}
function send(m){try{parent.postMessage(Object.assign({cupulaRobo:1,sessao:s,em:Date.now()},m),"*")}catch(e){}}
send({tipo:"pagina",url:location.href,titulo:document.title||""});
function ehFora(u){try{var h=new URL(u,location.href).hostname;return/(^|\\.)(paggins\\.com|api\\.paggins\\.com|centerpag\\.com|perfectpay\\.com\\.br|go\\.perfectpay\\.com\\.br)$/i.test(h)}catch(e){return false}}
function comRobo(v){v=String(v||"");if(!v)return v;try{var x=new URL(v,location.href);if(x.origin!==location.origin)return v;var q=new URLSearchParams(location.search);if(!x.searchParams.get("robo"))x.searchParams.set("robo",s);var px=q.get("px")||p;if(px&&!x.searchParams.get("px"))x.searchParams.set("px",px);var al=(q.get("alvo")||"").trim();if(al&&!x.searchParams.get("alvo"))x.searchParams.set("alvo",al);return x.toString()}catch(e){return v}}
var _ck="";
function codigoAff(){try{var a=new URLSearchParams(location.search).get("aff")||new URLSearchParams(location.search).get("ref")||"";if(a)return a;var s=JSON.parse(sessionStorage.getItem("aff_ref_session")||"{}");return(s&&s.value)||localStorage.getItem("affiliateRef")||""}catch(e){return ""}}
function barrar(u){u=String(u||"");if(!u||!ehFora(u))return true;try{var x=new URL(u,location.href);new URLSearchParams(location.search).forEach(function(v,k){if(!v||k==="robo"||k==="px"||k==="alvo"||k==="modo"||k==="previa")return;if(!x.searchParams.has(k))x.searchParams.set(k,v)});if(!x.searchParams.get("aff")&&!x.searchParams.get("ref")){var a=codigoAff();if(a){if(/paggins/i.test(x.hostname))x.searchParams.set("aff",a);else{x.searchParams.set("ref",a);x.searchParams.set("src",a)}}}u=x.toString()}catch(e){}if(_ck===u)return true;_ck=u;send({tipo:"checkout",url:u});return true}
document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a");if(!a||!a.href)return;if(ehFora(a.href)){e.preventDefault();e.stopPropagation();barrar(a.href);return}try{var n=comRobo(a.href);if(n!==a.href)a.setAttribute("href",n)}catch(x){}},true);
document.addEventListener("submit",function(e){var f=e.target;if(f&&f.action&&ehFora(f.action)){e.preventDefault();barrar(f.action)}},true);
var _open=window.open;window.open=function(u){if(u&&ehFora(u)){barrar(u);return null}return _open.apply(this,arguments)};
try{if(window.navigation&&navigation.addEventListener)navigation.addEventListener("navigate",function(e){try{var u=e.destination&&e.destination.url;if(u&&ehFora(u)){e.preventDefault();if(e.stopImmediatePropagation)e.stopImmediatePropagation();barrar(u)}}catch(x){}})}catch(e){}
try{var desc=Object.getOwnPropertyDescriptor(Location.prototype,"href")||Object.getOwnPropertyDescriptor(window.location,"href");if(desc&&desc.set){Object.defineProperty(Location.prototype,"href",{configurable:true,enumerable:true,get:function(){return desc.get.call(this)},set:function(v){if(ehFora(v)){barrar(v);return}return desc.set.call(this,comRobo(v))}})}
var _as=Location.prototype.assign;Location.prototype.assign=function(v){if(ehFora(v)){barrar(v);return}_as.call(this,comRobo(v))};
var _rp=Location.prototype.replace;Location.prototype.replace=function(v){if(ehFora(v)){barrar(v);return}_rp.call(this,comRobo(v))}}catch(e){}
var _go;
function montarCk(plan,username){plan=plan==="basic"?"basic":"complete";var a=codigoAff();fetch(C.rotaConfig+(a?("?aff="+encodeURIComponent(a)):""),{cache:"no-store"}).then(function(r){return r.json()}).then(function(c){var lang=(location.pathname.match(/\\/(en|pt|es|fr|it|de|pt-iso|es-iso)(?:\\/|$)/)||[])[1]||"en";if(lang==="pt-iso")lang="pt";if(lang==="es-iso")lang="es";var base=(c&&(c["checkout_url_"+lang+"_"+plan]||c["checkout_url_"+lang]||c.checkout_url_en))||"";if(!base){if(_go&&_go._orig)return _go._orig(plan,username);return}var u=new URL(base,location.href);try{var vid=localStorage.getItem("visitor_id");if(vid){u.searchParams.set("vid",vid);u.searchParams.set("sck",vid)}var ig=username||localStorage.getItem("instagram_username")||localStorage.getItem("espionado_username")||"";if(ig)u.searchParams.set("insta_user",ig);u.searchParams.set("plan",plan);var nm=localStorage.getItem("userName");var em=localStorage.getItem("userEmail");if(nm)u.searchParams.set("name",nm);if(em)u.searchParams.set("email",em)}catch(x){}barrar(u.toString())}).catch(function(){if(_go&&_go._orig)_go._orig(plan,username)})}
function wrapGo(fn){var w=function(plan,username){montarCk(plan,username)};w._orig=fn;return w}
_go=wrapGo(null);
try{Object.defineProperty(window,"goToCheckout",{configurable:true,enumerable:true,get:function(){return _go},set:function(fn){_go=wrapGo(fn)}})}catch(e){}
var r;if(p){try{Object.defineProperty(window,"fbq",{configurable:true,enumerable:true,get:function(){return r},set:function(fn){function w(){var a=[].slice.call(arguments);if(a[0]==="init")a[1]=p;if(a[0]==="init"||a[0]==="track"||a[0]==="trackCustom")send({tipo:"pixel",acao:a[0],nome:String(a[1]||""),pixel:p});if(fn.callMethod)return fn.callMethod.apply(fn,a);if(fn.queue)return fn.queue.push(a);return fn.apply(fn,a)}["queue","loaded","version","callMethod","push"].forEach(function(k){Object.defineProperty(w,k,{configurable:true,get:function(){return fn[k]},set:function(v){fn[k]=v}})});r=w;window._fbq=w}})}catch(e){}}
function patchBody(init){init=init||{};var b={};try{if(init.body)b=JSON.parse(init.body)}catch(e){}b.test_event_code="TEST00000";b.eventSourceUrl=location.href;b.event_source_url=location.href;if(p)b.pixelIds=b.pixelIds||[p];send({tipo:"capi",nome:b.eventName||b.event_name||"",id:b.eventId||b.event_id||""});return Object.assign({},init,{body:JSON.stringify(b)})}
var _f=window.fetch;window.fetch=function(input,init){try{var url=typeof input==="string"?input:(input&&input.url)||"";if(/\\/api\\/(checkout\\/gateway|insta\\/config)/i.test(url)){var gu=new URL(url,location.href);if(!gu.searchParams.get("aff")){var ga=codigoAff();if(ga){gu.searchParams.set("aff",ga);if(typeof input==="string")input=gu.toString();else if(typeof Request!=="undefined"&&input instanceof Request)input=new Request(gu.toString(),input)}}}if(/\\/api\\/(capi|insta\\/capi)|\\/(csc|dfc)\\/api\\/capi/i.test(url))init=patchBody(init)}catch(e){}return _f.call(this,input,init)};
if(navigator.sendBeacon){var _b=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=function(url,data){try{if(/capi/i.test(String(url)))send({tipo:"capi",nome:"beacon",id:""})}catch(e){}return _b(url,data)}}
function alvo(){try{return (new URLSearchParams(location.search).get("alvo")||"").trim()}catch(e){return ""}}
function preencher(){
  var v=alvo();
  try{if(v){localStorage.setItem("instagram_username",v.replace(/^@+/,""));localStorage.setItem("espionado_username",v.replace(/^@+/,""))}}catch(e){}
  var fem=document.querySelector(C.seletorGenero+'[data-gender="'+C.generoPadrao+'"]');
  if(fem) fem.click();
  try{if(typeof window[C.fnGenero]==="function") window[C.fnGenero](C.generoPadrao)}catch(e){}
  setTimeout(function(){
    var tel=document.querySelector(C.seletorTelefone);
    var cc=document.querySelector(C.seletorCodigoPais);
    if(tel && v){
      var d=v.replace(/\\D/g,"");
      var br=d.indexOf("55")===0&&d.length>=12||d.length>=10&&d.length<=11;
      if(d.indexOf("55")===0&&d.length>=12){d=d.slice(2)}
      if(d.charAt(0)==="0") d=d.slice(1);
      function ddi(){if(!br||!cc)return;cc.value="+55";cc.dispatchEvent(new Event("change",{bubbles:true}));try{localStorage.setItem("userCountryCode","BR")}catch(e){}}
      ddi();
      tel.focus(); tel.value=d; tel.dispatchEvent(new Event("input",{bubbles:true})); tel.dispatchEvent(new Event("change",{bubbles:true}));
      setTimeout(function(){ddi();var b=document.querySelector(C.seletorSpy); if(b) b.click(); else try{if(typeof window[C.fnIniciar]==="function") window[C.fnIniciar]()}catch(e){}},500);
      return;
    }
    var u=document.querySelector(C.seletorUsuario)||document.querySelector('input[placeholder*="username" i]');
    if(u && v){
      u.value=v.replace(/^@+/,"");
      u.dispatchEvent(new Event("input",{bubbles:true}));
      setTimeout(function(){
        var b=document.querySelector(C.seletorIniciar);
        if(b) b.click();
        var n=0,id=setInterval(function(){
          n++; var y=document.getElementById("confirmYes"); var ov=document.getElementById("confirmOverlay");
          var img=document.getElementById("pcAvatar");
          var ok=img&&(img.naturalWidth>20||(/^https?:/.test(img.src||"")));
          if(y&&ov&&!ov.classList.contains("hidden")&&ok){
            clearInterval(id);
            setTimeout(function(){y.click()},3200);
          }
          if(n>35) clearInterval(id);
        },400);
      },400);
      return;
    }
    var nome=document.getElementById("loginName")||document.getElementById("captureName")||document.getElementById("lcName");
    var em=document.getElementById("loginEmail")||document.getElementById("captureEmail")||document.getElementById("lcEmail");
    if(nome||em){
      if(nome){nome.value="Robo Cupula";nome.dispatchEvent(new Event("input",{bubbles:true}))}
      if(em){em.value="robo@cupula.test";em.dispatchEvent(new Event("input",{bubbles:true}))}
      try{localStorage.setItem("userEmail","robo@cupula.test");localStorage.setItem("userName","Robo Cupula");localStorage.setItem("insta_lead_captured","1")}catch(e){}
      setTimeout(function(){var b=document.getElementById("loginBtn")||document.getElementById("lcSubmit")||document.querySelector(".login-btn");if(b)b.click();else try{handleLogin()}catch(e){}},400);
    }
  },700);
}
setTimeout(function(){
  var ck=document.querySelector("[data-checkout]");
  if(ck){try{if(typeof goToCheckout==="function"){goToCheckout(ck.getAttribute("data-plan")||"basic");return}}catch(e){}ck.click();return}
  var b=document.querySelector(".tier-cta");
  if(b){b.click();return}
  try{if(typeof purchaseTier==="function"){purchaseTier("complete");return}}catch(e){}
  try{if(typeof proceedToCheckout==="function"){proceedToCheckout();return}}catch(e){}
  var av=C.seletorAvancar&&document.querySelector(C.seletorAvancar);
  if(av){av.click();return}
},1800);
var vistoFoto=false;
function acharFoto(){
  if(vistoFoto) return;
  var imgs=document.querySelectorAll("#profileAvatar, #pcAvatar, .profile-avatar-inner img, img");
  for(var i=0;i<imgs.length;i++){
    var src=imgs[i].currentSrc||imgs[i].src||"";
    if(imgs[i].naturalWidth>20&&src&&src.indexOf("placeholder")<0&&src.indexOf("default-avatar")<0&&src.indexOf("data:image/svg")<0){
      vistoFoto=true; send({tipo:"foto",url:src}); return;
    }
  }
}
setInterval(acharFoto,800);
if(document.readyState==="complete") setTimeout(preencher,500);
else window.addEventListener("load",function(){setTimeout(preencher,500)});
})(${JSON.stringify(p)},${JSON.stringify(s)},${cfgJs});`;
  return `<script id="cupula-robo">${corpo}</script>`;
}

module.exports = { blocoRobo, sessaoRobo, ehRobo };
