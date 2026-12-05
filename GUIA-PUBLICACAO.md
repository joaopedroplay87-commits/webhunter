# WebHunter — passo a passo para publicar num site de verdade

Este guia coloca o WebHunter no ar na **Vercel** (a mesma hospedagem do
site do seu amigo), com endereço público próprio, cadastro e login, as
716 empresas reais, a área do Pix, a área do administrador e o login com
Google funcionando.

Tempo estimado: 30 a 45 minutos, sem programar nada.

> **A diferença da Vercel**: lá não existe um servidor ligado o tempo
> todo nem disco para guardar arquivos — cada acesso roda numa função
> temporária. Por isso, nesta versão o banco de dados mora **fora** da
> Vercel, num Postgres grátis (Neon): é lá que ficam as contas, os leads
> e os pagamentos, sem apagar nunca. O WebHunter já vem pronto para
> isso: basta preencher a variável `DATABASE_URL` (Parte 4).
>
> **Um aviso honesto**: o plano grátis (Hobby) da Vercel é feito para
> projetos pessoais e de estudo; os termos dela não permitem uso
> comercial. Para vender o WebHunter sem preocupação, o plano Pro da
> Vercel é o indicado. O banco no Neon pode continuar no plano grátis.

---

## Parte 1 — O que tem nesta pasta

- `api/` — a porta de entrada na Vercel (função serverless).
- `server/` — o aplicativo do WebHunter (cadastro, login, banco, Pix,
  administrador, login com Google). O mesmo código roda na Vercel e num
  servidor comum.
- `public/` — as telas do aplicativo (a Vercel serve direto).
- `data/companies.json` — as 716 empresas reais (122 cidades). Na
  primeira vez que o site abre, elas são importadas sozinhas para o
  banco de dados.
- `vercel.json` — a configuração pronta da Vercel (não precisa mexer).
- `render.yaml`, `railway.json`, `Dockerfile` — configurações prontas
  para as hospedagens alternativas (Parte 8).
- `.env.example` — a lista de configurações (variáveis de ambiente).

## Parte 2 — Criar as contas grátis

1. **Vercel**: entre em https://vercel.com e clique em **Sign Up**.
   Dá para entrar com a sua conta do GitHub, do Google ou por e-mail.
2. **GitHub** (se ainda não tiver): crie a conta em https://github.com —
   é por ele que você vai enviar o pacote para a Vercel.
3. **Neon** (o banco de dados): entre em https://neon.tech e clique em
   **Sign Up** (também dá para entrar com o Google ou o GitHub). O plano
   grátis não pede cartão.

## Parte 3 — Criar o banco de dados no Neon

1. No painel do Neon, clique em **New Project** (ou **Create project**).
2. Nome do projeto: `webhunter`. Região: escolha a mais perto dos seus
   clientes (ex.: **AWS São Paulo / sa-east-1**, se aparecer; senão
   **US East**). Clique em **Create Project**.
3. O Neon mostra a **Connection string** (endereço de conexão) do banco,
   algo parecido com
   `postgres://usuario:senha@ep-xxxxx.us-east-1.aws.neon.tech/neondb?sslmode=require`.
   **Copie esse endereço inteiro e guarde**: ele é a variável
   `DATABASE_URL` da Parte 4. Se a tela fechar, o endereço fica em
   **Dashboard → Connection Details**.
4. Não precisa criar tabela nenhuma: o WebHunter cria todas sozinho na
   primeira vez que o site abre, e já importa as 716 empresas.

## Parte 4 — Subir o pacote e publicar na Vercel

1. **Coloque o pacote no GitHub**: em https://github.com/new crie um
   repositório chamado `webhunter` (pode ser privado). Na página do
   repositório vazio, clique em **uploading an existing file** e envie
   **todos os arquivos e pastas deste pacote** (descompacte o ZIP antes):
   `api`, `server`, `public`, `data`, `package.json`, `vercel.json` e o
   restante. Confirme em **Commit changes**.
2. **Importe na Vercel**: no painel da Vercel, clique em
   **Add New → Project** e escolha o repositório `webhunter`. Clique em
   **Import**.
