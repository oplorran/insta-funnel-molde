"use strict";

/**
 * server.js — modelo compartilhado dos projetos de funil
 * =====================================================
 *
 * Express servindo HTML/CSS/JS estaticos de `public/`. Todo funil novo parte
 * deste arquivo; o que muda entre eles e o `funnel.config.json` e as paginas
 * de `public/`. O protocolo de integracao (injeccao de pixel/modo/robo e
 * proxy /api/* -> Cupula Manager) fica neste arquivo e nao muda de um funil
 * para outro.
 *
 * Ordem das camadas (importa):
 *
 *   1. rotas locais   /api/health, /api/geo, /api/cloak/fp,
 *                     /api/insta/proxy-img, /api/avatar/:phone
 *   1b. rotas do funil `funil.js` (opcional, so deste funil)
 *   2. cloaking       decide se serve o funil ou a white page
 *   3. injecao        pixel do dominio, base da API, mute de previa
 *   4. estatico       o `public/`
 *   5. proxy          /api/* -> FUNNEL_API_BASE
 *
 * Fail-open em tudo: erro em qualquer camada opcional deixa a pagina passar.
 * Um bug aqui nao pode derrubar o funil.
 */

const compression = require("compression");
const cookieParser = require("cookie-parser");
const express = require("express");
const fs = require("fs");
const http = require("http");
const path = require("path");

// .env local do site (PORT, FUNNEL_API_BASE, FUNNEL_FUNIL_ID, chaves). Opcional:
// sem arquivo, tudo cai no ambiente do servidor. Nunca vai para o Git.
try { require("dotenv").config({ quiet: true }); } catch { /* sem dotenv */ }

const { blocoRobo, sessaoRobo } = require("./robo");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const CONFIG = lerConfig();

const PORT = Number(process.env.PORT || 3200);
const HOST = process.env.HOST || "0.0.0.0";
const API_BASE = String(process.env.FUNNEL_API_BASE || "").replace(/\/+$/, "");
// Id do funil no painel da Cupula. Site = funil proprio: cada deploy declara o
// seu. Sem `FUNNEL_FUNIL_ID` cai no `funil` do funnel.config.json.
const FUNNEL_ID_ENV = String(process.env.FUNNEL_FUNIL_ID || "").trim().toLowerCase();
const FUNNEL_ID = FUNNEL_ID_ENV
  || String(lerConfig().funil || "").trim().toLowerCase()
  || "molde";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function lerConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "funnel.config.json"), "utf8"));
  } catch {
    return { nome: "Funil", pixelPadraoEnv: "FB_PIXEL_ID", cloaking: {}, hub: [] };
  }
}

const LOG_PREFIXO = `[${String(CONFIG.nome || "funil").toLowerCase().replace(/\s+/g, "-")}]`;
function log(...args) { console.log(LOG_PREFIXO, ...args); }

// ---------------------------------------------------------------------------
// 1. Rotas locais
// ---------------------------------------------------------------------------

/**
 * Mapa dominio -> pixel, do env `PIXELS` (JSON). Tolerante a erro: um JSON
 * invalido vira mapa vazio em vez de derrubar o processo no boot.
 */
function mapaDePixels() {
  const bruto = String(process.env.PIXELS || "").trim();
  if (!bruto) return {};
  try {
    const obj = JSON.parse(bruto);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const limpo = {};
    for (const [host, id] of Object.entries(obj)) {
      const h = String(host).toLowerCase().replace(/^www\./, "").trim();
      const v = String(id || "").trim();
      if (h && /^\d{10,20}$/.test(v)) limpo[h] = v;
    }
    return limpo;
  } catch (erro) {
    log("PIXELS invalido (ignorado):", erro.message);
    return {};
  }
}

/** Host da requisicao, normalizado (sem www, sem porta). */
function hostDe(req) {
  const bruto = String(
    req.headers["x-forwarded-host"] || req.headers.host || req.hostname || "",
  ).split(",")[0];
  return bruto.trim().toLowerCase().replace(/^www\./, "").split(":")[0];
}

/**
 * Pixel do dominio, com o padrao do funil como reserva. Devolve "" quando
 * nao ha nada configurado — e nesse caso nenhum byte do HTML muda.
 *
 * So o mapa local (`PIXELS`) e o `FB_PIXEL_ID`. O pixel oficial vem da Cupula,
 * ver `pixelPara` — este aqui e o fallback de desenvolvimento.
 */
function pixelLocalPara(host) {
  const mapa = mapaDePixels();
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  if (h && mapa[h]) return mapa[h];
  // Casamento por sufixo: cadastrar "dominio.com" cobre "a.dominio.com".
  for (const [chave, id] of Object.entries(mapa)) {
    if (h.endsWith("." + chave)) return id;
  }
  const env = String(CONFIG.pixelPadraoEnv || "FB_PIXEL_ID");
  const padrao = String(process.env[env] || "").trim();
  return /^\d{10,20}$/.test(padrao) ? padrao : "";
}

/**
 * Cache host -> pixel (15s), igual ao `pixel-dominio.ts` da Cupula. Evita uma
 * ida a rede a cada HTML sem deixar o pixel velho preso por muito tempo.
 */
