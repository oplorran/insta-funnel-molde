# Funil Insta Stalker

Modelo padrão de funil. **Cada funil é um SITE SEPARADO da Cúpula**: repo
próprio, pasta própria (`C:\Cupula_Server\sites\<slug>`) e slug próprio no
painel. O `cupula-manager` é só painel + protocolo de integração — nunca hospeda
o funil.

## Separação (CS-016)

- **Protocolo de integração** (`server.js` + `robo.js`): idêntico em todos os funis.
  Injeta o pixel do domínio, o modo do funil, o robô de teste e faz proxy de
  `/api/*` para a Cúpula Manager.
- **Funil em si** (`public/`, `funnel.config.json`): páginas, textos e visual
  específicos de cada funil.

## Variáveis de ambiente (do site do funil)

| Variável | Descrição |
|---|---|
| `PORT` | Porta (a Cúpula define) |
| `FUNNEL_API_BASE` | URL da Cúpula Manager: `https://cupula-manager.cupulaserver.online` |
| `FUNNEL_FUNIL_ID` | Id do funil cadastrado no painel (ex.: `csc`) |
| `FUNNEL_MODO` | `afiliado` (padrão) ou `produtor` |
| `PIXELS` | Fallback local `{"host":"pixelId"}` (JSON) |
| `FB_PIXEL_ID` | Fallback local quando não há `PIXELS` |
| `CLOAKING_*` | Configuração opcional do cloaking (desligado por padrão) |

## Endpoints consumidos na Cúpula

- `GET /api/checkout/gateway?funil=&idioma=&slot=&aff=` — checkout da página, já com o código do afiliado no parâmetro certo da plataforma (`aff` na Paggins, `ref`+`src` na Perfect Pay).
- `GET /api/pixel?host=` — pixel do domínio (o token nunca sai da Cúpula).
- `POST /api/capi/event` — eventos para a Meta via CAPI.
- `POST /api/leads` e `POST /api/track` — lead e jornada do visitante.

## Como criar um funil novo (site separado)

**Este molde nunca é editado.** Todo funil nasce de uma cópia limpa dele, em
`nova_cupula/funis/<slug>/`, com repo Git próprio.

1. `node _ferramentas/novo-funil.mjs <slug> "Nome do funil"` — copia o molde sem
   `node_modules`, `.git`, `.env*` e `package-lock.json`, e já acerta o
   `funnel.config.json`.
2. Substitua o conteúdo de `public/` pelas páginas reais do funil, preservando
   o visual. Nos botões de compra, peça o checkout ao gateway pelo
   `/api/checkout/gateway` (exemplo em `public/index.html`).
3. Na pasta do funil: `npm install`, `git init` e `git remote add origin <repo do funil>`.
   O `.env` é local e nunca é commitado; ele também é criado pela Cúpula no servidor.
4. Crie o site na Cúpula (`criar_site` do tipo `node`, slug do funil), publique
   via GitHub e configure `FUNNEL_API_BASE` + `FUNNEL_FUNIL_ID` nas variáveis do site.
5. Cadastre o funil e os checkouts no painel admin da Cúpula Manager
   (`/admin/funis` e `/admin/checkouts`).

Para melhorar a integração de todos os funis (proxy, pixel, cloaking, robô), a
mudança é feita **aqui no molde** e replicada nos funis já existentes — nunca o
contrário.