3. Na tela de configuração do projeto, **não mude nada** nos comandos
   (o `vercel.json` já cuida de tudo). Abra a parte
   **Environment Variables** e crie as quatro variáveis abaixo
   (a `PUBLIC_URL` você completa no passo 5, depois de saber o endereço):

   | Variável | O que colocar |
   |---|---|
   | `DATABASE_URL` | O endereço do Neon que você copiou na Parte 3 |
   | `GOOGLE_CLIENT_ID` | O ID do cliente OAuth do Google (Parte 5) |
   | `GOOGLE_CLIENT_SECRET` | A chave secreta do cliente OAuth do Google (Parte 5) |
   | `PUBLIC_URL` | O endereço público do site, sem barra no final (passo 5) |

4. Clique em **Deploy** e espere a publicação terminar (1 a 3 minutos).
   A Vercel instala o pacote sozinha e coloca o site no ar.
5. **Anote o endereço do site**: algo como
   `https://webhunter-xxxx.vercel.app`. Agora volte em
   **Settings → Environment Variables**, crie (ou ajuste) a variável
   `PUBLIC_URL` com esse endereço exato, sem barra no final, e faça um
   novo deploy em **Deployments → ⋯ → Redeploy** para ela valer.
6. Abra o endereço e confira: a tela de criar conta tem que aparecer,
   já com as empresas no catálogo (a importação acontece na primeira
   abertura e pode levar alguns segundos).

Se você tiver um **domínio próprio**, ligue em **Settings → Domains**
seguindo as instruções da Vercel. Se trocar o endereço depois, atualize
a `PUBLIC_URL` e o cadastro no Google (Parte 5).

## Parte 5 — Ligar o botão "Criar conta com Google" (Google Cloud)

O Google só devolve o login para um endereço cadastrado por você. É um
cadastro único, gratuito, no Google Cloud Console. O endereço de retorno
do WebHunter é sempre o endereço do site + `/auth/google/callback`
(ex.: `https://webhunter-xxxx.vercel.app/auth/google/callback`).

1. Entre em https://console.cloud.google.com com a sua conta Google.
2. No topo, clique no seletor de projetos → **Novo projeto**. Nomeie
   como `WebHunter` e clique em **Criar**. Deixe esse projeto selecionado.
3. No menu lateral, vá em **APIs e serviços → Tela de consentimento OAuth**
   (em versões novas do console: **Google Auth Platform → Branding**).
   - Tipo de usuário: **Externo**.
   - Nome do app: `WebHunter`.
   - E-mail de suporte: o seu e-mail.
   - Salve. Se o console pedir para **Publicar o app** (botão
     "Publicar aplicativo"), publique: sem isso, só contas de teste
     conseguem entrar.
4. Vá em **APIs e serviços → Credenciais** (ou **Google Auth Platform →
   Clientes**) e clique em **Criar credenciais → ID do cliente OAuth**.
   - Tipo de aplicativo: **Aplicativo da Web**.
   - Nome: `WebHunter site`.
   - Em **Origens JavaScript autorizadas**, adicione o endereço do site,
     sem nada depois: `https://webhunter-xxxx.vercel.app`
     (troque pelo seu endereço real, o mesmo da `PUBLIC_URL`).
   - Em **URIs de redirecionamento autorizados**, adicione o endereço de
     retorno do login, exatamente assim:
     `https://webhunter-xxxx.vercel.app/auth/google/callback`
     (é o seu endereço + `/auth/google/callback`).
   - Clique em **Criar**.
5. O Google mostra o **ID do cliente** e a **Chave secreta do cliente**.
   Copie os dois para as variáveis `GOOGLE_CLIENT_ID` e
   `GOOGLE_CLIENT_SECRET` na Vercel (Parte 4, passo 3) e faça um novo
   deploy (**Deployments → ⋯ → Redeploy**) para elas valerem.
6. Teste: abra o site, clique em **Criar conta com Google**, escolha sua
   conta Google. Você deve voltar para o WebHunter já logado.

Se um dia você mudar o endereço do site, repita os passos 4 a 6 com o
endereço novo: o Google compara o endereço de retorno caractere por
caractere.

## Parte 6 — Primeira conta e administrador

- A **primeira conta criada** no site novo nasce como **administradora**
  (é a conta do dono). Crie a sua conta primeiro, com o seu e-mail, antes
  de divulgar o endereço.
- Quem cria conta depois entra no teste grátis (10 leads e 10 mensagens).
- Planos pagos valem **30 dias** a partir da liberação: Pro com 350
  buscas e 200 envios por dia, Ultra com 700 buscas e 200 envios por
  dia. Vencido o prazo, a conta volta ao teste grátis até renovar.
- A área **Administrador** (estatísticas, usuários) e a aba **Confirmar
  pagamentos** só aparecem para a conta administradora.