const cachePixel = new Map();
const PIXEL_TTL = 15_000;

function idiomaDoPedido(req) {
  const caminho = String((req && (req.path || req.url)) || "");
  const m = caminho.match(/\/(en|pt|es|fr|it|de|pt-iso|es-iso)(\/|$)/);
  if (m && m[1]) return m[1] === "pt-iso" ? "pt" : m[1] === "es-iso" ? "es" : m[1];
  return "en";
}

function marcaHtml(html, attr) {
  const re = new RegExp(attr + "=[\"']([^\"']+)[\"']", "i");
  const m = String(html || "").match(re);
  return m ? String(m[1] || "").trim() : "";
}

function contextoPixel(req, html) {
  const q = (req && req.query) || {};
  return {
    host: hostDe(req),
    aff: String(q.aff || q.ref || "").trim(),
    slot: marcaHtml(html, "data-slot") || String(q.slot || q.produto || "").trim(),
    idioma: String(q.idioma || q.lang || "").trim() || idiomaDoPedido(req),
    pagina: marcaHtml(html, "data-pagina") || String(q.pagina || "").trim(),
  };
}

/**
 * Pergunta o pixel a Cupula com host + afiliado + slot. O cache inclui esses
 * campos: na URL padrao do produtor o mesmo host serve pixels diferentes.
 */
async function pixelRemotoPara(ctx) {
  if (!API_BASE) return "";
  const h = String((ctx && ctx.host) || "").toLowerCase().replace(/^www\./, "");
  if (!h) return "";
  const chave = [h, ctx.aff || "", ctx.slot || "", ctx.idioma || "", ctx.pagina || ""].join("|");
  const agora = Date.now();
  const c = cachePixel.get(chave);
  if (c && agora - c.ts < PIXEL_TTL) return c.id;
  let id = "";
  try {
    const q = new URLSearchParams();
    q.set("host", h);
    q.set("funil", FUNNEL_ID);
    if (ctx.idioma) q.set("idioma", ctx.idioma);
    if (ctx.slot) q.set("slot", ctx.slot);
    if (ctx.aff) q.set("aff", ctx.aff);
    if (ctx.pagina) q.set("pagina", ctx.pagina);
    const r = await fetchComTimeout(`${API_BASE}/api/pixel?${q.toString()}`, 2500);
    const j = r && r.ok ? await r.json().catch(() => null) : null;
    const bruto = String((j && j.pixel_id) || "").trim();
    id = /^\d{10,20}$/.test(bruto) ? bruto : "";
  } catch { /* fail-open */ }
  cachePixel.set(chave, { id, ts: agora });
  if (cachePixel.size > 5000) {
    for (const [k, v] of cachePixel) if (agora - v.ts > PIXEL_TTL) cachePixel.delete(k);
  }
  return id;
}

/**
 * Pixel da pagina: produto do afiliado, senao dominio, senao produtor.
 * Sem resposta da Cupula, cai no mapa local e no padrao do funil.
 */
async function pixelPara(req, html) {
  const ctx = contextoPixel(req, html);
  const remoto = await pixelRemotoPara(ctx);
  if (remoto) return remoto;
  return pixelLocalPara(ctx.host);
}

function rotasLocais(app) {
  app.get("/api/health", (req, res) => {
    res.json({
      ok: true,
      funil: FUNNEL_ID,
      funilDaEnv: FUNNEL_ID_ENV || null,
      funilDoConfig: String(CONFIG.funil || "") || null,
      envDivergente: Boolean(FUNNEL_ID_ENV) && Boolean(CONFIG.funil) && FUNNEL_ID_ENV !== String(CONFIG.funil).toLowerCase(),
      nome: CONFIG.nome || null,
      apiBase: API_BASE || null,
      apiCentral: Boolean(API_BASE),
      pixels: Object.keys(mapaDePixels()).length,
      modo: MODO_PADRAO,
      cloaking: Boolean(cloakingAtivo()),
      uptime: Math.round(process.uptime()),
      ts: new Date().toISOString(),
    });
  });
  // Geo por IP, para as paginas personalizarem cidade/pais.
  app.get("/api/geo", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const ip = ipDoCliente(req);
      const publico = !ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1)/.test(ip);
      if (publico) return res.json({ ok: false, country: "", city: "" });
      const r = await fetchComTimeout(`http://ip-api.com/json/${ip}?fields=status,country,countryCode,city`, 2500);
      const j = r ? await r.json().catch(() => null) : null;
      if (!j || j.status !== "success") return res.json({ ok: false, country: "", city: "" });
      res.json({ ok: true, country: j.country || "", countryCode: j.countryCode || "", city: j.city || "" });
    } catch {
      res.json({ ok: false, country: "", city: "" });
    }
  });

  // Beacon de fingerprint do cloaker. Sempre 204: nunca revela a decisao.
  app.post("/api/cloak/fp", express.json({ limit: "4kb" }), (req, res) => {
    try {
      const corpo = req.body || {};
      if (corpo.headless === true || corpo.h === true) {
        res.cookie("cloak_fp", "1", {
          maxAge: 30 * 24 * 60 * 60 * 1000,
          httpOnly: true,
          sameSite: "lax",
        });
      }
    } catch { /* fail-open */ }
    res.status(204).end();
  });

  // Proxy de imagem (Instagram/WhatsApp) — evita CORS e esconde a origem.
  app.get("/api/insta/proxy-img", async (req, res) => {
    const alvo = String(req.query.url || "");
    const largura = String(req.query.w || "").replace(/\D/g, "");
    const img = await baixarImagem(alvo, largura);
    if (!img) return res.status(404).end();
    res.setHeader("Content-Type", img.tipo);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(img.buf);
  });

  // Avatar por telefone (WhatsApp). Delega para a API central quando existe;
  // sem API central, responde 404 e a pagina cai no placeholder dela.
  app.get(["/api/avatar/:phone", "/api/whatsapp-check/:phone"], async (req, res) => {
    if (!API_BASE) return res.status(404).json({ ok: false });
    const caminho = req.path.replace("/api/avatar/", "/api/whatsapp-check/");
    const r = await fetchComTimeout(`${API_BASE}${caminho}${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`, 6000);
    if (!r) return res.status(502).json({ ok: false });
    res.status(r.status);
    res.setHeader("Content-Type", r.headers.get("content-type") || "application/json");
    res.end(Buffer.from(await r.arrayBuffer()));
  });
}

