/**
 * Rotas proprias do funil "insta" (Insta Stalker).
 *
 * Este funil nasceu no guardnest-app (`backend/public/aff/insta-stalker`) e as
 * paginas chamam a API local `/api/insta/*` — nao a API central da Cupula. As
 * rotas abaixo reproduzem o contrato que as paginas ja esperavam, sobre uma
 * unica fonte externa (RapidAPI "Real-Time Instagram Scraper"), com cache e
 * coalescencia.
 *
 * O protocolo da Cupula (leads, track, capi, checkout, pixel) continua no
 * `server.js` — nada aqui duplica aquilo.
 *
 * Envs:
 *   RAPIDAPI_KEY / RAPIDAPI_KEY_INSTA   chave da RapidAPI (obrigatoria)
 *   INSTA_RAPIDAPI_HOST                 host do provedor (default abaixo)
 *   INSTA_CACHE_MIN                     TTL do cache em minutos (default 360)
 */

const TTL = (() => {
  const v = parseFloat(process.env.INSTA_CACHE_MIN);
  return (Number.isFinite(v) && v > 0 ? v : 360) * 60 * 1000;
})();
const MAX_CACHE = 2000;
const HOST_PADRAO = "real-time-instagram-scraper-api1.p.rapidapi.com";
const TIMEOUT = 25000;
// Parser só nas rotas que leem o corpo. Um `express.json` global esvaziaria o
// proxy `/api/*`, que encaminha o stream cru de PageView e ViewContent.
const lerJson = require("express").json({ limit: "64kb" });
// O snapshot de perfil leva listas de following/followers/posts e passa fácil de 64kb.
const lerJsonCache = require("express").json({ limit: "2mb" });

const cache = new Map(); // chave -> { json, ts }
const emVoo = new Map(); // chave -> Promise

const chave = () => process.env.RAPIDAPI_KEY_INSTA || process.env.RAPIDAPI_KEY || "";
const host = () => process.env.INSTA_RAPIDAPI_HOST || HOST_PADRAO;

function guardar(k, json) {
  if (cache.size >= MAX_CACHE && !cache.has(k)) {
    const maisAntigo = cache.keys().next().value;
    if (maisAntigo !== undefined) cache.delete(maisAntigo);
  }
  cache.set(k, { json, ts: Date.now() });
}

function doCache(k) {
  const item = cache.get(k);
  if (!item) return null;
  return item; // expirado ainda serve de ultimo recurso bom
}

/** GET no provedor, desembrulhando o envelope { data, status, message }. */
async function pedir(caminho, params, fetchComTimeout) {
  const chaveApi = chave();
  if (!chaveApi) throw new Error("RAPIDAPI_KEY ausente");
  const url = `https://${host()}${caminho}?${new URLSearchParams(params)}`;
  const r = await fetchComTimeout(
    url,
    TIMEOUT,
    { headers: { "x-rapidapi-key": chaveApi, "x-rapidapi-host": host() } },
  );
  if (!r) throw new Error("provedor indisponivel");
  const texto = await r.text();
  let json = null;
  try { json = JSON.parse(texto); } catch { json = null; }
  if (!r.ok) {
    const erro = new Error(`provedor ${r.status}: ${texto.slice(0, 120)}`);
    erro.status = r.status;
    throw erro;
  }
  if (json && json.status === "error") throw new Error(String(json.message || "provedor recusou"));
  return json && json.data !== undefined && json.data !== null ? json.data : json;
}

/** Cache + coalescencia: duas buscas iguais simultaneas gastam uma chamada so. */
async function buscar(k, caminho, params, fetchComTimeout) {
  const item = doCache(k);
  if (item && Date.now() - item.ts < TTL) return { json: item.json, cache: true };
  if (emVoo.has(k)) return { json: await emVoo.get(k), cache: true };
  const promessa = (async () => {
    try {
      const json = await pedir(caminho, params, fetchComTimeout);
      guardar(k, json);
      return json;
    } catch (erro) {
      // API fora: devolve o ultimo snapshot bom, mesmo expirado, para nao
      // derrubar o funil na cara do visitante.
      if (item) return item.json;
      throw erro;
    } finally {
      emVoo.delete(k);
    }
  })();
  emVoo.set(k, promessa);
  return { json: await promessa, cache: false };
}