- Em **Sua conta → Configurações**, preencha a **Sua chave Pix**: é ela
  que aparece na tela de pagamento dos seus clientes. Enquanto estiver
  vazia, nenhuma chave é mostrada.

## Parte 7 — Como as atualizações funcionam

Publicou uma versão nova do pacote? Suba os arquivos novos para o mesmo
repositório do GitHub: a Vercel publica sozinha a cada envio. **Os dados
não se perdem**, porque ficam no Neon, fora da Vercel.

## Parte 8 — Alternativas de hospedagem (servidor comum)

O mesmo pacote continua rodando num servidor comum, sem mudar nada:
sem `DATABASE_URL`, ele usa um banco SQLite local na pasta definida em
`DATA_DIR`.

- **Render** (https://render.com): crie um **Web Service** a partir do
  repositório; o `render.yaml` já preenche o comando de início e cria o
  disco de 1 GB em `/var/data`. Escolha o plano **Starter** (o gratuito
  não tem disco persistente e apaga o banco quando o serviço dorme).
  Preencha `PUBLIC_URL`, `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET`.
- **Railway** (https://railway.com): projeto a partir do repositório; o
  `railway.json` já traz o comando de início. Crie um **Volume** montado
  em `/data`, defina `DATA_DIR=/data` e as demais variáveis. Em
  **Settings → Networking**, gere o domínio público e use esse endereço
  na `PUBLIC_URL` e no Google.
- **VPS ou Docker**: com Docker instalado, `docker build -t webhunter .`
  e rode com um volume para a pasta de dados e as variáveis de ambiente:
  `docker run -p 3000:3000 -v webhunter-data:/var/data -e DATA_DIR=/var/data -e PUBLIC_URL=https://seu-endereco -e GOOGLE_CLIENT_ID=... -e GOOGLE_CLIENT_SECRET=... webhunter`.
  Coloque um proxy com HTTPS na frente (Caddy ou Nginx) apontando para a
  porta 3000: o login com Google exige HTTPS.
- **No seu computador** (só para testar): `node server/index.mjs` e abra
  http://localhost:3000. Sem `DATABASE_URL`, usa o SQLite na pasta
  `data` do projeto.

## Parte 9 — Segurança que já vai ligada

- Senha com hash reforçado (scrypt, custo dobrado), nunca guardada pura.
- Senha precisa ter letras e números; senhas comuns, iguais ao e-mail ou
  ao nome são recusadas.
- Depois de 5 senhas erradas seguidas, a conta bloqueia por 15 minutos, e
  o login não revela se o e-mail existe.
- Sessões de 30 dias; no banco fica só o código embaralhado (SHA-256) do
  token, então nem vazando o banco dá para usar as sessões.
- Trocar a senha desconecta todos os outros aparelhos; a tela da conta
  tem o botão "Sair de todos os aparelhos".
- WhatsApp só em número de celular; telefone fixo mostra "Telefone fixo
  — sem WhatsApp" e o servidor também recusa envio para fixo.

## Problemas comuns

- **"O login com Google ainda não está ligado neste site"** — falta
  alguma das variáveis `PUBLIC_URL`, `GOOGLE_CLIENT_ID` ou
  `GOOGLE_CLIENT_SECRET`, ou o site não foi publicado de novo (Redeploy)
  depois de salvá-las.
- **Erro `redirect_uri_mismatch` do Google** — o endereço cadastrado no
  Google Cloud (Parte 5, passo 4) está diferente do endereço real do
  site. Confira: tem que ser o endereço + `/auth/google/callback`, com
  `https` e sem barra no final.
- **Contas e leads somem ou o site dá erro ao abrir** — na Vercel, isso
  quase sempre é a `DATABASE_URL` faltando ou errada: sem ela o site usa
  um banco temporário que apaga a cada reinício. Confira a variável em
  **Settings → Environment Variables** e faça um Redeploy.
- **Erro ao conectar no banco** — confira se a `DATABASE_URL` é a
  Connection string inteira do Neon, sem espaços nem aspas, e se o
  projeto do Neon está ativo (o plano grátis pausa o banco depois de um
  tempo sem uso; ele acorda sozinho no primeiro acesso, que pode demorar
  alguns segundos).
- **Site não abre depois do deploy** — veja o erro em **Deployments →
  (a publicação) → Building/Function Logs** na Vercel. A versão do Node
  usada é a 22, que o pacote pede no `package.json`.
