# WebHunter — versão para site de verdade

Esta pasta é o WebHunter completo, pronto para morar num endereço
público próprio — na **Vercel** (com o banco Postgres grátis do Neon)
ou numa hospedagem com servidor comum (Render, Railway, VPS com Docker):

- Cadastro e login com e-mail e senha (hash reforçado scrypt, bloqueio
  de 15 minutos depois de 5 erros, sessões de 30 dias).
- **Login com Google de verdade** (OAuth): basta configurar as chaves no
  Google Cloud e as variáveis de ambiente — o passo a passo está no
  **GUIA-PUBLICACAO.md**. O retorno do Google é sempre
  `<PUBLIC_URL>/auth/google/callback`.
- Banco de dados em dois modos, escolhidos sozinhos:
  - com a variável `DATABASE_URL` preenchida, usa um **Postgres externo**
    (ex.: Neon, plano grátis) — é o modo da Vercel, onde não há disco
    persistente;
  - sem ela, usa o **SQLite local** que já vem dentro do Node, na pasta
    `DATA_DIR` — para testar no computador e para hospedagens com disco
    (Render, Railway, Docker).
- As **716 empresas reais** em 122 cidades (`data/companies.json`) são
  importadas sozinhas para o banco na primeira abertura.
- Busca de leads, Meus leads, Conversas, Histórico, Mensagens com os
  modelos prontos, Prompts de sites, Importar planilha, Time, Suporte e
  Feedback.
- Área do Pix com os planos Pro (R$ 19,90) e Ultra (R$ 34,90) por 30
  dias, material opcional de + R$ 10,00, chave Pix configurável e pedido
  de liberação sem comprovante. Dentro da validade, os limites são 350
  buscas/dia (Pro) ou 700 buscas/dia (Ultra) e 200 envios/dia nos dois;
  vencido o prazo, a conta volta ao teste grátis.
- Área do administrador: estatísticas de vendas, lista de usuários,
  liberação manual e a aba **Confirmar pagamentos** (confere no extrato,
  confirma ou recusa).
- WhatsApp só em celular; telefone fixo mostra "Telefone fixo — sem
  WhatsApp", com a regra valendo também no servidor.

## Para rodar aqui mesmo (teste rápido)

```bash
node server/index.mjs
# abre http://localhost:3000
```

A primeira conta criada vira a administradora (a do dono).

## Para publicar

Siga o **GUIA-PUBLICACAO.md**: ele explica como criar a conta grátis na
Vercel, subir o pacote, criar o banco Postgres grátis no Neon e
configurar as variáveis `PUBLIC_URL`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET` e `DATABASE_URL` — e também como publicar nas
hospedagens alternativas (Render, Railway, Docker).
