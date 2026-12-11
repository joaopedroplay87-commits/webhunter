# Migração do WebHunter para o Turso — passo a passo

> Data: 2026-12-11. Motivo: o Neon Free estourou a cota de transferência
> (5 GB/mês) e está suspenso; o banco novo é o Turso (SQLite/libSQL, grátis,
> região `gru`/São Paulo) + paginação do catálogo. O código já está pronto
> em `standalone/` (nada aqui foi publicado ainda). **Não pule a ordem:**
> criar o banco → semear → trocar a variável → João entra primeiro.

## 0. O que se perde (decidido pelo João)

Só as contas e os dados ligados a elas (leads, mensagens, vendas, suporte,
indicações, evolução). O site, o catálogo (8.469 empresas), os prompts e os
preços estão no GitHub e não se perdem. Todo mundo vai ter que criar a conta
de novo — senhas antigas não funcionam.

## 1. Criar a conta e o banco no Turso (precisa do João)

Nada disso foi feito pelo agente (criar conta em serviço precisa dele).
Conta gratuita, sem cartão.

```bash
# 1. Instalar a CLI do Turso (Linux/macOS; no Windows, usar o WSL)
curl -sSfL https://get.tur.so/install.sh | bash

# 2. Criar a conta com o Google do João (JOÃOZIN) ou entrar nela
turso auth signup        # conta nova — escolher "Continue with Google"
# ou: turso auth login   # se a conta já existir

# 3. Criar o banco na região de São Paulo (gru)
turso db create webhunter --location gru

# 4. Pegar a URL (começa com libsql://)
turso db show webhunter --url

# 5. Criar o token (acesso total, por padrão NÃO expira — é o que o site
#    precisa; o token é segredo, nunca vai para o código nem para o chat)
turso db tokens create webhunter
```

Dá para fazer os passos 3–5 também pelo painel web (turso.tech → Databases
→ Create Database → location São Paulo → depois Database → Settings →
Create Token). O nome do banco é `webhunter`; a URL fica parecida com
`libsql://webhunter-joaopedroplay87-xxxx.turso.io`.

## 2. Semear o banco novo (no computador, antes de trocar a variável)

```bash
cd ~/workspace/ts-spaces/webhunter/standalone
npm install   # garante o @libsql/client (já está no package.json)
TURSO_DATABASE_URL=libsql://webhunter-....turso.io \
TURSO_AUTH_TOKEN=eyJhbGciOi... \
node scripts/seed-turso.mjs
```

Saída esperada: `Catálogo: 8469 empresas (8469 novas...)`, `Empresas no
banco: 8469`, `Usuários no banco: 0`, `OK — banco Turso pronto.` O script é
idempotente (rodar de novo não duplica nada). Se der erro de autenticação
(401), o token está errado — crie outro no passo 1.5.

## 3. Publicar o código no GitHub (como sempre)

Os arquivos mudados estão em `standalone/` (ver `git status`): `server/db.mjs`,
`server/handler.mjs`, `public/app.js`, `public/index.html` (`app.js?v=18`),
`package.json` + `package-lock.json` (novo `@libsql/client`), `tests/`,
`scripts/seed-turso.mjs` e este arquivo. Publicar pelo fluxo normal
(upload de arquivos no GitHub → Vercel faz o deploy). **Não trocar a
variável na Vercel antes do passo 2 estar OK.**

## 4. Trocar a variável na Vercel

Vercel → projeto `webhunter` → Settings → Environment Variables:

| Variável | Valor |
|---|---|
| `TURSO_DATABASE_URL` | a URL do passo 1.4 (`libsql://...`) |
| `TURSO_AUTH_TOKEN` | o token do passo 1.5 |
| `DATABASE_URL` | **APAGAR** (era o Neon; com as duas, o Turso ganha, mas apagar evita confusão) |

Depois: Deployments → redeploy (ou esperar o deploy do passo 3, se a
variável já estiver trocada antes dele). O site passa a falar com o Turso.

## 5. João entra primeiro (vira admin) e o plano dele volta

A primeira conta criada no banco novo nasce administradora — tem que ser
a do João:

1. João abre https://webhunter-six.vercel.app/ e entra com o Google
   (JOÃOZIN). Ele vira admin automaticamente.
2. No admin (área do Administrador), liberar o plano **Ultra** para ele
   manualmente (era o plano de teste dele, válido até 05/01/2027 — liberar
   por 30 dias a partir da liberação).