// ---------------------------------------------------------------------------
// 2. Cloaking
// ---------------------------------------------------------------------------

const MOTIVO_BOT = [
  /googlebot/i, /bingbot/i, /slurp/i, /duckduckbot/i, /baiduspider/i, /yandexbot/i,
  /facebookexternalhit/i, /facebot/i, /twitterbot/i, /linkedinbot/i, /telegrambot/i,
  /pinterestbot/i, /perfectpay/i, /hotmart/i, /monetizze/i, /semrush/i, /ahrefs/i,
  /mj12bot/i, /dotbot/i, /petalbot/i, /bytespider/i, /gptbot/i, /claudebot/i,
  /applebot/i, /headlesschrome/i, /phantomjs/i, /puppeteer/i, /playwright/i,
  /selenium/i, /crawl/i, /spider/i, /bot\b/i, /scraper/i,
];

const MOTIVO_ADSPY = [
  /adspy/i, /bigspy/i, /poweradspy/i, /dropispy/i, /pipiads/i, /adplexity/i,
  /spyfu/i, /socialadscout/i, /adbeat/i, /anstrex/i, /minea/i, /droppoint/i,
  /nichescraper/i, /commerceinspector/i, /pexda/i, /thieve/i,
];

const REFERERS_SUSPEITOS = [
  "adspy.com", "bigspy.com", "poweradspy.com", "dropispy.com", "pipiads.com",
  "adplexity.com", "spyfu.com", "socialadscout.com", "anstrex.com", "adheart.me",
  "minea.com", "droppoint.io", "ecomhunt.com", "nichescraper.com",
  "similarweb.com", "builtwith.com", "wappalyzer.com",
];

const MOBILE_UA = [
  /Android/i, /webOS/i, /iPhone/i, /iPad/i, /iPod/i, /BlackBerry/i, /IEMobile/i,
  /Opera Mini/i, /Mobile/i, /CriOS/i, /FxiOS/i,
];

const META_CIDRS_V4 = [
  "31.13.24.0/21", "31.13.64.0/18", "45.64.40.0/22", "66.220.144.0/20",
  "69.63.176.0/20", "69.171.224.0/19", "74.119.76.0/22", "102.132.96.0/20",
  "103.4.96.0/22", "129.134.0.0/16", "157.240.0.0/16", "173.252.64.0/18",
  "179.60.192.0/22", "185.60.216.0/22", "204.15.20.0/22",
];

const CLICK_IDS = ["fbclid", "gclid", "ttclid", "twclid", "msclkid", "wbraid", "gbraid"];
const UTM_PAGA = /(fb|face|ig|insta|meta|google|gads|adwords|tiktok|tt|kwai|bing|cpc|ppc|paid|ads)/i;
const META_APP_UA = /\b(FBAN|FBAV|FB_IAB|FBIOS|Instagram)\b/i;

const ASSETS = [
  ".css", ".js", ".mjs", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico",
  ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp3", ".mp4", ".webm", ".ogg",
  ".wav", ".json", ".xml", ".txt", ".map", ".pdf", ".webmanifest", ".bin",
];

const SKIP_PREFIXOS = ["/api/", "/white", "/health"];
const SKIP_SUFIXOS = [/\/upsell(\/|$)/i, /\/remarketing(\/|$)/i, /\/refund(\/|$)/i, /\/recovery(\/|$)/i, /\/thanks(\/|$)/i];

function cloakingAtivo() {
  return String(process.env.CLOAKING_ENABLED || "false").toLowerCase() === "true";
}

