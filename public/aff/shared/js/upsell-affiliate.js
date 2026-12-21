/**
 * Upsell Affiliate Passthrough
 *
 * Garante que o parâmetro de afiliado (PerfectPay/Centerpag = ?ref=AFID,
 * Paggins = ?aff=AFID) seja propagado para os links de checkout dos
 * upsells, SEM contaminar vendas do produtor que vêm sem ref.
 *
 * Fontes consideradas (somente "mesma jornada de compra"):
 *   1. Query string da URL atual (?ref=, ?src=, ?aff=, ?afiliado=, ?afil=)
 *   2. sessionStorage (gravado pelo tracking-utils na landing — vivo
 *      apenas enquanto a aba estiver aberta).
 *
 * NÃO usamos localStorage nem cookies persistentes propositalmente:
 *   - Vendas do produtor (sem ref na URL) NUNCA recebem ref antigo de
 *     uma jornada anterior do mesmo browser.
 *   - sessionStorage zera ao fechar a aba → impossível contaminar
 *     futuras compras.
 *
 * Comportamento:
 *   - Se houver ref na sessão atual → reescreve todos os <a href> que
 *     apontam para centerpag.com / perfectpay.com.br adicionando &ref=.
 *   - Se NÃO houver ref → não faz absolutamente nada. Os links seguem
 *     intactos e a venda é atribuída ao produtor pelos pixels e UTMs
 *     normais da PerfectPay.
 *
 * Idempotente: se o link já tem qualquer dos parâmetros aceitos, não
 * sobrescreve.
 */