3. No admin, aba de configurações, **recolocar o segredo do webhook da
   Cakto** (o segredo vivia no banco Neon e se perdeu na migração; sem ele,
   o webhook não libera planos sozinho). O segredo está no painel da Cakto
   (Webhooks → WebHunter → segredo). Os links de checkout (Pro/Ultra/kit)
   não mudam — estão no código.
4. Conferir no admin: usuários = 1 (só o João), vendas = 0.

## 6. Verificar ao vivo (antes de avisar que voltou)

- [ ] Landing abre: https://webhunter-six.vercel.app/
- [ ] Criar conta nova (e-mail de teste) funciona e NÃO vira admin
- [ ] Login com Google funciona
- [ ] Buscar (ex.: Barbearia, Belo Horizonte/MG) encontra 10 leads
- [ ] Meus leads mostra os 10, com o número escondido (cadeado)
- [ ] Dashboard mostra 8.469 empresas, 85 segmentos, 277 cidades
- [ ] Mandar mensagem no teste dá o bloqueio (403, "assine um plano")
- [ ] Admin abre (só o João vê) e o plano Ultra dele está ativo
- [ ] Fazer uma compra de teste na Cakto? **Só com o João aprovando o gasto.**
- [ ] Reativar os crons do v24 (estavam pausados) e remarcar o post

## 7. O que mudou no código (resumo)

- `server/db.mjs`: novo backend Turso (`@libsql/client`, `TURSO_DATABASE_URL`
  + `TURSO_AUTH_TOKEN`), com prioridade sobre o Neon. O caminho SQLite
  local de testes continua igual; o Postgres continua como reserva.
- `server/handler.mjs`: `/api/companies` paginado (50/página, `page`/`limit`
  + `total`); dashboard, prévia, busca e missões contam no SQL em vez de
  varrer o catálogo em JS. Filtros de Segmento (85) e Cidade (277) continuam
  com as listas completas (vêm de agregações). Regras de plano, preço,
  bloqueio do teste, número escondido e segurança **não mudaram**.
- `public/app.js`: Meus leads busca por página no servidor ("Carregar
  mais"); Início, CRM, Conversas e modal de venda pedem só os leads do
  usuário (`onlyDiscovered`/`onlyLeads`, teto de 500 no CRM).
- `tests/turso-migration-test.mjs`: 35 checks no backend Turso local
  (file:). Os 4 harnesses antigos continuam passando (24/24, 46/46,
  27/27, 21/21).

## 8. Riscos e o que observar depois

- **O token do Turso é o segredo do banco.** Quem tiver ele lê e escreve
  tudo. Não vai para o GitHub (as variáveis estão no painel da Vercel, não
  no código). Se vazar: `turso db tokens invalidate webhunter` e crie outro.
- **Banco arquivado após 10 dias sem uso** (regra do plano grátis do Turso):
  o site acorda ele sozinho? Não — arquivado precisa desarquivar no painel.
  Com o site no ar e gente entrando, ele não fica 10 dias parado; se ficar,
  desarquive em turso.tech → Databases → webhunter → Restore.
- **Cota do Turso (grátis): 500M linhas lidas/mês, 5 GB de armazenamento.**
  Com a paginação, cada tela lê no máximo 50 linhas + umas contagens — o
  consumo deve ficar na casa dos milhares por dia, longe do teto. Se o
  `GET /api/companies` sem filtro voltar a ser chamado sem `limit`, ele
  devolve 50 (não o catálogo) — o teto está no servidor, não na boa vontade
  da tela.
- **A primeira carga no ar ainda semeia se o passo 2 não for feito** (o
  servidor semeia sozinho na primeira requisição). É o plano B, não o
  plano A: demora alguns segundos e depende da função serverless.
- **O Neon continua suspenso** (cota só reinicia em 01/01/2027). Não há
  nada para resgatar de lá: o catálogo veio do `data/companies.json` e as
  contas foram descartadas por decisão do João.
- **Mega/Master continuam sem produto na Cakto** (botões "Em breve") —
  pendência antiga, não desta migração.
- **CRM com mais de 500 leads**: o kanban carrega no máximo 500 e avisa
  ("mostrando X de Y leads"). Só acontece depois de meses de uso; se
  acontecer, a paginação do CRM é o próximo passo.