function ehBot(ua) { return !ua || MOTIVO_BOT.some((p) => p.test(ua)); }
function ehMobile(ua) { return Boolean(ua) && MOBILE_UA.some((p) => p.test(ua)); }
function ehAsset(p) { const l = p.toLowerCase(); return ASSETS.some((e) => l.endsWith(e)); }
function ehPrefetch(req) {
  const h = req.headers || {};
  return [h["sec-purpose"], h["purpose"], h["x-purpose"], h["x-moz"]]
    .some((v) => v && /prefetch|prerender|preview/i.test(String(v)));
}
function ehAdSpy(ua) { return Boolean(ua) && MOTIVO_ADSPY.some((p) => p.test(ua)); }
function refererSuspeito(ref) {
  const l = String(ref || "").toLowerCase();
  return REFERERS_SUSPEITOS.some((d) => l.includes(d));
}
function ipDoCliente(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) { const p = fwd.split(",")[0].trim(); if (p) return p; }
  return req.headers["x-real-ip"] || req.ip || (req.socket && req.socket.remoteAddress) || "";
}
function ipParaLong(ip) {
  const p = String(ip).split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const o of p) { const x = parseInt(o, 10); if (isNaN(x) || x < 0 || x > 255) return null; n = n * 256 + x; }
  return n >>> 0;
}
function ipv4EmCidr(ip, cidr) {
  const [base, bitsStr] = cidr.split("/");
  const bits = parseInt(bitsStr, 10);
  const a = ipParaLong(ip); const b = ipParaLong(base);
  if (a === null || b === null) return false;
  if (bits <= 0) return true;
  if (bits >= 32) return a === b;
  const mask = (~((2 ** (32 - bits)) - 1)) >>> 0;
  return (a & mask) === (b & mask);
}
function ehIpMeta(ip) {
  if (!ip) return false;
  let s = String(ip);
  if (s.startsWith("::ffff:")) s = s.substring(7);
  if (s.includes(":")) return /^2a03:288[0-7]:/i.test(s) || s.toLowerCase().startsWith("2620:0:1c00");
  return META_CIDRS_V4.some((c) => ipv4EmCidr(s, c));
}

function sinalDeAnuncio(req) {
  if (req.cookies && req.cookies.cloak_pass === "1") return true;
  if (META_APP_UA.test(req.headers["user-agent"] || "")) return true;
  const q = req.query || {};
  for (const k of CLICK_IDS) if (q[k]) return true;
  if (q.utm_source && UTM_PAGA.test(String(q.utm_source))) return true;
  const ref = String(req.headers.referer || req.headers.referrer || "").toLowerCase();
  if (ref.includes("centerpag.com") || ref.includes("perfectpay.com")) return true;
  return false;
}

/** HTML da white page, do disco ou da URL configurada. */
async function lerWhitePage() {
  const alvo = String(process.env.CLOAKING_WHITE_URL || "").trim();
  if (!alvo) return null;
  if (alvo.startsWith("/")) {
    const rel = alvo.replace(/^\/+/, "");
    const arq = path.join(PUBLIC, rel.toLowerCase().endsWith(".html") ? rel : path.join(rel, "index.html"));
    if (arq.startsWith(PUBLIC) && fs.existsSync(arq)) return fs.readFileSync(arq, "utf8");
    return null;
  }
  const r = await fetchComTimeout(alvo, 3500);
  return r && r.ok ? r.text() : null;
}

function criarCloaking() {
  const paisesBloqueados = String(process.env.CLOAKING_BLOCKED_COUNTRIES || "")
    .split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
  const bloquearDesktop = String(process.env.CLOAKING_BLOCK_DESKTOP || "false").toLowerCase() === "true";
  const exigirClique = String(process.env.CLOAKING_REQUIRE_CLICKID || "false").toLowerCase() === "true";
  const tokenBypass = String(process.env.CLOAKING_BYPASS_TOKEN || "").trim();
  const ipsLiberados = String(process.env.CLOAKING_ALLOWED_IPS || "")
    .split(",").map((s) => s.trim()).filter(Boolean);

  return async function cloaking(req, res, next) {
    if (!cloakingAtivo()) return next();
    const host = hostDe(req);
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return next();
    const p = req.path || "/";
    if (SKIP_PREFIXOS.some((x) => p.startsWith(x))) return next();
    if (SKIP_SUFIXOS.some((re) => re.test(p))) return next();
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (ehAsset(p)) return next();

    // Bypass explicito: token na query, IP liberado, ou ?teste=1.
    const tok = req.query.cloak_bypass || req.query.cb;
    if (tokenBypass && tok === tokenBypass) return next();
    const ip = ipDoCliente(req);
    if (ip && ipsLiberados.includes(ip)) return next();
    const teste = req.query.teste || req.query.test;
    if (teste !== undefined && teste !== "" && teste !== "0") return next();
    // Cookie de passe: quem ja entrou no funil continua entrando.
    if (req.cookies && req.cookies.cloak_pass === "1") return next();

    const ua = req.headers["user-agent"] || "";
    let motivo = null;

    if (ehBot(ua)) motivo = "bot";
    if (!motivo && ehPrefetch(req)) motivo = "prefetch";
    if (!motivo && ehAdSpy(ua)) motivo = "adspy";
    if (!motivo && refererSuspeito(req.headers.referer || req.headers.referrer)) motivo = "referer";
    if (!motivo && ehIpMeta(ip)) motivo = "meta_ip";
    if (!motivo && exigirClique && !sinalDeAnuncio(req)) motivo = "no_clickid";
    if (!motivo && bloquearDesktop && !ehMobile(ua) && !sinalDeAnuncio(req)) motivo = "desktop";
    if (!motivo && req.cookies && req.cookies.cloak_fp === "1") motivo = "fingerprint";
    if (!motivo && paisesBloqueados.length) {
      const cc = await paisDoIp(ip);
      if (cc && paisesBloqueados.includes(cc)) motivo = "country";
    }

    if (!motivo) {
      // Passou: gruda o cookie de passe para as paginas seguintes do funil.
      try {
        res.cookie("cloak_pass", "1", { maxAge: 30 * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: "lax" });
      } catch { /* ignore */ }
      return next();
    }

    try { log("bloqueio:", motivo, "host:", host, "path:", p); } catch { /* ignore */ }
    const modo = String(process.env.CLOAKING_WHITE_MODE || "inline").toLowerCase();
    const html = await lerWhitePage().catch(() => null);
    if (html && modo === "inline") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(html);
    }
    const alvo = String(process.env.CLOAKING_WHITE_URL || "").trim();
    if (alvo && !alvo.startsWith("/")) return res.redirect(302, alvo);
    // Sem white page configurada: serve o funil mesmo. Bloquear sem ter o que
    // mostrar seria pior que deixar passar.
    return next();
  };
}

