/**
 * Jornada do funil — protocolo Cúpula.
 *
 * O servidor injeta este arquivo em todo HTML. Ele:
 *  1. persiste TODOS os parâmetros da URL e os reaplica nos links internos;
 *     (a sessão do robô também sobrevive à troca de página);
 *  2. manda a URL completa no primeiro acesso e em cada página;
 *  3. resolve o pixel pelo produto/domínio e dispara Meta + CAPI + TikTok;
 *  4. pede ao banco os checkouts da página e anexa a query persistida.
 */
(function () {
  "use strict";

  var CHAVE = "cupula_jornada";
  var CHAVE_VID = "visitor_id";
  var CHAVE_ROBO = "cupula_robo";
  var NAO_PASSAR = { modo: 1, previa: 1, robo: 1, px: 1, alvo: 1 };
  var PAGO = /(fb|face|ig|insta|meta|google|gads|adwords|tiktok|tt|kwai|bing|cpc|ppc|paid|ads)/i;

  function sessaoRobo() {
    var q = new URLSearchParams(location.search);
    var salvo = {};
    try { salvo = JSON.parse(sessionStorage.getItem(CHAVE_ROBO) || "{}") || {}; } catch (e) { salvo = {}; }
    var atual = {
      robo: String(q.get("robo") || salvo.robo || "").trim(),
      px: String(q.get("px") || salvo.px || "").trim(),
      alvo: String(q.get("alvo") || salvo.alvo || "").trim()
    };
    if (q.get("robo")) {
      try { sessionStorage.setItem(CHAVE_ROBO, JSON.stringify(atual)); } catch (e) {}
    }
    return atual;
  }

  // O Insta troca de página com location.href e deixa `robo` para trás.
  // Sem devolver o parâmetro, o servidor não injeta o robô na página seguinte.
  function restaurarRobo() {
    var s = sessaoRobo();
    if (!s.robo) return false;
    var q = new URLSearchParams(location.search);
    if (q.get("robo") === s.robo) return false;
    var u = new URL(location.href);
    u.searchParams.set("robo", s.robo);
    if (s.px) u.searchParams.set("px", s.px);
    if (s.alvo) u.searchParams.set("alvo", s.alvo);
    location.replace(u.toString());
    return true;
  }

  if (restaurarRobo()) return;

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function cookie(nome) {
    var m = document.cookie.match(new RegExp("(^|; )" + nome + "=([^;]*)"));
    return m ? decodeURIComponent(m[2]) : "";
  }

  function visitorId() {
    var q = new URLSearchParams(location.search);
    var daUrl = String(q.get("vid") || q.get("sck") || "").trim();
    if (/^[A-Za-z0-9_.-]{6,80}$/.test(daUrl)) {
      lsSet(CHAVE_VID, daUrl);
      return daUrl;
    }
    var v = lsGet(CHAVE_VID);
    if (!v) {
      v = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2);
      lsSet(CHAVE_VID, v);
    }
    return v;
  }

  function lerGuardado() {
    try { return JSON.parse(lsGet(CHAVE) || "{}") || {}; } catch (e) { return {}; }
  }

  function paramsDaUrl() {
    var q = new URLSearchParams(location.search);
    var out = {};
    q.forEach(function (valor, chave) {
      if (!chave || NAO_PASSAR[chave]) return;
      if (valor) out[chave] = valor;
    });
    return out;
  }

  function persistir() {
    var atual = paramsDaUrl();
    var salvo = lerGuardado();
    var fonteAtual = String(atual.utm_source || "");
    var fonteSalva = String(salvo.utm_source || "");
    // UTM paga já gravada não é trocada por visita orgânica vazia.
    if (fonteSalva && PAGO.test(fonteSalva) && (!fonteAtual || !PAGO.test(fonteAtual))) {
      atual = Object.assign({}, atual, {
        utm_source: salvo.utm_source,
        utm_medium: salvo.utm_medium || atual.utm_medium,
        utm_campaign: salvo.utm_campaign || atual.utm_campaign,
        utm_content: salvo.utm_content || atual.utm_content,
        utm_term: salvo.utm_term || atual.utm_term
      });
    }
    var junto = Object.assign({}, salvo, atual);
    lsSet(CHAVE, JSON.stringify(junto));
    return junto;
  }

  function queryPersistida(extra) {
    var p = Object.assign({}, persistir(), extra || {});
    var vid = visitorId();
    if (vid && !p.sck) p.sck = vid;
    var q = new URLSearchParams();
    Object.keys(p).forEach(function (k) {
      if (p[k] && !NAO_PASSAR[k]) q.set(k, p[k]);
    });
    return q;
  }

  function aplicarNosLinks() {
    var q = queryPersistida();
    var robo = sessaoRobo();
    if (robo.robo) {
      q.set("robo", robo.robo);
      if (robo.px) q.set("px", robo.px);
      if (robo.alvo) q.set("alvo", robo.alvo);
    }
    if (![...q.keys()].length) return;
    document.querySelectorAll("a[href]").forEach(function (a) {
      try {
        var u = new URL(a.getAttribute("href"), location.href);
        if (u.origin !== location.origin) return;
        q.forEach(function (valor, chave) {
          if (!u.searchParams.has(chave)) u.searchParams.set(chave, valor);
        });
        a.setAttribute("href", u.pathname + u.search + u.hash);
      } catch (e) {}
    });
  }

  function idiomaDaPagina() {
    var m = location.pathname.match(/\/(en|pt|es|fr|it|de|pt-iso|es-iso)(\/|$)/);
    if (m && m[1]) return m[1] === "pt-iso" ? "pt" : m[1] === "es-iso" ? "es" : m[1];
    var html = (document.documentElement.getAttribute("lang") || "en").toLowerCase();
    if (html.indexOf("pt") === 0) return "pt";
    if (html.indexOf("es") === 0) return "es";
    if (html.indexOf("fr") === 0) return "fr";
    if (html.indexOf("it") === 0) return "it";
    if (html.indexOf("de") === 0) return "de";
    return "en";
  }

  function slotDaPagina() {
    return (document.body && document.body.getAttribute("data-slot"))
      || window.__FUNNEL_SLOT
      || "front";
  }

  function paginaDaPagina() {
    var marcada = document.body && document.body.getAttribute("data-pagina");
    if (marcada) return marcada;
    var p = String(location.pathname || "").replace(/^\/+/, "").replace(/\/+$/, "");
    p = p.replace(/^(en|pt|es|fr|it|de|pt-iso|es-iso)\//, "");
    p = p.replace(/\/index\.html$/, "");
    return p || "index.html";
  }

  function chaveDoBotao(el) {
    if (!el) return slotDaPagina();
    return el.getAttribute("data-checkout")
      || el.getAttribute("data-plan")
      || el.getAttribute("data-slot")
      || slotDaPagina();
  }

  function funilId() {
    return window.__FUNNEL_ID || "molde";
  }

  function api(caminho) {
    return caminho;
  }

  function post(caminho, corpo, beacon) {
    var body = JSON.stringify(corpo);
    if (beacon && navigator.sendBeacon) {
      try {
        if (navigator.sendBeacon(api(caminho), new Blob([body], { type: "application/json" }))) {
          return Promise.resolve(null);
        }
      } catch (e) {}
    }
    return fetch(api(caminho), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body,
      keepalive: true
    }).catch(function () { return null; });
  }

  function eventId(nome) {
    return nome + "_" + visitorId() + "_" + Date.now();
  }

  var pixels = { meta: "", tiktok: "", fonte: "" };
  var loaderDaPagina = !!document.querySelector('script[src*="pixel-loader.js"]');

  function iniciarMeta(id) {
    if (!id || loaderDaPagina) return;
    if (!window.fbq) {
      !(function (f, b, e, v, n, t, s) {
        if (f.fbq) return;
        n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
        if (!f._fbq) f._fbq = n;
        n.push = n; n.loaded = !0; n.version = "2.0"; n.queue = [];
        t = b.createElement(e); t.async = !0; t.src = v;
        s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
      })(window, document, "script", "https://connect.facebook.net/en_US/fbevents.js");
    }
    window.fbq("init", id);
  }

  function iniciarTikTok(id) {
    if (!id || window.ttq) return;
    !(function (w, d, t) {
      w.TiktokAnalyticsObject = t;
      var ttq = w[t] = w[t] || [];
      ttq.methods = ["page", "track", "identify", "instances", "debug", "on", "off", "once", "ready", "alias", "group", "enableCookie", "disableCookie"];
      ttq.setAndDefer = function (obj, method) { obj[method] = function () { obj.push([method].concat([].slice.call(arguments, 0))); }; };
      for (var i = 0; i < ttq.methods.length; i++) ttq.setAndDefer(ttq, ttq.methods[i]);
      ttq.load = function (e) {
        var n = d.createElement("script"); n.async = !0;
        n.src = "https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=" + e + "&lib=" + t;
        var a = d.getElementsByTagName("script")[0]; a.parentNode.insertBefore(n, a);
      };
      ttq.load(id);
      ttq.page();
    })(window, document, "ttq");
  }

  function marcar(nome, extra) {
    extra = extra || {};
    var id = extra.event_id || eventId(nome);
    var jornada = persistir();
    if (!loaderDaPagina && typeof window.fbq === "function") {
      window.fbq("track", nome, { content_name: extra.slot || slotDaPagina() }, { eventID: id });
    }
    if (window.ttq && typeof window.ttq.track === "function" && nome !== "PageView") {
      var mapa = { ViewContent: "ViewContent", Lead: "SubmitForm", InitiateCheckout: "InitiateCheckout", AddToCart: "AddToCart", CompleteRegistration: "CompleteRegistration", Purchase: "CompletePayment" };
      window.ttq.track(mapa[nome] || nome, { content_name: extra.slot || slotDaPagina() }, { event_id: id });
    }
    // Com pixel-loader, PageView e ViewContent já saem por /api/insta/capi.
    // Repetir aqui duplicaria o mesmo acesso depois que o parser passar a ler o corpo.
    var pularCapiDaJornada = loaderDaPagina && (nome === "PageView" || nome === "ViewContent");
    if (!pularCapiDaJornada) {
      post("/api/capi/event", {
        event_name: nome,
        event_id: id,
        event_source_url: location.href,
        language: idiomaDaPagina(),
        funil: funilId(),
        slot: extra.slot || slotDaPagina(),
        aff: jornada.aff || jornada.ref || "",
        product_code: extra.product_code || "",
        ttp: cookie("_ttp"),
        ttclid: jornada.ttclid || "",
        user_data: { fbc: cookie("_fbc"), fbp: cookie("_fbp"), email: extra.email || "", phone: extra.phone || "" },
        custom_data: { content_name: extra.slot || slotDaPagina(), value: extra.value, currency: extra.currency }
      }, nome === "InitiateCheckout" || nome === "AddToCart");
    }
    post("/api/tiktok/event", {
      event_name: nome,
      event_id: id,
      event_source_url: location.href,
      funil: funilId(),
      language: idiomaDaPagina(),
      slot: extra.slot || slotDaPagina(),
      ttp: cookie("_ttp"),
      ttclid: jornada.ttclid || "",
      email: extra.email || "",
      phone: extra.phone || ""
    });
    post("/api/track", {
      visitor_id: visitorId(),
      funil: funilId(),
      event: extra.track || nome,
      page: location.pathname,
      page_url: location.href,
      funnel_language: idiomaDaPagina(),
      fbc: cookie("_fbc"),
      fbp: cookie("_fbp"),
      metadata: Object.assign({ query: jornada, fonte_pixel: pixels.fonte }, extra.metadata || {})
    });
    return id;
  }

  function irParaCheckout(slot) {
    slot = slot || slotDaPagina();
    var jornada = persistir();
    var q = queryPersistida({
      funil: funilId(),
      idioma: idiomaDaPagina(),
      pagina: paginaDaPagina(),
      slot: slot,
      aff: jornada.aff || jornada.ref || ""
    });
    marcar("InitiateCheckout", { slot: slot, track: "checkout_click" });
    return fetch("/api/checkout/gateway?" + q.toString(), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.ok || !j.url) throw new Error((j && j.motivo) || "checkout");
        var destino = new URL(j.url);
        queryPersistida().forEach(function (valor, chave) {
          if (chave === "funil" || chave === "idioma" || chave === "slot" || chave === "produto" || chave === "pagina") return;
          if (!destino.searchParams.has(chave)) destino.searchParams.set(chave, valor);
        });
        var urlPagamento = destino.toString().replace(/%7C/gi, "|");
        location.href = urlPagamento;
        return urlPagamento;
      });
  }

  function ligarBotoes() {
    // O Insta já tem checkout.js nos botões data-checkout. Aqui só entra
    // quando a página segue o molde e ainda não ligou o próprio fluxo.
    if (document.querySelector('script[src*="checkout.js"]')) return;
    document.querySelectorAll("[data-checkout]").forEach(function (btn) {
      if (btn.getAttribute("data-checkout-jornada")) return;
      btn.setAttribute("data-checkout-jornada", "1");
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        irParaCheckout(chaveDoBotao(btn)).catch(function () {
          var lo = document.getElementById("payLoading");
          if (lo) lo.style.display = "none";
        });
      });
    });
  }

  function boot() {
    persistir();
    aplicarNosLinks();
    ligarBotoes();
    var primeiro = !sessionStorage.getItem("cupula_acesso");
    try { sessionStorage.setItem("cupula_acesso", "1"); } catch (e) {}

    var q = queryPersistida({
      host: location.hostname,
      funil: funilId(),
      idioma: idiomaDaPagina(),
      pagina: paginaDaPagina(),
      slot: slotDaPagina()
    });
    fetch("/api/pixel?" + q.toString(), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        pixels.meta = (j && j.pixel_id) || "";
        pixels.tiktok = (j && j.tiktok_pixel_id) || "";
        pixels.fonte = (j && j.fonte) || "";
        iniciarMeta(pixels.meta);
        iniciarTikTok(pixels.tiktok);
        marcar("PageView", { track: primeiro ? "novo_acesso" : "page_view" });
        marcar("ViewContent", { track: "view_content" });
      })
      .catch(function () {
        marcar("PageView", { track: primeiro ? "novo_acesso" : "page_view" });
      });
  }

  window.CupulaJornada = {
    params: persistir,
    query: queryPersistida,
    visitorId: visitorId,
    marcar: marcar,
    irParaCheckout: irParaCheckout,
    pagina: paginaDaPagina,
    checkoutsDaPagina: function () {
      var jornada = persistir();
      var q = queryPersistida({
        funil: funilId(),
        idioma: idiomaDaPagina(),
        pagina: paginaDaPagina(),
        aff: jornada.aff || jornada.ref || ""
      });
      return fetch("/api/checkout/pagina?" + q.toString(), { cache: "no-store" }).then(function (r) { return r.json(); });
    }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