/** Envelope que o front espera: { user } embrulhado E campos no topo. */
function envelopeUsuario(u) {
  if (!u || typeof u !== "object") return null;
  return Object.assign({}, u, { user: u });
}

/** Normaliza uma lista de pessoas (mesmo shape do guardnest). */
function pessoas(arr) {
  // O criterio "sem profile_pic_id = conta sem foto" so vale quando a lista
  // REALMENTE traz profile_pic_id. Este provedor nao manda esse campo, entao
  // sem a checagem de maioria toda foto era zerada.
  const lista = (arr || []).filter((x) => x && typeof x === "object");
  const comPicId = lista.filter((x) => x.profile_pic_id).length;
  const usaPicId = comPicId > 0 && comPicId >= lista.length / 2;
  return lista.map((x) => {
    const anon = x.has_anonymous_profile_picture === true || (usaPicId && !x.profile_pic_id);
    return {
      pk: x.pk || x.id || x.user_id || null,
      username: x.username || "",
      full_name: x.full_name || "",
      profile_pic_url: anon
        ? ""
        : (x.hd_profile_pic_url_info?.url || x.profile_pic_url || x.profile_pic_url_hd || ""),
      is_private: !!x.is_private,
      is_verified: !!x.is_verified,
      has_anonymous_profile_picture: anon,
    };
  });
}

/** Resolve @ ou id -> identificador aceito pelo provedor. */
function identDe(req) {
  const bruto = req.query.username || req.query.userid || req.query.username_or_id;
  return bruto ? String(bruto).replace(/^@+/, "").trim() : "";
}