// Cache simples de pais por IP, para nao bater na API a cada pagina.
const cachePais = new Map();
async function paisDoIp(ip) {
  if (!ip) return null;
  const agora = Date.now();
  const c = cachePais.get(ip);
  if (c && agora - c.ts < 6 * 60 * 60 * 1000) return c.cc;
  const r = await fetchComTimeout(`http://ip-api.com/json/${ip}?fields=status,countryCode`, 2000);
  const j = r ? await r.json().catch(() => null) : null;
  const cc = j && j.status === "success" ? String(j.countryCode || "").toUpperCase() : null;
  cachePais.set(ip, { cc, ts: agora });
  if (cachePais.size > 5000) {
    for (const [k, v] of cachePais) if (agora - v.ts > 6 * 60 * 60 * 1000) cachePais.delete(k);
  }
  return cc;
}

// ---------------------------------------------------------------------------
// 3. Injecao no HTML
// ---------------------------------------------------------------------------

const MUTE = `<script>(function(){function z(n){try{n.muted=true;n.volume=0;if(n.pause)n.pause()}catch(e){}}try{var P=HTMLMediaElement.prototype,p=P.play;P.play=function(){z(this);return p.apply(this,arguments)};var A=window.Audio;window.Audio=function(){var a=new A(...arguments);z(a);return a};window.Audio.prototype=A.prototype;document.addEventListener("DOMContentLoaded",function(){document.querySelectorAll("audio,video").forEach(z)})}catch(e){}})();</script>`;

function snippetPixel(id) {
  return (
    '<script id="fb-pixel-dominio">' +
    "!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?" +
    "n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;" +
    "n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;" +
    "t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}" +
    "(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');" +
    `fbq('init','${id}');fbq('track','PageView');</script>`
  );
}

/**
 * Troca o pixel cravado no HTML pelo pixel do dominio.
 *
 * As paginas do funil trazem um `fbq('init', 'ID', userData)` de fabrica. Sem
 * esta troca o servidor so acertaria o `<noscript>` e o id errado seguiria
 * disparando. Cobre as tres formas: `fbq('init', 'ID')`,
 * `fbq('init', 'ID', userData)` e `fbq('set','autoConfig',false,'ID')`.
 */