(function () {
    'use strict';

    var SESSION_KEY = 'aff_ref_session';
    var ACCEPTED_PARAMS = ['ref', 'src', 'aff', 'afiliado', 'afil'];
    var TARGET_HOSTS = [
        'go.centerpag.com',
        'centerpag.com',
        'pay.perfectpay.com.br',
        'go.perfectpay.com.br',
        'www.paggins.com',
        'checkout.paggins.com',
        'paggins.com',
        // api.paggins.com serve os links de upsell (offers/.../accept). Ficava
        // fora e todo 1-click saía sem código, perdendo a comissão dos upsells.
        'api.paggins.com'
    ];

    // Hosts da Paggins usam o parâmetro 'aff' em vez de 'ref'/'src'.
    var PAGGINS_HOSTS = ['paggins.com'];
    function isPagginsUrl(url) {
        var lower = (url || '').toLowerCase();
        for (var i = 0; i < PAGGINS_HOSTS.length; i++) {
            if (lower.indexOf(PAGGINS_HOSTS[i]) !== -1) return true;
        }
        return false;
    }

    function getFromUrl() {
        try {
            var params = new URLSearchParams(window.location.search);
            for (var i = 0; i < ACCEPTED_PARAMS.length; i++) {
                var key = ACCEPTED_PARAMS[i];
                var value = params.get(key);
                if (value) return { value: value, paramName: key };
            }
        } catch (_e) { /* noop */ }
        return null;
    }

    function getFromSession() {
        try {
            var raw = sessionStorage.getItem(SESSION_KEY);
            if (!raw) return null;
            var parsed = JSON.parse(raw);
            if (!parsed || !parsed.value) return null;
            return { value: parsed.value, paramName: parsed.paramName || 'ref' };
        } catch (_e) { return null; }
    }

    function persist(ref) {
        if (!ref || !ref.value) return;
        try {
            sessionStorage.setItem(SESSION_KEY, JSON.stringify({
                value: ref.value,
                paramName: ref.paramName || 'ref'
            }));
        } catch (_e) { /* noop */ }
    }

    function resolveRef() {
        return getFromUrl() || getFromSession();
    }

    /**
     * Slot da página a partir do caminho (`/upsell/up3/` → `up3`).
     *
     * O upsell precisa do código DELE. O código do front não credita um produto
     * diferente na PerfectPay: a venda do upsell entrava como tráfego do
     * produtor. Com o slot, a Cupula entrega o código do produto certo.
     * '' quando a página não é de upsell (aí vale o propagador genérico).
     */
    function slotDaPagina() {
        try {
            var m = (window.location.pathname || '').match(/\/up(?:sell)?\/?(up[1-9])\b/i)
                || (window.location.pathname || '').match(/\/(up[1-9])\//i);
            if (m) return m[1].toLowerCase();
            var g = window.STEP || window.step || '';
            return /^up[1-9]$/i.test(g) ? String(g).toLowerCase() : '';
        } catch (_e) { return ''; }
    }

    function idiomaDaPagina() {
        try {
            var m = (window.location.pathname || '').match(/\/([a-z]{2}(?:-iso)?)(?:\/|$)/);
            return m ? m[1].toLowerCase() : 'en';
        } catch (_e) { return 'en'; }
    }

    /**
     * Pede à Cupula a URL do checkout deste slot, já com o código dele.
     *
     * Só reescreve o que aponta para processador de pagamento; o resto da página
     * (próximo passo, decline do Paggins) fica intacto. Falha em silêncio: o
     * propagador genérico abaixo continua valendo como rede.
     */
    /**
     * Código já resolvido para esta visita.
     *
     * Índice e observador rodam com o código da SESSÃO (o PPA do anúncio), que
     * num checkout de outra plataforma não credita. Depois que a Cupula
     * responde com o código do slot, ele passa a valer para o resto da página —
     * inclusive para o `MutationObserver`, que reescreve as âncoras a cada
     * mudança do DOM.
     */
    var codigoResolvido = '';

    /**
     * Código próprio do slot ('' quando o afiliado não tem, ou o funil fechou).
     *
     * Serve de trava para o propagador genérico: com ele vazio, `rewriteAllLinks`
     * NÃO pode repor o código da sessão no CTA — no upsell, o PPA do front não
     * credita e a venda viraria tráfego do produtor, calada.
     */
    var codigoDoSlot = null;
    var motivoDoSlot = '';

    /** Aviso discreto de que o slot está sem código (não quebra a página). */
    function avisarSlot(slot, motivo) {
        try {
            if (document.querySelector('[data-aff-slot-aviso]')) return;
            var textos = {
                codigo_do_slot: 'Este afiliado não tem código de afiliado neste produto.',
                funil_nao_liberado: 'Este produto não está liberado para o afiliado.',
                funil_indisponivel: 'Funil desligado no painel.',
                idioma_indisponivel: 'Este idioma não está publicado no painel.'
            };
            var box = document.createElement('div');
            box.setAttribute('data-aff-slot-aviso', slot);
            box.style.cssText = 'margin:10px auto;max-width:760px;padding:8px 12px;border-radius:8px;background:#fff4e5;color:#8a4b00;font:13px/1.4 system-ui,sans-serif;text-align:center';
            box.textContent = textos[motivo] || 'Checkout do passo indisponível no painel.';
            var alvo = document.querySelector('[data-checkout-accept], #mainCta, a.btn-continue');
            (alvo && alvo.parentNode ? alvo.parentNode : document.body).insertBefore(box, alvo || null);
        } catch (_e) {}
    }

    /**
     * Pede à Cupula a URL do checkout deste slot, já com o código dele.
     *
     * Quando o Paggins injetou `acceptUrl` na URL, ESSA é a URL do pedido real
     * (tem sessão/step e cobra o produto certo): o código entra nela, em vez de
     * trocá-la pela URL base do gateway. Trocar perderia a sessão e o step.
     *
     * Só mexe no CTA de aceite; o resto da página fica intacto. Falha em
     * silêncio: o propagador genérico abaixo ainda vale como rede.
     */
    function paginaDaPagina() {
        var marcada = document.body && document.body.getAttribute('data-pagina');
        if (marcada) return marcada;
        var slot = slotDaPagina();
        return slot ? ('upsell/' + slot) : '';
    }

    function pedirCheckoutDoSlot(ref) {
        var slot = slotDaPagina();
        var pagina = paginaDaPagina();
        if (!slot || !pagina) return;
        var url = '/api/checkout/pagina?pagina=' + encodeURIComponent(pagina)
            + '&idioma=' + encodeURIComponent(idiomaDaPagina())
            + '&funil=' + encodeURIComponent(window.__FUNNEL_ID || 'insta');
        if (ref && ref.value) url += '&aff=' + encodeURIComponent(ref.value);
        fetch(url, { credentials: 'same-origin' })
            .then(function (r) {
                // 409/404 ainda trazem o motivo e a URL pura: o slot existe, mas
                // este afiliado não tem código próprio nele (PerfectPay) ou o
                // funil/idioma está fechado.
                return r.json().catch(function () { return null; });
            })
            .then(function (j) {
                if (!j) return;
                var lista = Array.isArray(j.checkouts) ? j.checkouts : [];
                var item = null;
                for (var i = 0; i < lista.length; i++) {
                    if (lista[i] && (lista[i].slot === slot || (lista[i].checkout && lista[i].checkout.produto === slot))) {
                        item = lista[i];
                        break;
                    }
                }
                if (!item && lista.length === 1) item = lista[0];
                if (!item) {
                    if (!j.ok) avisarSlot(slot, j.motivo || 'checkout_nao_encontrado');
                    return;
                }
                var injetado = false;
                try { injetado = !!new URLSearchParams(location.search).get('acceptUrl'); } catch (_e) {}
                if (!item.ok) {
                    codigoResolvido = '';
                    codigoDoSlot = '';
                    motivoDoSlot = item.motivo || 'indisponivel';
                    avisarSlot(slot, motivoDoSlot);
                    return;
                }
                if (!item.url) return;
                var aceite = document.querySelector('[data-checkout-accept], #mainCta, a.btn-continue');
                if (!injetado && aceite) {
                    aceite.setAttribute('href', item.url);
                    aceite.setAttribute('data-aff-slot', slot);
                }
                var certo = codigoDe(item.url);
                if (!certo) return;
                codigoResolvido = certo;
                codigoDoSlot = certo;
                motivoDoSlot = '';
                var base = aceite && aceite.getAttribute('href');
                var alvo = base && isCheckoutLink(base) ? base : item.url;
                var comCodigo = appendAffiliateToUrl(alvo, { value: certo });
                if (aceite && comCodigo) {
                    aceite.setAttribute('href', comCodigo);
                    aceite.setAttribute('data-aff-slot', slot);
                }
                rewriteAllLinks({ value: certo });
            })
            .catch(function () { /* segue o genérico */ });
    }

    /** Código já embutido numa URL de checkout, ou '' se não houver. */
    function codigoDe(url) {
        try {
            var u = new URL(url, location.href);
            var c = u.searchParams.get('aff') || u.searchParams.get('ref') || '';
            return c ? decodeURIComponent(c) : '';
        } catch (_e) { return ''; }
    }

    function isCheckoutLink(href) {        if (!href || typeof href !== 'string') return false;
        var lower = href.toLowerCase();
        for (var i = 0; i < TARGET_HOSTS.length; i++) {
            if (lower.indexOf(TARGET_HOSTS[i]) !== -1) return true;
        }
        return false;
    }

    function appendAffiliateToUrl(url, ref) {
        if (!ref || !ref.value) return url;
        try {
            // Paggins usa exclusivamente o parâmetro 'aff'; PerfectPay usa ref/src.
            // O paramName de origem é ignorado: vale o host de DESTINO. Sem isso
            // um afiliado chegado por ?aff= ia pro PerfectPay com 'aff', que a
            // PerfectPay não lê.
            var usePaggins = isPagginsUrl(url);
            var paramName = usePaggins ? 'aff' : 'ref';
            var parametro = usePaggins ? 'aff' : 'ref';
            // `aff` e `ref` podem conviver com valor ERRADO na URL: o `wireCtas`
            // da página repassa os params crus, então o PPA do input iria parar
            // num checkout Paggins, onde não credita. Aqui vale o código que
            // chegou por parâmetro — os dois nomes são reescritos.
            var u;
            try { u = new URL(url, location.href); } catch (_e) { u = null; }
            if (u && (u.searchParams.has('aff') || u.searchParams.has('ref'))) {
                u.searchParams.delete('aff');
                u.searchParams.delete('ref');
                u.searchParams.set(paramName, ref.value);
                if (!usePaggins) u.searchParams.set('src', ref.value);
                return u.toString().replace(/%7C/gi, '|');
            }
            for (var i = 0; i < ACCEPTED_PARAMS.length; i++) {
                var rx = new RegExp('[?&]' + ACCEPTED_PARAMS[i] + '=', 'i');
                if (rx.test(url)) return url;
            }
            var sep = url.indexOf('?') === -1 ? '?' : '&';
            var out = url + sep + parametro + '=' + encodeURIComponent(ref.value);
            if (!usePaggins) out += '&src=' + encodeURIComponent(ref.value);
            return out;
        } catch (_e) { return url; }
    }

    function rewriteAllLinks(ref) {
        if (!ref || !ref.value) return;
        var signature = (ref.paramName || 'ref') + '=' + ref.value;
        var anchors = document.querySelectorAll('a[href]');
        for (var i = 0; i < anchors.length; i++) {
            var a = anchors[i];
            var href = a.getAttribute('href');
            if (!isCheckoutLink(href)) continue;
            // Em passo de upsell sem código próprio, o código da sessão não
            // credita. Só limpa se ainda não foi decidido (null = pedido em voo).
            if (codigoDoSlot === '' && a.getAttribute('data-aff-slot')) continue;
            if (a.getAttribute('data-aff-applied') === signature) continue;
            var newHref = appendAffiliateToUrl(href, ref);
            if (newHref !== href) a.setAttribute('href', newHref);
            a.setAttribute('data-aff-applied', signature);
        }
    }

    function handleClickFallback(event) {
        var target = event.target;
        while (target && target !== document.body) {
            if (target.tagName === 'A') break;
            target = target.parentNode;
        }
        if (!target || target.tagName !== 'A') return;
        var href = target.getAttribute('href');
        if (!isCheckoutLink(href)) return;
        if (codigoDoSlot === '') return;
        var ref = codigoResolvido ? { value: codigoResolvido } : resolveRef();
        if (!ref) return;
        var newHref = appendAffiliateToUrl(href, ref);
        if (newHref !== href) target.setAttribute('href', newHref);
    }

    function setupObserver(ref) {
        if (!('MutationObserver' in window)) return;
        var observer = new MutationObserver(function () {
            // Sempre reescreve com o código resolvido: o `wireCtas` da página
            // recoloca o código da sessão (o do anúncio) e, sem isto, o
            // observador o propagaria de volta, desfazendo a correção.
            // Slot bloqueado ('' ) não recebe código nenhum.
            if (codigoDoSlot === '') return;
            rewriteAllLinks(codigoResolvido ? { value: codigoResolvido } : ref);
        });
        observer.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href']
        });
    }

    function init() {
        var ref = resolveRef();
        if (ref) {
            persist(ref);
            // O genérico aplica primeiro (todas as âncoras de checkout). O slot
            // vem depois e por cima, porque `wireCtas` da página reescreve o
            // CTA no DOMContentLoaded e no 1,8s: pedir o slot tarde evita que a
            // página desfaça o código do produto.
            rewriteAllLinks(ref);
            setupObserver(ref);
            try {
                console.log(
                    '[UpsellAffiliate] propagating',
                    ref.paramName + '=' + ref.value,
                    '→ centerpag.com / perfectpay / paggins links'
                );
            } catch (_e) { /* noop */ }
        } else {
            try {
                console.log('[UpsellAffiliate] no affiliate ref in this session — links untouched (producer attribution)');
            } catch (_e) { /* noop */ }
        }
        // Mesmo sem afiliado a página busca o checkout cadastrado para ela.
        pedirCheckoutDoSlot(ref);
        setTimeout(function () { pedirCheckoutDoSlot(ref); }, 2000);
        document.addEventListener('click', handleClickFallback, true);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