module.exports = {
  rotas(ctx) {
    const { app, fetchComTimeout, log } = ctx;

    app.use((req, res, next) => {
      const p = String(req.path || "");
      if (/^\/(aff\/)?insta-stalker(\/|$)/.test(p) || /^\/insta(\/|$)/.test(p)) {
        return res.status(404).send("nao encontrado");
      }
      next();
    });

    // Sem chave o funil ainda abre; as telas de perfil e que ficam sem dados.
    if (!chave()) log("aviso: RAPIDAPI_KEY ausente — /api/insta/* sem fonte externa");

    // Busca de perfil por @ (usuario). Devolve o shape completo do provedor.
    app.get("/api/insta/userinfo-username", async (req, res) => {
      const ident = identDe(req);
      if (!ident) return res.status(400).json({ error: "Username required" });
      if (/\s/.test(ident)) return res.status(400).json({ error: "name_not_username" });
      try {
        const { json, cache: hit } = await buscar(`u:${ident}`, "/v1/user_info", { username_or_id: ident }, fetchComTimeout);
        const u = json?.user || json;
        if (!u || !(u.username || u.pk || u.id)) return res.status(404).json({ error: "User not found" });
        res.setHeader("Cache-Control", "private, max-age=60");
        if (hit) res.setHeader("X-Cache", "hit");
        res.json(envelopeUsuario(u));
      } catch (erro) {
        log("insta userinfo-username:", erro.message);
        if (erro.status === 404) return res.status(404).json({ error: "User not found" });
        res.status(502).json({ error: erro.message });
      }
    });

    // Perfil e id: o provedor aceita id direto, entao serve os dois caminhos.
    app.get(["/api/insta/userinfo", "/api/insta/userid"], async (req, res) => {
      const ident = identDe(req);
      if (!ident) return res.status(400).json({ error: "User ID required" });
      try {
        const { json } = await buscar(`u:${ident}`, "/v1/user_info", { username_or_id: ident }, fetchComTimeout);
        const u = json?.user || json;
        if (!u || !(u.username || u.pk || u.id)) return res.status(404).json({ error: "User not found" });
        // `/userid` espera o id em `id`/`data`; `/userinfo` espera o usuario.
        if (req.path.endsWith("/userid")) return res.json({ data: String(u.pk || u.id || ""), id: String(u.pk || u.id || "") });
        res.json(envelopeUsuario(u));
      } catch (erro) {
        log("insta userinfo:", erro.message);
        res.status(502).json({ error: erro.message });
      }
    });

    app.get("/api/insta/userposts", async (req, res) => {
      const ident = identDe(req);
      if (!ident) return res.status(400).json({ error: "User ID required" });
      try {
        const params = { username_or_id: ident, count: "12" };
        if (req.query.max_id) params.max_id = String(req.query.max_id);
        const { json } = await buscar(`p:${ident}:${req.query.max_id || ""}`, "/v1/user_posts", params, fetchComTimeout);
        const itens = json?.items || json?.posts || (Array.isArray(json) ? json : []);
        res.setHeader("Cache-Control", "private, max-age=120");
        res.json({ items: itens, posts: itens, next_max_id: json?.next_max_id || null });
      } catch (erro) {
        log("insta userposts:", erro.message);
        res.status(502).json({ error: erro.message });
      }
    });

    // Seguidores e seguindo: o front chama os dois com `username_or_id`.
    app.get(["/api/insta/userfollowing", "/api/insta/userfollowers"], async (req, res) => {
      const ident = identDe(req);
      if (!ident) return res.status(400).json({ error: "User ID required" });
      const seguindo = req.path.endsWith("userfollowing");
      // O provedor descontinuou `user_followers_adv` e manda usar `user_followers`.
      const caminho = seguindo ? "/v1/user_following" : "/v1/user_followers";
      try {
        const params = { username_or_id: ident, count: "50" };
        if (req.query.max_id) params.max_id = String(req.query.max_id);
        const { json } = await buscar(`f:${seguindo}:${ident}:${req.query.max_id || ""}`, caminho, params, fetchComTimeout);
        let lista = json?.users || json?.following || json?.followers || [];
        const borda = json?.edge_followed_by?.edges || json?.edge_follow?.edges;
        if (!lista.length && Array.isArray(borda)) lista = borda.map((e) => e?.node || e);
        const proximo = json?.next_max_id
          || json?.edge_followed_by?.page_info?.end_cursor
          || json?.edge_follow?.page_info?.end_cursor
          || null;
        res.setHeader("Cache-Control", "private, max-age=120");
        res.json({ users: pessoas(Array.isArray(lista) ? lista : []), pagination_token: proximo });
      } catch (erro) {
        log("insta follow:", erro.message);
        res.status(502).json({ error: erro.message });
      }
    });

    app.get("/api/insta/similarusers", async (req, res) => {
      const ident = identDe(req);
      if (!ident) return res.status(400).json({ error: "User ID required" });
      try {
        const { json } = await buscar(`s:${ident}`, "/v1/similar_users_v2", { username_or_id: ident }, fetchComTimeout);
        const lista = json?.users || json?.items || (Array.isArray(json) ? json : []);
        res.setHeader("Cache-Control", "private, max-age=300");
        res.json({ users: pessoas(Array.isArray(lista) ? lista : []) });
      } catch (erro) {
        log("insta similarusers:", erro.message);
        res.status(502).json({ error: erro.message });
      }
    });

    // Cache de perfil proprio do funil (contas privadas que ja foram publicas).
    // Sem banco aqui: o snapshot vive no cache de memoria desta instancia.
    app.get("/api/insta/cache-profile", (req, res) => {
      const u = String(req.query.username || "").replace(/^@+/, "").trim().toLowerCase();
      if (!u) return res.json(null);
      const item = doCache(`cp:${u}`);
      if (!item) return res.json(null);
      res.json(item.json);
    });

    app.post("/api/insta/cache-profile", lerJsonCache, (req, res) => {
      let corpo = req.body || {};
      if (typeof corpo === "string") { try { corpo = JSON.parse(corpo); } catch { corpo = {}; } }
      const u = String(corpo.username || "").replace(/^@+/, "").trim().toLowerCase();
      if (!u) return res.status(400).json({ ok: false });
      guardar(`cp:${u}`, { username: u, following: corpo.following || [], followers: corpo.followers || [], posts: corpo.posts || [] });
      res.json({ ok: true });
    });

    // Chegada de afiliado e passos da jornada. A Cupula ja tem /api/track; aqui
    // so traduzimos para o protocolo dela, sem segurar a resposta.
    app.post("/api/insta/landing", lerJson, async (req, res) => {
      res.status(204).end();
      try {
        const b = req.body || {};
        await fetchComTimeout(`${ctx.apiBase}/api/track`, 6000, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-host": ctx.hostDe(req) },
          body: JSON.stringify({
            visitor_id: b.visitor_id,
            event: "affiliate_landing",
            page_url: b.page_url,
            funnel_language: b.language || "en",
            funil: ctx.funilId,
          }),
        });
      } catch (erro) { log("insta landing:", erro.message); }
    });

    app.post("/api/insta/step", lerJson, async (req, res) => {
      res.status(204).end();
      try {
        const b = req.body || {};
        await fetchComTimeout(`${ctx.apiBase}/api/track`, 6000, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-host": ctx.hostDe(req) },
          body: JSON.stringify({
            visitor_id: b.visitor_id,
            event: `insta_${b.step || "step"}`,
            page: b.page,
            page_url: b.page_url,
            funnel_language: b.language || "en",
            funil: ctx.funilId,
            metadata: b.extra || {},
          }),
        });
      } catch (erro) { log("insta step:", erro.message); }
    });

    // Lead do funil -> /api/leads da Cupula. Traduz os nomes de campo.
    app.post("/api/insta/lead", lerJson, async (req, res) => {
      const b = req.body || {};
      const username = String(b.username_searched || b.username || "").trim();
      const email = String(b.email || "").trim();
      const telefone = String(b.phone || "").trim();
      if (!username) return res.status(400).json({ error: "Username searched required" });
      // Ping sem contato (so busca) nao vira lead: /api/leads exige email ou phone.
      if (!email && !telefone) return res.json({ success: true, pulado: true });
      try {
        const r = await fetchComTimeout(`${ctx.apiBase}/api/leads`, 8000, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-host": ctx.hostDe(req) },
          body: JSON.stringify({
            funil: ctx.funilId,
            visitor_id: b.visitor_id,
            name: b.name,
            email,
            phone: telefone,
            country: b.country_code || b.country,
            funnel_language: b.language || "en",
            fbc: b.fbc,
            fbp: b.fbp,
            utm_source: b.utm_source,
            utm_medium: b.utm_medium,
            utm_campaign: b.utm_campaign,
            utm_content: b.utm_content,
            utm_term: b.utm_term,
          }),
        });
        const ok = r && r.ok;
        res.status(ok ? 200 : 502).json({ success: !!ok });
      } catch (erro) {
        log("insta lead:", erro.message);
        res.status(502).json({ success: false });
      }
    });

    // Config publica: precos e links de checkout vem da Cupula por idioma/slot.
    // O front pergunta `?lang=xx` e le `checkout_url_<lang>`. Sem `lang` o
    // idioma sai do caminho da pagina (`/pt/...`), nunca do default `en` — o
    // default fixo fazia o pt resolver produto no idioma errado e voltar vazio.
    app.get("/api/insta/config", async (req, res) => {
      const doRef = (() => {
        try {
          const ref = String(req.get("referer") || "");
          const m = new URL(ref).pathname.match(/^\/([a-z]{2}(?:-iso)?)(?:\/|$)/);
          return m ? m[1] : "";
        } catch { return ""; }
      })();
      const idiomaBruto = String(req.query.lang || doRef || "en").slice(0, 6).toLowerCase();
      const idioma = idiomaBruto === "pt-iso" ? "pt" : idiomaBruto === "es-iso" ? "es" : idiomaBruto;
      const aff = String(req.query.aff || req.query.ref || "").trim();
      const daPagina = async (lg) => {
        try {
          const url = new URL(`${ctx.apiBase}/api/checkout/pagina`);
          url.searchParams.set("funil", ctx.funilId);
          url.searchParams.set("idioma", lg);
          url.searchParams.set("pagina", "cta.html");
          if (aff) url.searchParams.set("aff", aff);
          const r = await fetchComTimeout(url.toString(), 8000);
          const j = r ? await r.json().catch(() => null) : null;
          if (j && j.motivo === "pagina_nao_cadastrada") return { bloqueado: true, lista: [] };
          return { bloqueado: false, lista: j && Array.isArray(j.checkouts) ? j.checkouts : [] };
        } catch { return { bloqueado: false, lista: [] }; }
      };
      const urlDaChave = (lista, nomes) => {
        for (const nome of nomes) {
          const achado = lista.find((c) => c && c.ok && (c.slot === nome || (c.checkout && c.checkout.produto === nome)) && c.url);
          if (achado) return String(achado.url);
        }
        return "";
      };
      // Sem produto no idioma pedido, tenta o ingles e depois o portugues: o
      // funil nunca fica sem checkout por falta de cadastro de um idioma.
      const planosDoIdioma = async (pedido) => {
        for (const lg of [...new Set([pedido, "en", "pt"])]) {
          const pagina = await daPagina(lg);
          if (pagina.bloqueado) return { basico: "", completo: "" };
          const lista = pagina.lista;
          const basico = urlDaChave(lista, ["basic", "basico", "front"]);
          const completo = urlDaChave(lista, ["completo", "complete"]);
          if (basico || completo) return { basico, completo };
        }
        return { basico: "", completo: "" };
      };
      // Pixel do host: o pixel-loader le `pixel_id_<idioma>` daqui. Sem pixel
      // resolvido ele cai no conjunto fixo que ja vem no arquivo.
      const pixel = async () => {
        try {
          const url = new URL(`${ctx.apiBase}/api/pixel`);
          url.searchParams.set("host", ctx.hostDe(req));
          url.searchParams.set("funil", ctx.funilId);
          url.searchParams.set("idioma", idioma);
          url.searchParams.set("slot", String(req.query.slot || "front"));
          url.searchParams.set("pagina", String(req.query.pagina || "index.html"));
          if (aff) url.searchParams.set("aff", aff);
          const r = await fetchComTimeout(url.toString(), 6000);
          const j = r ? await r.json().catch(() => null) : null;
          return j?.pixel_id || "";
        } catch { return ""; }
      };
      const idiomasConfig = ["en", "pt", "es", "fr", "de", "it"];
      const [planosPorIdioma, pixelId] = await Promise.all([
        Promise.all(idiomasConfig.map(async (lg) => [lg, await planosDoIdioma(lg)])),
        pixel(),
      ]);
      res.setHeader("Cache-Control", "private, no-store");
      const resposta = {
        capi_enabled: true,
        price_basic: idioma === "en" ? 47 : 37,
        price_complete: 67,
        currency: idioma === "pt" ? "BRL" : "USD",
      };
      if (pixelId) for (const lg of idiomasConfig) resposta[`pixel_id_${lg}`] = pixelId;
      for (const [lg, planos] of planosPorIdioma) {
        const basico = planos.basico;
        const completo = planos.completo || planos.basico;
        resposta[`checkout_url_${lg}`] = completo || basico;
        resposta[`checkout_url_${lg}_basic`] = basico;
        resposta[`checkout_url_${lg}_complete`] = completo;
      }
      if (aff) resposta[`aff_${idioma}`] = aff;
      res.json(resposta);
    });

    app.get("/api/insta/checkout-config", (req, res) => {
      res.json({ success: true });
    });

    // Checkout de UM slot (front, up1, up2...), para o upsell não herdar o
    // código do front. O gateway da Cupula resolve o código do slot: a
    // PerfectPay emite um código por produto e só credita o daquele produto.
    app.get("/api/insta/checkout", async (req, res) => {
      const slot = String(req.query.slot || req.query.produto || "front").trim().toLowerCase();
      const doRef = (() => {
        try {
          const ref = String(req.get("referer") || "");
          const m = new URL(ref).pathname.match(/\/([a-z]{2}(?:-iso)?)(?:\/|$)/);
          return m ? m[1] : "";
        } catch { return ""; }
      })();
      const idioma = String(req.query.lang || doRef || "en").slice(0, 6).toLowerCase();
      const aff = String(req.query.aff || req.query.ref || "").trim();
      const upsell = req.query.upsell === "1" || /^up[1-9]$/.test(slot);
      try {
        const url = new URL(`${ctx.apiBase}/api/checkout/gateway`);
        url.searchParams.set("funil", ctx.funilId);
        url.searchParams.set("idioma", idioma);
        url.searchParams.set("slot", slot);
        url.searchParams.set("pagina", String(req.query.pagina || (upsell ? `upsell/${slot}` : "cta.html")));
        if (aff) url.searchParams.set("aff", aff);
        if (upsell) url.searchParams.set("upsell", "1");
        const r = await fetchComTimeout(url.toString(), 8000);
        // 409 = checkout existe, mas o afiliado não tem código deste slot.
        // Sem código a URL do produtor não sai: a página precisa recusar.
        const j = r ? await r.json().catch(() => null) : null;
        if (!j) return res.status(502).json({ ok: false, motivo: "cupula", slot, idioma });
        if (!j.ok) {
          return res.status(r.status === 409 ? 409 : 404).json({
            ok: false,
            motivo: j.motivo || "checkout_nao_encontrado",
            slot,
            idioma,
          });
        }
        res.setHeader("Cache-Control", "private, no-store");
        res.json({ ok: true, slot, idioma, url: j.url, aff_aplicado: j.aff_aplicado, origem_codigo: j.origem_codigo });
      } catch (erro) {
        log("insta checkout:", erro.message);
        res.status(502).json({ ok: false, motivo: "cupula" });
      }
    });

    // Pixel do host (a Cupula resolve por dominio; nunca devolve token).
    app.get("/api/insta/pixel", async (req, res) => {
      try {
        const url = new URL(`${ctx.apiBase}/api/pixel`);
        url.searchParams.set("host", ctx.hostDe(req));
        url.searchParams.set("funil", ctx.funilId);
        url.searchParams.set("idioma", String(req.query.lang || req.query.idioma || "en"));
        url.searchParams.set("slot", String(req.query.slot || "front"));
        const aff = String(req.query.aff || req.query.ref || "").trim();
        if (aff) url.searchParams.set("aff", aff);
        const r = await fetchComTimeout(url.toString(), 6000);
        const j = r ? await r.json().catch(() => null) : null;
        res.json({ pixel_id: j?.pixel_id || null });
      } catch {
        res.json({ pixel_id: null });
      }
    });

    // Sonda de modo sombra do cloaker: por ora so confirma o recebimento.
    app.post("/api/insta/stealth", (req, res) => res.status(204).end());

    // Chamada crua do funil -> CAPI da Cupula (mesmo payload, so troca o host).
    app.post("/api/insta/capi", lerJson, async (req, res) => {
      const b = req.body || {};
      try {
        const r = await fetchComTimeout(`${ctx.apiBase}/api/capi/event`, 10000, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-host": ctx.hostDe(req),
            "user-agent": req.headers["user-agent"] || "",
          },
          body: JSON.stringify({
            event_name: b.event_name,
            event_id: b.event_id,
            event_source_url: b.event_source_url,
            funnel_language: b.language,
            client_ip: b.client_ip,
            funil: ctx.funilId,
            aff: b.aff || b.ref,
            slot: b.slot,
            product_code: b.product_code || b.productCode,
            user_data: b.user_data,
            custom_data: b.custom_data,
          }),
        });
        const j = r ? await r.json().catch(() => ({})) : {};
        res.status(r && r.ok ? 200 : 502).json(j);
      } catch (erro) {
        log("insta capi:", erro.message);
        res.status(502).json({ success: false });
      }
    });
  },
};