function reescreverPixelHtml(html, pixelId) {
  if (!/^\d{5,}$/.test(pixelId)) return html;
  return html
    .replace(/fbq\(\s*(['"])init\1\s*,\s*(['"])\d+\2/g, (_m, q) => `fbq(${q}init${q}, ${q}${pixelId}${q}`)
    .replace(
      /fbq\(\s*(['"])set\1\s*,\s*(['"])autoConfig\2\s*,\s*false\s*,\s*(['"])\d+\3/g,
      (_m, q) => `fbq(${q}set${q}, ${q}autoConfig${q}, false, ${q}${pixelId}${q}`,
    )
    .replace(/(facebook\.com\/tr\?id=)\d+/gi, `$1${pixelId}`);
}

/**
 * Ajusta a base da API no cliente. As paginas apontam para o proprio origin
 * (a API costuma morar no mesmo dominio); quando `FUNNEL_API_BASE` esta
 * configurado aqui, o script aponta as chamadas para la.
 *
 * `apiCliente` do funnel.config.json decide:
 *   "central" (padrao)  reescreve /api/* para FUNNEL_API_BASE. Use quando as
 *                       paginas nao tem rotas proprias.
 *   "local"             nao reescreve: /api/* fica no proprio funil e o proxy
 *                       do servidor encaminha o que nao for rota local. Use
 *                       quando o funil tem `funil.js` (paginas com API propria).
 */
function apiNoCliente() {
  return String(CONFIG.apiCliente || "central").toLowerCase();
}

function scriptBaseApi() {
  if (!API_BASE) return "";
  if (apiNoCliente() === "local") return "";
  return `<script>(function(){
try{Object.defineProperty(window,"ZAPSPY_API_URL",{configurable:true,get:function(){return ${JSON.stringify(API_BASE)}},set:function(){}})}catch(e){}
try{Object.defineProperty(window,"FUNNEL_API_BASE",{configurable:true,get:function(){return ${JSON.stringify(API_BASE)}},set:function(){}})}catch(e){}
var _f=window.fetch;
window.fetch=function(input,init){
  try{
    var base=${JSON.stringify(API_BASE)};
    if(typeof input==="string"&&input.charAt(0)==="/"&&input.indexOf("/api/")===0) input=base+input;
    else if(typeof input==="string"&&/^https?:\\/\\/(localhost|127\\.0\\.0\\.1):3001\\b/i.test(input)) input=input.replace(/^https?:\\/\\/(localhost|127\\.0\\.0\\.1):3001/i,base);
  }catch(e){}
  return _f.call(this,input,init);
};
})();</script>`;
}

function injetarHead(html, bloco) {
  if (!bloco) return html;
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (m) => `${m}${bloco}`)
    : bloco + html;
}

/**
 * Modo do funil.
 *
 *   afiliado  trafego de afiliado: o checkout traduz o codigo do parceiro e,
 *             se o codigo so creditar em outra plataforma, troca o gateway.
 *   produtor  funil direto: checkout do painel, codigo vai cru.
 *
 * Padrao `afiliado`. Da para forcar por visita com `?modo=produtor` (grava
 * cookie de 30 dias), o que permite testar os dois no mesmo dominio.
 * Nenhuma pagina decide isso sozinha: o servidor injeta `window.__ZS_AFILIADO`
 * no <head>, antes de qualquer script da pagina.
 */
const MODO_PADRAO = String(process.env.FUNNEL_MODO || "afiliado").toLowerCase() === "produtor"
  ? "produtor"
  : "afiliado";

function modoDaRequisicao(req, res) {
  const doQuery = req.query ? String(req.query.modo || "").toLowerCase() : "";
  let modo = null;
  if (doQuery === "produtor" || doQuery === "afiliado") {
    modo = doQuery;
    try {
      res.cookie("funnel_modo", modo, { maxAge: 30 * 24 * 60 * 60 * 1000, sameSite: "lax" });
    } catch { /* fail-open */ }
  } else {
    const doCookie = req.cookies ? String(req.cookies.funnel_modo || "").toLowerCase() : "";
    modo = (doCookie === "produtor" || doCookie === "afiliado") ? doCookie : MODO_PADRAO;
  }
  return modo;
}

function scriptModo(req, res) {
  const modo = modoDaRequisicao(req, res);
  return `<script>window.__ZS_AFILIADO=${modo === "afiliado" ? "true" : "false"};` +
    `window.__ZS_MODO=${JSON.stringify(modo)};` +
    `window.__FUNNEL_ID=${JSON.stringify(FUNNEL_ID)};</script>`;
}

/** Serve HTML sempre injetando o que estiver ligado. Fail-open. */
async function enviarHtml(req, res, arquivo) {
  let html = await fs.promises.readFile(arquivo, "utf8");
  // Primeiro o modo: as paginas leem `window.__ZS_AFILIADO` no boot.
  try { html = injetarHead(html, scriptModo(req, res)); } catch { /* fail-open */ }
  try {
    if (!/js\/jornada\.js/.test(html)) {
      html = injetarHead(html, '<script src="/js/jornada.js?v=20261225utm" defer></script>');
    }
  } catch { /* fail-open */ }
  try {
    const px = await pixelPara(req, html);
    if (px) {
      // Alinha o pixel cravado no HTML (fbq init, autoConfig e <noscript>).
      html = reescreverPixelHtml(html, px);
      // O `pixel-loader` é a fonte ÚNICA de rastreamento: ele já injeta o stub,
      // faz o advanced matching, dispara PageView com eventID e espelha tudo no
      // CAPI. Se o snippet do servidor rodar junto, o stub é criado por ele,
      // `fbq('init')` roda sem `adv` e o PageView sai sem eventID — dois inits
      // no mesmo pixel e PageView que não deduplica. Só injetamos o snippet onde
      // a página não carrega o loader (upsell e afins).
      const temLoader = /js\/pixel-loader\.js/.test(html);
      const temJornada = /js\/jornada\.js/.test(html);
      // A jornada é a fonte única do molde: persistência, CAPI, TikTok e
      // PageView. O snippet antigo só entra se a página não carregar nem o
      // loader nem a jornada.
      if (!temLoader && !temJornada && !/fbq\(\s*['"]init['"]/.test(html)) html = injetarHead(html, snippetPixel(px));
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Vary", "Host, X-Forwarded-Host");
    }
  } catch { /* fail-open */ }
  // Robo de teste da Cupula: ligado so por `?robo=<sessao>`. Fora disso nao
  // muda um byte. O pixel vem do `px` da URL (escolha do painel) ou do host.
  try {
    const sessao = sessaoRobo(req);
    if (sessao) {
      const pxRobo = String(req.query.px || "").replace(/\D/g, "") || (await pixelPara(req, html));
      html = injetarHead(html, blocoRobo(pxRobo, sessao, CONFIG.robo || {}));
      res.setHeader("Cache-Control", "no-store");
    }
  } catch { /* fail-open */ }
  try { html = injetarHead(html, scriptBaseApi()); } catch { /* fail-open */ }
  try {
    if (String(req.query.previa || "") === "1") html = injetarHead(html, MUTE);
  } catch { /* fail-open */ }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(html);
}

// ---------------------------------------------------------------------------
// 4. Estatico + 5. Proxy
// ---------------------------------------------------------------------------

/**
 * Resolve a URL para um arquivo dentro de `public/`. Sem extensao, tenta
 * `.html` e `index.html` do diretorio — e assim que os funis navegam
 * (`/quiz/` -> `/quiz/index.html`).
 *
 * Barra depois de um arquivo (`/insta/en/cta.html/`) e link quebrado: a barra
 * e descartada e o arquivo resolve normalmente. Sem isso o caminho virava
 * `cta.html/index.html`, nao existia, e o fallback servia a home do funil (o
 * "hub") no lugar da pagina — era o que o Robo de teste exibia no quadro.
 */
function arquivoDe(urlPath) {
  let rel = decodeURIComponent(String(urlPath || "/").split("?")[0]);
  if (rel.endsWith("/") && /\.[a-z0-9]{1,8}\/+$/i.test(rel)) rel = rel.replace(/\/+$/, "");
  if (rel.endsWith("/")) rel += "index.html";
  else if (!path.extname(rel)) rel += ".html";
  const cheio = path.resolve(PUBLIC, "." + rel);
  if (cheio !== PUBLIC && !cheio.startsWith(PUBLIC + path.sep)) return null;
  try { return fs.statSync(cheio).isFile() ? cheio : null; } catch { return null; }
}

function criarProxy() {
  return async function proxy(req, res) {
    // 503 e não 404: 404 faz o funil parecer ter a rota quebrada, quando na
    // verdade o deploy está sem `FUNNEL_API_BASE`. O erro nomeia a variável.
    if (!API_BASE) {
      return res.status(503).json({
        ok: false,
        erro: "FUNNEL_API_BASE nao configurado no site",
        dica: "defina FUNNEL_API_BASE com a URL da Cupula Manager nas variaveis do site",
      });
    }
    const alvo = API_BASE + req.originalUrl;
    // `x-forwarded-host` leva o dominio do funil para a Cupula resolver o pixel
    // do host certo na CAPI, mesmo o proxy batendo no host da Cupula.
    //
    // `host`, `content-length`, `transfer-encoding` e `expect` saem do repasse.
    // O `content-length` do visitante descreve um corpo que já foi consumido
    // aqui e, junto com o `connection`, matava o fetch com "other side closed" —
    // todo POST via proxy virava 502. Detalhe que custou caro: `content-length:
    // undefined` NÃO é omitido pelo undici, ele manda o header inválido ("invalid
    // content-length header"), então a chave precisa ser apagada mesmo, como as
    // outras. `transfer-encoding: chunked` e `expect: 100-continue` também são
    // recusados pelo fetch. O undici recalcula todo o transporte.
    const cabecalhos = { ...req.headers };
    delete cabecalhos.host;
    delete cabecalhos["content-length"];
    delete cabecalhos["transfer-encoding"];
    delete cabecalhos.expect;
    const init = {
      method: req.method,
      headers: {
        ...cabecalhos,
        "x-forwarded-host": hostDe(req),
        "x-forwarded-proto": String(req.protocol || "https"),
      },
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      const partes = [];
      for await (const p of req) partes.push(p);
      init.body = Buffer.concat(partes);
    }
    const r = await fetchComTimeout(alvo, 15000, init);
    if (!r) return res.status(502).json({ ok: false, erro: "api indisponivel" });
    res.status(r.status);
    for (const [k, v] of r.headers) {
      if (["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k.toLowerCase())) continue;
      try { res.setHeader(k, v); } catch { /* ignore */ }
    }
    res.end(Buffer.from(await r.arrayBuffer()));
  };
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

async function fetchComTimeout(url, ms, init) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    const r = await fetch(url, { ...(init || {}), signal: ctrl.signal });
    clearTimeout(t);
    return r;
  } catch (e) {
    // Log sempre: este catch é o único ponto em que a causa real de um proxy
    // quebrado existiria. Sem ele o 502 saía mudo e o diagnóstico virou
    // tentativa às cegas.
    log("fetch falhou:", url, e && e.message);
    return null;
  }
}

const CABECALHO_IMG = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.instagram.com/",
};

function hostDeImagemOk(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return /(cdninstagram\.com|fbcdn\.net|instagram\.com|whatsapp\.net|whatsapp\.com|lookaside\.facebook\.com|weserv\.nl|wsrv\.nl)/i.test(h);
  } catch { return false; }
}

async function baixarImagem(url, largura) {
  let orig = String(url || "").trim();
  try {
    if (/weserv\.nl|wsrv\.nl/i.test(orig)) {
      const inner = new URL(orig).searchParams.get("url") || "";
      if (inner) orig = /^https?:/i.test(inner) ? inner : `https://${inner}`;
    }
  } catch { /* keep */ }
  if (!orig || !/^https?:/i.test(orig) || !hostDeImagemOk(orig)) return null;
  const limpo = orig.replace(/^https?:\/\//, "");
  const size = largura ? `&w=${largura}&h=${largura}&fit=cover&q=82` : "";
  const tentativas = [
    `https://images.weserv.nl/?url=${encodeURIComponent(limpo)}${size}`,
    `https://wsrv.nl/?url=${encodeURIComponent(limpo)}${size}`,
    orig,
  ];
  for (const t of tentativas) {
    const r = await fetchComTimeout(t, 8000, { headers: CABECALHO_IMG });
    if (!r || !r.ok) continue;
    const tipo = r.headers.get("content-type") || "";
    if (!/image\//i.test(tipo) && !/octet-stream/i.test(tipo)) continue;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 200 || buf[0] === 0x3c) continue;
    return { buf, tipo: /image\//i.test(tipo) ? tipo : "image/jpeg" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(compression());
app.use(cookieParser());

const estatico = express.static(PUBLIC, {
  maxAge: "1h",
  etag: true,
  index: ["index.html"],
  setHeaders(res, arq) {
    if (/\.html?$/i.test(arq)) res.setHeader("Cache-Control", "no-cache");
  },
});

// 1. rotas locais (antes do estatico: sao mais especificas que um arquivo)
rotasLocais(app);

// 1b. rotas proprias do funil (opcional). O funil declara `funil.js` na raiz
// exportando `rotas(ctx)`; o protocolo continua todo aqui. Sem o arquivo, nada
// muda. `ctx` entrega o que o funil precisa para falar com a Cupula sem repetir
// configuracao: fetch com timeout, host do visitante e o id do funil.
const FUNIL_LOCAL = (() => {
  try {
    const mod = require(path.join(ROOT, "funil.js"));
    return typeof mod?.rotas === "function" ? mod : null;
  } catch (erro) {
    if (erro && erro.code !== "MODULE_NOT_FOUND") log("funil.js ignorado:", erro.message);
    return null;
  }
})();

if (FUNIL_LOCAL) {
  try {
    FUNIL_LOCAL.rotas({
      app,
      apiBase: API_BASE,
      funilId: FUNNEL_ID,
      hostDe,
      ipDoCliente,
      fetchComTimeout,
      log,
      // Paginas do funil por rota propria (ex.: /comprar), passando pela
      // injecao de pixel/modo — igual ao que o estatico faria.
      pagina(rel) {
        return (req, res) => {
          const alvo = arquivoDe(rel);
          if (!alvo) return res.status(404).end();
          return enviarHtml(req, res, alvo).catch(() => res.status(404).end());
        };
      },
    });
    log("rotas do funil: funil.js");
  } catch (erro) {
    log("falha ao montar funil.js (seguindo sem):", erro.message);
  }
}

// 2. cloaking
app.use(criarCloaking());

// 3. injecao: intercepta o que o estatico ia servir como HTML
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const alvo = arquivoDe(req.path);
  if (!alvo || !/\.html?$/i.test(alvo)) return next();
  return enviarHtml(req, res, alvo).catch(() => next());
});

// 4. estatico
app.use(estatico);

// 5. proxy de API
app.use("/api", criarProxy());

app.use((req, res) => {
  const home = arquivoDe("/index.html");
  if (home) return enviarHtml(req, res, home).catch(() => res.status(404).end());
  res.status(404).send("nao encontrado");
});

const servidor = http.createServer(app);
servidor.listen(PORT, HOST, () => {
  log(`no ar em http://localhost:${PORT}`);
  if (!API_BASE) {
    // Fail-open é proposital: o site abre mesmo assim. Mas sem isso o funil
    // subia "no ar" e só falhava na cara do visitante, um `404` seco por
    // checkout. O aviso tem que aparecer para quem faz o deploy.
    log("=".repeat(66));
    log("ATENCAO: FUNNEL_API_BASE nao configurado neste site.");
    log("Sem ela: /api/* responde 503, checkout e pixel nao resolvem e o");
    log("Purchase nao sai. Defina nas variaveis do site, por exemplo:");
    log(`  FUNNEL_API_BASE=https://cupula-manager.cupulaserver.online`);
    log(`  FUNNEL_FUNIL_ID=<slug do funil cadastrado no painel>`);
    log("=".repeat(66));
  }
  log(`api central: ${API_BASE || "(ausente)"}`);
  log(`cloaking: ${cloakingAtivo() ? "ligado" : "desligado"}`);
  // Divergencia de id nao quebra nada na hora: o funil sobe, serve as paginas
  // e le checkout/pixel/leads de OUTRO funil. E o tipo de erro que passa
  // despercebido justamente porque nao quebra.
  const doConfig = String(CONFIG.funil || "").toLowerCase();
  if (FUNNEL_ID_ENV && doConfig && FUNNEL_ID_ENV !== doConfig) {
    log("=".repeat(66));
    log(`ATENCAO: FUNNEL_FUNIL_ID="${FUNNEL_ID_ENV}" mas o funnel.config.json e "${doConfig}".`);
    log(`Vale a env: checkout, pixel, leads e track vao para o funil "${FUNNEL_ID_ENV}".`);
    log(`Se o site e o "${doConfig}", corrija FUNNEL_FUNIL_ID.`);
    log("=".repeat(66));
  }
});

for (const sinal of ["SIGTERM", "SIGINT"]) {
  process.once(sinal, () => {
    log("encerrando");
    servidor.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
