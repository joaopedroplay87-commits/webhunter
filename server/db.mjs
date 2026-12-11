// Banco de dados do WebHunter (versão site de verdade).
//
// Três modos, escolhidos sozinhos na primeira conexão:
//
// 1. Turso (modo da Vercel desde a migração de 2026-12-11): basta definir
//    TURSO_DATABASE_URL (libsql://...) e TURSO_AUTH_TOKEN. É um SQLite
//    remoto por HTTP, com o mesmo dialeto do SQLite local — o DDL e as
//    consultas são os mesmos, só o transporte muda. Os dados (contas,
//    leads, pagamentos) ficam no Turso e sobrevivem a qualquer reinício.
//    A biblioteca "@libsql/client" é carregada só neste modo.
//
// 2. Postgres externo (modo antigo da Vercel): basta definir a variável
//    DATABASE_URL com o endereço do banco (ex.: o Postgres grátis do
//    Neon). Mantido para compatibilidade; o Turso tem prioridade quando
//    as duas variáveis existem. A biblioteca "pg" é carregada só neste
//    modo.
//
// 3. SQLite local (sem TURSO_DATABASE_URL nem DATABASE_URL): usa o
//    SQLite que já vem dentro do Node (node:sqlite), sem instalar nada.
//    O arquivo fica em DATA_DIR (padrão: pasta data do projeto; na
//    Vercel, /tmp). Serve para testar no próprio computador e para
//    hospedagens com disco persistente (Render, Railway, Docker/VPS).
//
// As telas e rotas usam sempre as mesmas funções assíncronas (all, get,
// run), com "?" como marcador de parâmetro nos dois bancos; a tradução
// para o formato do Postgres ($1, $2...) acontece aqui dentro.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
export const TURSO_DATABASE_URL = (process.env.TURSO_DATABASE_URL || "").trim();
export const TURSO_AUTH_TOKEN = (process.env.TURSO_AUTH_TOKEN || "").trim();
// Turso tem prioridade: quando as duas variáveis existem, o Neon não é
// mais usado (a migração troca DATABASE_URL por TURSO_* na Vercel).
export const usingTurso = TURSO_DATABASE_URL.length > 0;
export const usingPostgres = !usingTurso && DATABASE_URL.length > 0;

// ---------------------------------------------------------------------------
// Estrutura das tabelas (uma versão por banco; as colunas são as mesmas)
// ---------------------------------------------------------------------------

const DDL_SQLITE = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  google_id TEXT UNIQUE,
  plan TEXT NOT NULL DEFAULT 'trial',
  plan_tier TEXT,
  plan_material INTEGER NOT NULL DEFAULT 0,
  plan_activated_at INTEGER,
  plan_expires_at INTEGER,
  is_admin INTEGER NOT NULL DEFAULT 0,
  failed_login_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  display_name TEXT,
  phone TEXT,
  role TEXT,
  main_service TEXT,
  main_goal TEXT,
  onboarding_done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER REFERENCES users(id),
  name TEXT NOT NULL,
  segment TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phone TEXT,
  phone_digits TEXT,
  website TEXT,
  site_status TEXT NOT NULL DEFAULT 'sem site',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  place_id TEXT,
  phone_source TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  company_id INTEGER NOT NULL REFERENCES companies(id),
  status TEXT NOT NULL DEFAULT 'nao_contatado',
  notes TEXT NOT NULL DEFAULT '',
  favorite INTEGER NOT NULL DEFAULT 0,
  phone_override TEXT,
  discovered_at INTEGER,
  updated_at INTEGER NOT NULL,
  next_contact INTEGER,
  UNIQUE(user_id, company_id)
);
CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS send_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  company_id INTEGER REFERENCES companies(id),
  company_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS search_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  found_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
-- Última busca que encontrou leads, por usuário: JSON com os lugares
-- ("Cidade|UF") das empresas reveladas na busca mais recente. A tela de
-- leads usa isso para deixar a cidade procurada em primeiro. Uma linha por
-- usuário; busca sem resultado novo não mexe no registro.
CREATE TABLE IF NOT EXISTS last_searches (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  places TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
-- Marcador de versão do catálogo: quando o arquivo data/companies.json
-- não muda, a inicialização não precisa varrer o catálogo de novo.
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS team_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'Vendedor',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS support_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Respostas dentro de uma conversa de suporte: o dono da mensagem e o
-- suporte (administrador) escrevem aqui. author_role: "usuario" ou "suporte".
CREATE TABLE IF NOT EXISTS support_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES support_messages(id),
  author_user_id INTEGER NOT NULL REFERENCES users(id),
  author_role TEXT NOT NULL DEFAULT 'usuario',
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS account_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  business_name TEXT NOT NULL DEFAULT '',
  support_email TEXT NOT NULL DEFAULT '',
  support_whatsapp TEXT NOT NULL DEFAULT '',
  pix_key TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS payment_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  payer_name TEXT NOT NULL DEFAULT '',
  payer_phone TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'pro',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  source TEXT NOT NULL DEFAULT '',
  decided_at INTEGER,
  decided_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mp_settings (
  id INTEGER PRIMARY KEY,
  access_token TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS mp_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  mp_payment_id TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'pro',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  net_amount_cents INTEGER,
  payer_name TEXT NOT NULL DEFAULT '',
  payer_phone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'criando',
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER
);
CREATE TABLE IF NOT EXISTS mp_withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  pix_key TEXT NOT NULL,
  pix_key_type TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'enviando',
  detail TEXT NOT NULL DEFAULT '',
  external_reference TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
-- Kiwify (pagamento atual do WebHunter; o Mercado Pago acima fica guardado
-- como alternativa, desativado na tela de pagamento). Os links de checkout e
-- o segredo do webhook são preenchidos pelo administrador na aba Saldo.
CREATE TABLE IF NOT EXISTS kiwify_settings (
  id INTEGER PRIMARY KEY,
  webhook_token TEXT NOT NULL DEFAULT '',
  checkout_pro TEXT NOT NULL DEFAULT '',
  checkout_pro_kit TEXT NOT NULL DEFAULT '',
  checkout_ultra TEXT NOT NULL DEFAULT '',
  checkout_ultra_kit TEXT NOT NULL DEFAULT '',
  product_pro TEXT NOT NULL DEFAULT '',
  product_pro_kit TEXT NOT NULL DEFAULT '',
  product_ultra TEXT NOT NULL DEFAULT '',
  product_ultra_kit TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS kiwify_orders (
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  payment_request_id INTEGER REFERENCES payment_requests(id),
  tier TEXT NOT NULL DEFAULT '',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'recebido',
  payload TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, event_type)
);
-- Cakto (pagamento atual do WebHunter; a Kiwify acima e o Mercado Pago
-- ficam guardados como alternativas desativadas). Mesmo desenho das tabelas
-- da Kiwify, com duas colunas a mais: ref_id (o refId curto do pedido, que
-- o order bump usa em parent_order para apontar o pedido principal) e
-- parent_order (o refId do pedido principal, só no pedido do kit).
CREATE TABLE IF NOT EXISTS cakto_settings (
  id INTEGER PRIMARY KEY,
  webhook_secret TEXT NOT NULL DEFAULT '',
  checkout_pro TEXT NOT NULL DEFAULT '',
  checkout_pro_kit TEXT NOT NULL DEFAULT '',
  checkout_ultra TEXT NOT NULL DEFAULT '',
  checkout_ultra_kit TEXT NOT NULL DEFAULT '',
  product_pro TEXT NOT NULL DEFAULT '',
  product_pro_kit TEXT NOT NULL DEFAULT '',
  product_ultra TEXT NOT NULL DEFAULT '',
  product_ultra_kit TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS cakto_orders (
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  ref_id TEXT NOT NULL DEFAULT '',
  parent_order TEXT NOT NULL DEFAULT '',
  user_id INTEGER REFERENCES users(id),
  payment_request_id INTEGER REFERENCES payment_requests(id),
  tier TEXT NOT NULL DEFAULT '',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'recebido',
  payload TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, event_type)
);
-- Motor de Evolução: créditos e leads extras por conta; os tetos do dia e
-- do mês são conferidos a partir de mission_grants (a fonte da verdade),
-- e as colunas credits_day/credits_month guardam o período corrente.
CREATE TABLE IF NOT EXISTS evolution (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  credits INTEGER NOT NULL DEFAULT 0,
  extra_leads INTEGER NOT NULL DEFAULT 0,
  credits_day TEXT NOT NULL DEFAULT '',
  credits_earned_today INTEGER NOT NULL DEFAULT 0,
  credits_month TEXT NOT NULL DEFAULT '',
  credits_earned_month INTEGER NOT NULL DEFAULT 0,
  feedback_bonus_granted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mission_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  mission TEXT NOT NULL,
  day TEXT NOT NULL,
  credits INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, mission, day)
);
CREATE TABLE IF NOT EXISTS lead_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  company_id INTEGER NOT NULL REFERENCES companies(id),
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Minhas vendas: só valores digitados pelo usuário, nunca inventados.
CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  company_id INTEGER REFERENCES companies(id),
  description TEXT NOT NULL,
  value_cents INTEGER NOT NULL,
  sold_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
-- Indique e ganhe: código exclusivo por usuário, indicações e cliques no
-- link. A recompensa é 100 leads extras por indicação, e só cai quando o
-- indicado confirma o pagamento de um plano (a concessão acontece no
-- webhook da Cakto, em grantReferralReward); referrals.reward_granted
-- trava a repetição e referrals.status 'cadastrado' -> 'pago'.
CREATE TABLE IF NOT EXISTS referral_codes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  code TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_user_id INTEGER NOT NULL REFERENCES users(id),
  referred_user_id INTEGER NOT NULL REFERENCES users(id) UNIQUE,
  status TEXT NOT NULL DEFAULT 'cadastrado',
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  reward_granted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS referral_clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Limite de cadastros por IP (contra criação em massa): uma linha por
-- tentativa de cadastro, com o IP e a hora. Linhas com mais de 1 h são
-- apagadas a cada verificação, então a tabela fica sempre pequena.
CREATE TABLE IF NOT EXISTS signup_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS signup_attempts_ip_created ON signup_attempts (ip, created_at);
-- Limite genérico por "escopo" (ex.: login-ip:1.2.3.4, support-user:42):
-- uma linha por tentativa registrada, com a hora. Linhas com mais de 24 h
-- são podadas a cada verificação. Serve para travar abuso em rotas que
-- criam linhas no banco (login, cliques de indicação, suporte, feedback,
-- importação, Pix) sem precisar de memória entre invocações serverless.
CREATE TABLE IF NOT EXISTS rate_limits (
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_scope_created ON rate_limits (scope, created_at);
`;

const DDL_PG = `
CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  google_id TEXT UNIQUE,
  plan TEXT NOT NULL DEFAULT 'trial',
  plan_tier TEXT,
  plan_material INTEGER NOT NULL DEFAULT 0,
  plan_activated_at BIGINT,
  plan_expires_at BIGINT,
  is_admin INTEGER NOT NULL DEFAULT 0,
  failed_login_count INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT,
  display_name TEXT,
  phone TEXT,
  role TEXT,
  main_service TEXT,
  main_goal TEXT,
  onboarding_done INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS companies (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  owner_user_id BIGINT REFERENCES users(id),
  name TEXT NOT NULL,
  segment TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phone TEXT,
  phone_digits TEXT,
  website TEXT,
  site_status TEXT NOT NULL DEFAULT 'sem site',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  place_id TEXT,
  phone_source TEXT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_leads (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  company_id BIGINT NOT NULL REFERENCES companies(id),
  status TEXT NOT NULL DEFAULT 'nao_contatado',
  notes TEXT NOT NULL DEFAULT '',
  favorite INTEGER NOT NULL DEFAULT 0,
  phone_override TEXT,
  discovered_at BIGINT,
  updated_at BIGINT NOT NULL,
  next_contact BIGINT,
  UNIQUE(user_id, company_id)
);
CREATE TABLE IF NOT EXISTS templates (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS send_log (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  company_id BIGINT REFERENCES companies(id),
  company_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS search_log (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  found_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS last_searches (
  user_id BIGINT PRIMARY KEY REFERENCES users(id),
  places TEXT NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL
);
-- Marcador de versão do catálogo: quando o arquivo data/companies.json
-- não muda, a inicialização não precisa varrer o catálogo de novo.
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS team_members (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'Vendedor',
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS support_messages (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
-- Respostas dentro de uma conversa de suporte: o dono da mensagem e o
-- suporte (administrador) escrevem aqui. author_role: "usuario" ou "suporte".
CREATE TABLE IF NOT EXISTS support_replies (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  message_id BIGINT NOT NULL REFERENCES support_messages(id),
  author_user_id BIGINT NOT NULL REFERENCES users(id),
  author_role TEXT NOT NULL DEFAULT 'usuario',
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback_entries (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_settings (
  user_id BIGINT PRIMARY KEY REFERENCES users(id),
  business_name TEXT NOT NULL DEFAULT '',
  support_email TEXT NOT NULL DEFAULT '',
  support_whatsapp TEXT NOT NULL DEFAULT '',
  pix_key TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS payment_requests (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  payer_name TEXT NOT NULL DEFAULT '',
  payer_phone TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'pro',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  source TEXT NOT NULL DEFAULT '',
  decided_at BIGINT,
  decided_by BIGINT REFERENCES users(id),
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS mp_settings (
  id BIGINT PRIMARY KEY,
  access_token TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS mp_payments (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  mp_payment_id TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'pro',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  net_amount_cents INTEGER,
  payer_name TEXT NOT NULL DEFAULT '',
  payer_phone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'criando',
  created_at BIGINT NOT NULL,
  confirmed_at BIGINT
);
CREATE TABLE IF NOT EXISTS mp_withdrawals (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  pix_key TEXT NOT NULL,
  pix_key_type TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'enviando',
  detail TEXT NOT NULL DEFAULT '',
  external_reference TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at BIGINT;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS phone_digits TEXT;
-- Tela de configuração inicial (onboarding): as colunas das respostas.
-- Contas criadas antes desta tela já existem e nunca devem vê-la: o
-- DEFAULT 1 do onboarding_done marca as linhas antigas como concluído na
-- hora da migração. Contas novas recebem 0 explícito no createAccount.
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS main_service TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS main_goal TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_done INTEGER NOT NULL DEFAULT 1;
-- CRM: data do próximo contato do lead (ms, NULL quando não há).
ALTER TABLE user_leads ADD COLUMN IF NOT EXISTS next_contact BIGINT;
CREATE TABLE IF NOT EXISTS search_log (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  found_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS kiwify_settings (
  id BIGINT PRIMARY KEY,
  webhook_token TEXT NOT NULL DEFAULT '',
  checkout_pro TEXT NOT NULL DEFAULT '',
  checkout_pro_kit TEXT NOT NULL DEFAULT '',
  checkout_ultra TEXT NOT NULL DEFAULT '',
  checkout_ultra_kit TEXT NOT NULL DEFAULT '',
  product_pro TEXT NOT NULL DEFAULT '',
  product_pro_kit TEXT NOT NULL DEFAULT '',
  product_ultra TEXT NOT NULL DEFAULT '',
  product_ultra_kit TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS kiwify_orders (
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  user_id BIGINT REFERENCES users(id),
  payment_request_id BIGINT REFERENCES payment_requests(id),
  tier TEXT NOT NULL DEFAULT '',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'recebido',
  payload TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  PRIMARY KEY (order_id, event_type)
);
CREATE TABLE IF NOT EXISTS cakto_settings (
  id BIGINT PRIMARY KEY,
  webhook_secret TEXT NOT NULL DEFAULT '',
  checkout_pro TEXT NOT NULL DEFAULT '',
  checkout_pro_kit TEXT NOT NULL DEFAULT '',
  checkout_ultra TEXT NOT NULL DEFAULT '',
  checkout_ultra_kit TEXT NOT NULL DEFAULT '',
  product_pro TEXT NOT NULL DEFAULT '',
  product_pro_kit TEXT NOT NULL DEFAULT '',
  product_ultra TEXT NOT NULL DEFAULT '',
  product_ultra_kit TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS cakto_orders (
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  ref_id TEXT NOT NULL DEFAULT '',
  parent_order TEXT NOT NULL DEFAULT '',
  user_id BIGINT REFERENCES users(id),
  payment_request_id BIGINT REFERENCES payment_requests(id),
  tier TEXT NOT NULL DEFAULT '',
  material INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'recebido',
  payload TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  PRIMARY KEY (order_id, event_type)
);
-- Motor de Evolução: créditos e leads extras por conta; os tetos do dia e
-- do mês são conferidos a partir de mission_grants (a fonte da verdade),
-- e as colunas credits_day/credits_month guardam o período corrente.
CREATE TABLE IF NOT EXISTS evolution (
  user_id BIGINT PRIMARY KEY REFERENCES users(id),
  credits INTEGER NOT NULL DEFAULT 0,
  extra_leads INTEGER NOT NULL DEFAULT 0,
  credits_day TEXT NOT NULL DEFAULT '',
  credits_earned_today INTEGER NOT NULL DEFAULT 0,
  credits_month TEXT NOT NULL DEFAULT '',
  credits_earned_month INTEGER NOT NULL DEFAULT 0,
  feedback_bonus_granted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mission_grants (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  mission TEXT NOT NULL,
  day TEXT NOT NULL,
  credits INTEGER NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE(user_id, mission, day)
);
CREATE TABLE IF NOT EXISTS lead_activity (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  company_id BIGINT NOT NULL REFERENCES companies(id),
  action TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
-- Minhas vendas: só valores digitados pelo usuário, nunca inventados.
CREATE TABLE IF NOT EXISTS sales (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  company_id BIGINT REFERENCES companies(id),
  description TEXT NOT NULL,
  value_cents INTEGER NOT NULL,
  sold_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
-- Indique e ganhe: código exclusivo por usuário, indicações e cliques no
-- link. A recompensa é 100 leads extras por indicação, e só cai quando o
-- indicado confirma o pagamento de um plano (a concessão acontece no
-- webhook da Cakto, em grantReferralReward); referrals.reward_granted
-- trava a repetição e referrals.status 'cadastrado' -> 'pago'.
CREATE TABLE IF NOT EXISTS referral_codes (
  user_id BIGINT PRIMARY KEY REFERENCES users(id),
  code TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS referrals (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  referrer_user_id BIGINT NOT NULL REFERENCES users(id),
  referred_user_id BIGINT NOT NULL REFERENCES users(id) UNIQUE,
  status TEXT NOT NULL DEFAULT 'cadastrado',
  created_at BIGINT NOT NULL,
  paid_at BIGINT,
  reward_granted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS referral_clicks (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  code TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
-- Limite de cadastros por IP (contra criação em massa): uma linha por
-- tentativa de cadastro, com o IP e a hora. Linhas com mais de 1 h são
-- apagadas a cada verificação, então a tabela fica sempre pequena.
CREATE TABLE IF NOT EXISTS signup_attempts (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  ip TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS signup_attempts_ip_created ON signup_attempts (ip, created_at);
-- Limite genérico por "escopo" (ex.: login-ip:1.2.3.4, support-user:42):
-- uma linha por tentativa registrada, com a hora. Linhas com mais de 24 h
-- são podadas a cada verificação. Serve para travar abuso em rotas que
-- criam linhas no banco (login, cliques de indicação, suporte, feedback,
-- importação, Pix) sem precisar de memória entre invocações serverless.
CREATE TABLE IF NOT EXISTS rate_limits (
  scope TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_scope_created ON rate_limits (scope, created_at);
`;

// ---------------------------------------------------------------------------
// Implementações
// ---------------------------------------------------------------------------

// Turso (libSQL/SQLite remoto, por HTTP): usado quando TURSO_DATABASE_URL
// está definida (libsql://... + TURSO_AUTH_TOKEN, ou file:... para teste
// local). O driver @libsql/client é carregado sob demanda, para o caminho
// SQLite local continuar funcionando mesmo sem o pacote instalado. O
// libSQL fala o dialeto do SQLite, então o DDL e as consultas são os
// mesmos do caminho local — só o transporte muda (HTTP em vez de arquivo).
async function makeLibsqlImpl(url, authToken) {
  const { createClient } = await import("@libsql/client");
  const client = createClient({ url, authToken: authToken || undefined });
  // O DDL é uma string com várias instruções e o libSQL executa uma por
  // vez: divide nas quebras de instrução. (O DDL não tem ';' dentro de
  // texto, então a divisão é segura.)
  for (const stmt of DDL_SQLITE.split(";\n")) {
    const sql = stmt.trim();
    if (sql) await client.execute(sql);
  }
  // O driver devolve BIGINT como bigint: converte para Number, igual ao
  // node:sqlite (que já devolve number). Sem isso, JSON.stringify quebra
  // nas respostas da API (bigint não serializa).
  const toJs = (v) => (typeof v === "bigint" ? Number(v) : v);
  const normalizeRow = (row) => {
    const out = {};
    for (const [k, v] of Object.entries(row)) out[k] = toJs(v);
    return out;
  };
  return {
    backend: "turso",
    all: async (sql, params = []) => {
      const r = await client.execute({ sql, args: params });
      return r.rows.map(normalizeRow);
    },
    get: async (sql, params = []) => {
      const r = await client.execute({ sql, args: params });
      return r.rows.length ? normalizeRow(r.rows[0]) : undefined;
    },
    run: async (sql, params = [], opts = {}) => {
      let finalSql = sql;
      if (opts.returningId) finalSql = `${sql} RETURNING id`;
      const r = await client.execute({ sql: finalSql, args: params });
      // INSERT com RETURNING devolve o id em rows[0]; INSERT sem RETURNING
      // devolve em lastInsertRowid. UPDATE/DELETE não têm id.
      const lastInsertRowid =
        r.rows[0]?.id != null
          ? Number(r.rows[0].id)
          : r.lastInsertRowid != null
            ? Number(r.lastInsertRowid)
            : undefined;
      return { changes: Number(r.rowsAffected ?? 0), lastInsertRowid };
    },
    close: () => client.close(),
  };
}

function makeSqliteImpl() {
  return (async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const DATA_DIR =
      process.env.DATA_DIR ||
      (process.env.VERCEL ? "/tmp/webhunter-data" : join(here, "..", "data"));
    mkdirSync(DATA_DIR, { recursive: true });
    const sqlite = new DatabaseSync(join(DATA_DIR, "webhunter.db"));
    sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA busy_timeout = 5000;");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    sqlite.exec(DDL_SQLITE);
    // Bancos criados por versões antigas do pacote: garante as colunas e a
    // tabela que os limites dos planos usam, sem apagar nada.
    const cols = sqlite.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    if (!cols.includes("plan_expires_at")) {
      sqlite.exec("ALTER TABLE users ADD COLUMN plan_expires_at INTEGER");
    }
    const companyCols = sqlite.prepare("PRAGMA table_info(companies)").all().map((c) => c.name);
    if (!companyCols.includes("phone_digits")) {
      sqlite.exec("ALTER TABLE companies ADD COLUMN phone_digits TEXT");
    }
    // CRM: data do próximo contato do lead (ms, NULL quando não há).
    const leadCols = sqlite.prepare("PRAGMA table_info(user_leads)").all().map((c) => c.name);
    if (!leadCols.includes("next_contact")) {
      sqlite.exec("ALTER TABLE user_leads ADD COLUMN next_contact INTEGER");
    }
    // Tela de configuração inicial (onboarding): as colunas das respostas.
    // O onboarding_done usa DEFAULT 1 no ALTER para que contas criadas
    // antes desta tela já nasçam marcadas como concluído e nunca a vejam;
    // contas novas recebem 0 explícito no createAccount. Este bloco só
    // roda quando a coluna ainda não existe, então o preenchimento das
    // linhas antigas acontece uma única vez.
    for (const [col, def] of [
      ["display_name", "TEXT"],
      ["phone", "TEXT"],
      ["role", "TEXT"],
      ["main_service", "TEXT"],
      ["main_goal", "TEXT"],
      ["onboarding_done", "INTEGER NOT NULL DEFAULT 1"],
    ]) {
      if (!cols.includes(col)) sqlite.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
    }
    return {
      backend: "sqlite",
      all(sql, params = []) {
        return sqlite.prepare(sql).all(...params);
      },
      get(sql, params = []) {
        return sqlite.prepare(sql).get(...params);
      },
      run(sql, params = []) {
        const info = sqlite.prepare(sql).run(...params);
        return {
          changes: Number(info.changes),
          lastInsertRowid:
            info.lastInsertRowid != null ? Number(info.lastInsertRowid) : null,
        };
      },
    };
  })();
}

function pgPoolConfig() {
  let connectionString = DATABASE_URL;
  let ssl;
  try {
    const u = new URL(DATABASE_URL);
    // O endereço que o Neon mostra traz channel_binding=require, que
    // versões do "pg" não entendem; a conexão continua protegida pelo SSL.
    u.searchParams.delete("channel_binding");
    connectionString = u.toString();
    if (u.searchParams.get("sslmode") !== "disable") {
      ssl = { rejectUnauthorized: false };
    }
  } catch {
    // Endereço fora do formato de URL: usa como veio.
  }
  return { connectionString, ssl, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 15000 };
}

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function makePgImpl() {
  return (async () => {
    const pg = (await import("pg")).default;
    // Colunas BIGINT (datas em milissegundos e contagens) voltam como número,
    // igual ao SQLite, para o resto do servidor não precisar saber o banco.
    pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
    const pool = new pg.Pool(pgPoolConfig());
    await pool.query(DDL_PG);
    return {
      backend: "postgres",
      async all(sql, params = []) {
        const r = await pool.query(toPg(sql), params);
        return r.rows;
      },
      async get(sql, params = []) {
        const r = await pool.query(toPg(sql), params);
        return r.rows[0];
      },
      async run(sql, params = [], opts = {}) {
        let text = toPg(sql);
        if (opts.returningId && !/returning/i.test(text)) text += " RETURNING id";
        const r = await pool.query(text, params);
        return {
          changes: r.rowCount ?? 0,
          lastInsertRowid: r.rows[0]?.id != null ? Number(r.rows[0].id) : null,
        };
      },
    };
  })();
}

// Telefone normalizado (só dígitos) — a chave de dedup do catálogo.
// Sem telefone, a chave é nome+cidade+estado em minúsculo.
function digitsOf(phone) {
  const d = String(phone ?? "").replace(/\D/g, "");
  return d || null;
}

// Ordem dos status de lead, do menos ao mais avançado (para fundir leads).
const STATUS_RANK = { nao_contatado: 0, qualificado: 1, contatado: 2, respondeu: 3, interessado: 4, fechado: 5, perdido: 5 };

// Reaponta os leads de uma empresa duplicada para a empresa mantida.
// Se o usuário já tem um lead na empresa mantida, funde os dois num só
// (fica o status mais avançado, as anotações das duas, favorito se algum
// tiver, e a descoberta mais antiga) em vez de perder um deles — a tabela
// user_leads não aceita dois leads do mesmo usuário para a mesma empresa.
async function repointLeads(impl, fromId, toId) {
  const rows = await impl.all("SELECT * FROM user_leads WHERE company_id = ?", [fromId]);
  for (const row of rows) {
    const existing = await impl.get(
      "SELECT * FROM user_leads WHERE user_id = ? AND company_id = ?",
      [row.user_id, toId],
    );
    if (!existing) {
      await impl.run("UPDATE user_leads SET company_id = ? WHERE id = ?", [toId, row.id]);
      continue;
    }
    const mergedStatus =
      (STATUS_RANK[row.status] ?? 0) >= (STATUS_RANK[existing.status] ?? 0)
        ? row.status
        : existing.status;
    const notes = [existing.notes, row.notes]
      .map((n) => String(n ?? "").trim())
      .filter((n) => n)
      .filter((n, i, a) => a.indexOf(n) === i)
      .join(" | ");
    await impl.run(
      "UPDATE user_leads SET status = ?, notes = ?, favorite = ?, phone_override = ?, discovered_at = ?, updated_at = ?, next_contact = ? WHERE id = ?",
      [
        mergedStatus,
        notes,
        existing.favorite || row.favorite ? 1 : 0,
        existing.phone_override ?? row.phone_override ?? null,
        existing.discovered_at ?? row.discovered_at ?? null,
        Math.max(existing.updated_at ?? 0, row.updated_at ?? 0),
        existing.next_contact ?? row.next_contact ?? null,
        existing.id,
      ],
    );
    await impl.run("DELETE FROM user_leads WHERE id = ?", [row.id]);
  }
}

// Limpeza das empresas do catálogo duplicadas (owner_user_id IS NULL).
// Aconteceu no ar em 2026-12-06: duas instâncias serverless rodaram o seed
// ao mesmo tempo e 820 empresas entraram duas vezes. Para cada grupo de
// duplicatas fica UMA linha: prefere a que já é referenciada por user_leads
// (se houver mais de uma referenciada, a de menor id); senão, a de menor id.
// Antes de apagar, os leads (user_leads) e o histórico de envios (send_log)
// das linhas apagadas são reapontados para a linha mantida — nenhum lead de
// usuário é apagado e nada é zerado. Idempotente: rodar de novo não muda
// nada, porque depois da limpeza não há mais grupo com mais de uma linha.
// Também preenche phone_digits nas linhas do catálogo que ainda não têm.
async function dedupeCatalog(impl) {
  const rows = await impl.all(
    "SELECT id, name, city, state, phone, phone_digits FROM companies WHERE owner_user_id IS NULL ORDER BY id",
  );
  for (const r of rows) {
    const digits = digitsOf(r.phone);
    if ((r.phone_digits ?? null) !== digits) {
      await impl.run("UPDATE companies SET phone_digits = ? WHERE id = ?", [digits, r.id]);
    }
  }
  const groups = new Map();
  for (const r of rows) {
    const digits = digitsOf(r.phone);
    const key = digits
      ? `tel:${digits}`
      : `nome:${String(r.name).toLowerCase()}|${String(r.city).toLowerCase()}|${String(r.state).toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const dupGroups = [...groups.values()].filter((g) => g.length > 1);
  if (dupGroups.length === 0) return { removed: 0, groups: 0 };
  const dupIds = dupGroups.flat().map((r) => r.id);
  const referenced = new Set(
    (
      await impl.all(
        `SELECT DISTINCT company_id FROM user_leads WHERE company_id IN (${dupIds.map(() => "?").join(",")})`,
        dupIds,
      )
    ).map((x) => x.company_id),
  );
  let removed = 0;
  for (const group of dupGroups) {
    const referencedMembers = group.filter((r) => referenced.has(r.id));
    const keeper = referencedMembers.length > 0 ? referencedMembers[0] : group[0];
    for (const dup of group) {
      if (dup.id === keeper.id) continue;
      await repointLeads(impl, dup.id, keeper.id);
      await impl.run("UPDATE send_log SET company_id = ? WHERE company_id = ?", [keeper.id, dup.id]);
      await impl.run("DELETE FROM companies WHERE id = ?", [dup.id]);
      removed++;
    }
  }
  return { removed, groups: dupGroups.length };
}

// Índices únicos que travam a chave de dedup no próprio banco, para dois
// seeds simultâneos nunca mais duplicarem: telefone normalizado, place_id
// e, para empresas sem telefone, nome+cidade+estado. Só valem para o
// catálogo (owner_user_id IS NULL); empresas importadas pelos usuários não
// entram. Rodam depois da limpeza, porque com duplicatas no banco a
// criação do índice falharia. Se a criação falhar por qualquer motivo, só
// registra o erro e segue — a inicialização não pode derrubar o site, e a
// limpeza roda de novo na próxima inicialização. Devolve false se algum
// índice não foi criado (nesse caso o marcador do catálogo não é gravado,
// para a limpeza completa rodar de novo na próxima inicialização).
async function ensureCatalogIndexes(impl) {
  const indexes = [
    "CREATE UNIQUE INDEX IF NOT EXISTS companies_catalog_phone_digits ON companies (phone_digits) WHERE owner_user_id IS NULL AND phone_digits IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS companies_catalog_place_id ON companies (place_id) WHERE owner_user_id IS NULL AND place_id IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS companies_catalog_name ON companies (lower(name), lower(city), lower(state)) WHERE owner_user_id IS NULL AND phone_digits IS NULL",
  ];
  let ok = true;
  for (const sql of indexes) {
    try {
      await impl.run(sql);
    } catch (e) {
      ok = false;
      console.error("[webhunter] não foi possível criar índice do catálogo:", e && e.message ? e.message : e);
    }
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Limpeza do lote de contas falsas de 2026-12-11 (ataque de criação em
// massa). Aconteceu no ar em 2026-12-11: um robô criou 48.558 contas em
// ~1 minuto (por volta das 15:09–15:10), com o nome começando por "AAAA"
// e e-mails gerados, porque o cadastro não tinha limite nenhum.
//
// Como a função da Vercel morre em 300 s, a limpeza NÃO tenta apagar tudo
// de uma vez: cada requisição apaga um pedaço (500 contas) e a próxima
// continua de onde parou, até zerar — o site nunca trava. Quando acaba,
// grava o marcador em meta e as requisições seguintes não fazem nada.
//
// Critério SEGURO (não apaga nada real): conta criada no dia 2026-12-11
// (horário de Brasília) E com o nome começando por "AAAA". Como rede de
// segurança extra, nunca apaga conta com plano ativo, administradora, com
// leads, com vendas ou com indicação confirmada. Antes de apagar o
// usuário, as linhas dele nas tabelas que referenciam user_id são limpas
// (a exclusão anterior de lead quebrou por chave estrangeira; aqui a
// ordem é: dependentes primeiro, usuário por último). Registros de
// pagamento (pedidos da Cakto/Kiwify) nunca são apagados: só desvinculam.
// Idempotente: rodar de novo não apaga nada novo.
// Se o critério "AAAA" não zerar o dia (o lote era "dominado por" AAAA,
// talvez nem todas), a limpeza registra quantas contas de 2026-12-11
// restaram, para um segundo passo — o critério NÃO é ampliado sozinho.
// ---------------------------------------------------------------------------

// Dia 2026-12-11 em horário de Brasília (-03): 00:00 local = 03:00 UTC.
const FAKE_BATCH_START_MS = Date.UTC(2026, 11, 11, 3, 0, 0);
const FAKE_BATCH_END_MS = Date.UTC(2026, 11, 12, 3, 0, 0);
const FAKE_CLEANUP_CHUNK = 500;
const FAKE_CLEANUP_META_KEY = "fake_accounts_cleanup_2026_12_11";

let fakeCleanupDone = false;

function placeholders(n) {
  return Array.from({ length: n }, () => "?").join(", ");
}

async function cleanupFakeAccounts() {
  if (fakeCleanupDone) return { removed: 0, remaining: 0, done: true };
  const d = impl ?? (await ensureDb());
  const marker = await d.get("SELECT value FROM meta WHERE key = ?", [FAKE_CLEANUP_META_KEY]);
  if (marker?.value === "done") {
    fakeCleanupDone = true;
    return { removed: 0, remaining: 0, done: true };
  }
  const finish = async () => {
    const left = await d.get(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ?",
      [FAKE_BATCH_START_MS, FAKE_BATCH_END_MS],
    );
    const leftFake = await d.get(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? AND substr(name, 1, 4) = 'AAAA'",
      [FAKE_BATCH_START_MS, FAKE_BATCH_END_MS],
    );
    const remainingDay = Number(left?.n ?? 0);
    const remainingFake = Number(leftFake?.n ?? 0);
    await d.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [FAKE_CLEANUP_META_KEY, "done"],
    );
    fakeCleanupDone = true;
    console.log(
      `[webhunter] limpeza de contas falsas concluída: restam ${remainingFake} candidatas "AAAA" de 2026-12-11 e ${remainingDay} contas criadas em 2026-12-11 no total (qualquer nome).`,
    );
    return { removed: 0, remaining: remainingFake, remainingDay, done: true };
  };
  const candidates = await d.all(
    "SELECT id FROM users WHERE created_at >= ? AND created_at < ? AND substr(name, 1, 4) = 'AAAA' ORDER BY id LIMIT ?",
    [FAKE_BATCH_START_MS, FAKE_BATCH_END_MS, FAKE_CLEANUP_CHUNK],
  );
  if (candidates.length === 0) return finish();
  const ids = candidates.map((r) => Number(r.id));
  const list = placeholders(ids.length);
  // Rede de segurança: tira do lote quem tem plano ativo, é admin, tem
  // leads, tem vendas ou tem indicação confirmada (como indicado ou como
  // quem indicou). Quem fica de fora aqui NÃO é apagado neste pedaço — e
  // se um pedaço inteiro for protegido, a limpeza termina com aviso, para
  // não ficar em loop para sempre.
  const protectedIds = new Set();
  const collectProtected = async (sql, column) => {
    for (const row of await d.all(sql, ids)) protectedIds.add(Number(row[column]));
  };
  await collectProtected(
    `SELECT id FROM users WHERE id IN (${list}) AND (plan = 'active' OR is_admin = 1)`,
    "id",
  );
  await collectProtected(`SELECT DISTINCT user_id FROM user_leads WHERE user_id IN (${list})`, "user_id");
  await collectProtected(`SELECT DISTINCT user_id FROM sales WHERE user_id IN (${list})`, "user_id");
  await collectProtected(
    `SELECT DISTINCT referred_user_id FROM referrals WHERE referred_user_id IN (${list}) AND (status = 'pago' OR reward_granted = 1)`,
    "referred_user_id",
  );
  await collectProtected(
    `SELECT DISTINCT referrer_user_id FROM referrals WHERE referrer_user_id IN (${list}) AND (status = 'pago' OR reward_granted = 1)`,
    "referrer_user_id",
  );
  const toDelete = ids.filter((id) => !protectedIds.has(id));
  if (toDelete.length === 0) {
    const leftRow = await d.get(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? AND substr(name, 1, 4) = 'AAAA'",
      [FAKE_BATCH_START_MS, FAKE_BATCH_END_MS],
    );
    console.log(
      `[webhunter] limpeza de contas falsas parada: ${Number(leftRow?.n ?? 0)} candidatas restantes estão protegidas (plano, leads, vendas ou indicação). Revisão manual.`,
    );
    return finish();
  }
  const del = toDelete;
  const L = placeholders(del.length);
  // Dependentes primeiro (ordem importa por causa das chaves estrangeiras).
  await d.run(`DELETE FROM sessions WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM user_leads WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM templates WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM send_log WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM search_log WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM last_searches WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM team_members WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM feedback_entries WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM account_settings WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM evolution WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM mission_grants WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM lead_activity WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM mp_payments WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM mp_withdrawals WHERE user_id IN (${L})`, del);
  await d.run(`DELETE FROM referral_codes WHERE user_id IN (${L})`, del);
  await d.run(
    `DELETE FROM referrals WHERE referred_user_id IN (${L}) OR referrer_user_id IN (${L})`,
    [...del, ...del],
  );
  await d.run(
    `DELETE FROM support_replies WHERE author_user_id IN (${L}) OR message_id IN (SELECT id FROM support_messages WHERE user_id IN (${L}))`,
    [...del, ...del],
  );
  await d.run(`DELETE FROM support_messages WHERE user_id IN (${L})`, del);
  // Pedidos de pagamento: desvincula em vez de apagar (registro de dinheiro
  // nunca some), inclusive o pedido que o usuário decidiu, se for o caso.
  await d.run(
    `UPDATE kiwify_orders SET user_id = NULL WHERE user_id IN (${L})`,
    del,
  );
  await d.run(
    `UPDATE cakto_orders SET user_id = NULL WHERE user_id IN (${L})`,
    del,
  );
  await d.run(
    `UPDATE kiwify_orders SET payment_request_id = NULL WHERE payment_request_id IN (SELECT id FROM payment_requests WHERE user_id IN (${L}))`,
    del,
  );
  await d.run(
    `UPDATE cakto_orders SET payment_request_id = NULL WHERE payment_request_id IN (SELECT id FROM payment_requests WHERE user_id IN (${L}))`,
    del,
  );
  await d.run(`DELETE FROM payment_requests WHERE user_id IN (${L})`, del);
  await d.run(`UPDATE payment_requests SET decided_by = NULL WHERE decided_by IN (${L})`, del);
  // Empresas importadas pelo usuário: solta os leads, os envios e as
  // atividades delas (e desvincula as vendas) antes de apagar a empresa.
  const owned = await d.all(`SELECT id FROM companies WHERE owner_user_id IN (${L})`, del);
  if (owned.length > 0) {
    const cids = owned.map((r) => Number(r.id));
    const CL = placeholders(cids.length);
    await d.run(`DELETE FROM user_leads WHERE company_id IN (${CL})`, cids);
    await d.run(`DELETE FROM send_log WHERE company_id IN (${CL})`, cids);
    await d.run(`DELETE FROM lead_activity WHERE company_id IN (${CL})`, cids);
    await d.run(`UPDATE sales SET company_id = NULL WHERE company_id IN (${CL})`, cids);
    await d.run(`DELETE FROM companies WHERE id IN (${CL})`, cids);
  }
  const result = await d.run(`DELETE FROM users WHERE id IN (${L})`, del);
  const removed = Number(result?.changes ?? 0);
  const leftRow = await d.get(
    "SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? AND substr(name, 1, 4) = 'AAAA'",
    [FAKE_BATCH_START_MS, FAKE_BATCH_END_MS],
  );
  const remaining = Number(leftRow?.n ?? 0);
  console.log(
    `[webhunter] limpeza de contas falsas: apagadas ${removed} (protegidas ${protectedIds.size}), restam ${remaining} candidatas.`,
  );
  if (remaining === 0) return finish();
  return { removed, remaining, done: false };
}

export { cleanupFakeAccounts };

// ---------------------------------------------------------------------------
// Catálogo: importa de data/companies.json só as empresas que ainda não
// estão no banco (nos dois bancos). É um upsert incremental, sem apagar
// nada: roda a cada inicialização do servidor, compara o arquivo com o que
// já existe e insere apenas as que faltam. A chave é o place_id (quando
// existe), o nome+cidade+estado, ou o telefone — qualquer uma delas basta
// para reconhecer uma empresa que já está no banco e não duplicá-la.
// Leads, contas, mensagens e todo o resto nunca são tocados aqui.
// A inserção ignora conflito (ON CONFLICT DO NOTHING no Postgres /
// INSERT OR IGNORE no SQLite), então dois seeds rodando ao mesmo tempo
// nunca duplicam: quem chega segundo tem as linhas recusadas pelos
// índices únicos do catálogo.
// ---------------------------------------------------------------------------

async function seedCatalog(impl, catalog) {
  if (!catalog) return { inserted: 0, total: 0 };
  const existing = await impl.all(
    "SELECT name, city, state, place_id, phone FROM companies WHERE owner_user_id IS NULL",
  );
  const keyOf = (name, city, state, placeId) =>
    placeId ? `pid:${placeId}` : `nome:${name.toLowerCase()}|${city.toLowerCase()}|${state.toLowerCase()}`;
  const telKeyOf = (phone) => (phone ? `tel:${String(phone).replace(/\D/g, "")}` : null);
  const known = new Set();
  for (const r of existing) {
    known.add(keyOf(r.name, r.city, r.state, r.place_id));
    const tk = telKeyOf(r.phone);
    if (tk) known.add(tk);
  }
  const now = Date.now();
  const missing = [];
  for (const c of catalog) {
    const key = keyOf(c.name, c.city, c.state, c.placeId || null);
    const telKey = telKeyOf(c.phone);
    if (known.has(key) || (telKey && known.has(telKey))) continue;
    known.add(key);
    if (telKey) known.add(telKey);
    const status =
      c.siteStatus === "site fraco" || c.siteStatus === "site próprio" ? c.siteStatus : "sem site";
    missing.push([
      null, c.name, c.segment, c.address, c.phone ?? null, digitsOf(c.phone), c.website ?? null,
      status, c.city, c.state, c.placeId || null, c.phoneSource ?? null, now,
    ]);
  }
  // Insere em blocos de 100 linhas: na primeira subida para a Vercel o
  // catálogo inteiro entra em poucas consultas, sem estourar o tempo da função.
  // A inserção ignora conflito, para dois seeds simultâneos nunca duplicarem.
  const COLS =
    "(owner_user_id, name, segment, address, phone, phone_digits, website, site_status, city, state, place_id, phone_source, created_at)";
  const ONE = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
  const prefix = impl.backend === "postgres" ? "INSERT INTO companies" : "INSERT OR IGNORE INTO companies";
  const suffix = impl.backend === "postgres" ? " ON CONFLICT DO NOTHING" : "";
  let actuallyInserted = 0;
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const sql = `${prefix} ${COLS} VALUES ${chunk.map(() => ONE).join(", ")}${suffix}`;
    const result = await impl.run(sql, chunk.flat());
    actuallyInserted += Number(result?.changes ?? 0);
  }
  // Reconta no banco: se outro seed correu junto, parte das linhas pode ter
  // sido recusada pelo índice único — o total certo é o que está no banco.
  const totalRow = await impl.get("SELECT COUNT(*) AS n FROM companies WHERE owner_user_id IS NULL");
  return { inserted: actuallyInserted, total: Number(totalRow?.n ?? 0) };
}

// ---------------------------------------------------------------------------
// Sincronização do catálogo: o seed só INSERE as empresas que faltam e
// nunca atualiza as que já estão no banco. Quando o arquivo muda o
// website, o site_status ou o segmento de uma empresa que já existe (por
// exemplo, uma empresa reclassificada de "site próprio" para "sem site",
// ou movida de um balde largo como "Alimentação" para um segmento fino
// como "Restaurante"), só o seed não basta: o banco continuaria com o
// valor antigo. O sync compara o arquivo com as linhas do catálogo e
// atualiza SÓ website, site_status e segment das linhas que divergem —
// nada é apagado, e leads, contas, telefones e todo o resto nunca são
// tocados. Idempotente: sem mudança no arquivo, nada muda.
// A chave é a mesma do seed: place_id quando existe, senão
// nome+cidade+estado em minúsculas. Só linhas do catálogo
// (owner_user_id IS NULL). Roda no caminho completo da inicialização,
// logo depois do seed e antes de gravar o marcador do catálogo.
// ---------------------------------------------------------------------------

async function syncCatalog(impl, catalog) {
  if (!catalog) return { updated: 0 };
  const keyOf = (name, city, state, placeId) =>
    placeId ? `pid:${placeId}` : `nome:${name.toLowerCase()}|${city.toLowerCase()}|${state.toLowerCase()}`;
  const want = new Map();
  for (const c of catalog) {
    const key = keyOf(c.name, c.city, c.state, c.placeId || null);
    // Mesma regra do seed: fica a PRIMEIRA ocorrência da chave. Sem isso,
    // duas filiais com o mesmo nome na mesma cidade e sem place_id (ex.:
    // as duas Monza Tintas de Cacoal/RO) fariam o sync comparar a linha do
    // banco — que o seed criou a partir da primeira — com a segunda, e
    // trocar o website dela pelo da outra filial.
    if (want.has(key)) continue;
    const status =
      c.siteStatus === "site fraco" || c.siteStatus === "site próprio" ? c.siteStatus : "sem site";
    want.set(key, {
      website: c.website ?? null,
      status,
      segment: c.segment ?? null,
    });
  }
  const rows = await impl.all(
    "SELECT id, name, city, state, place_id, website, site_status, segment FROM companies WHERE owner_user_id IS NULL",
  );
  let updated = 0;
  for (const r of rows) {
    const w = want.get(keyOf(r.name, r.city, r.state, r.place_id));
    if (!w) continue; // empresa que saiu do arquivo: não apaga, não toca
    if (
      (r.website ?? null) === w.website &&
      r.site_status === w.status &&
      (r.segment ?? null) === w.segment
    )
      continue;
    const result = await impl.run(
      "UPDATE companies SET website = ?, site_status = ?, segment = ? WHERE id = ?",
      [w.website, w.status, w.segment, r.id],
    );
    updated += Number(result?.changes ?? 0);
  }
  return { updated };
}

// ---------------------------------------------------------------------------
// Inicialização preguiçosa: na Vercel não existe "ligar o servidor"; o banco
// é preparado na primeira requisição e reaproveitado enquanto a função
// estiver quente. Se a preparação falhar (rede, endereço errado), a próxima
// requisição tenta de novo.
// ---------------------------------------------------------------------------

let impl = null;
let initPromise = null;
let initInfo = { backend: usingTurso ? "turso" : usingPostgres ? "postgres" : "sqlite", catalogTotal: 0, catalogInserted: 0, catalogDeduped: 0, catalogSynced: 0 };

async function init() {
  const d = usingTurso
    ? await makeLibsqlImpl(TURSO_DATABASE_URL, TURSO_AUTH_TOKEN)
    : usingPostgres
      ? await makePgImpl()
      : await makeSqliteImpl();
  // O arquivo do catálogo quase nunca muda entre inicializações. Quando o
  // marcador confere (mesmo arquivo, banco já limpo e com os índices), a
  // inicialização pula a varredura completa do catálogo (dedupe + seed):
  // são duas leituras de todas as empresas e a leitura do arquivo, e na
  // Vercel cada uma é uma viagem de ida e volta até o Neon — a primeira
  // carga depois do banco dormir paga todas elas. Quando o arquivo muda
  // (deploy com catálogo novo), o caminho completo roda de novo e o
  // marcador é atualizado. O marcador só é gravado quando os índices
  // únicos foram criados; sem eles, o caminho completo roda sempre.
  const file = join(here, "..", "data", "companies.json");
  const buf = existsSync(file) ? readFileSync(file) : null;
  const catalog = buf ? JSON.parse(buf.toString("utf8")) : null;
  if (catalog) {
    const hash = createHash("sha256").update(buf).digest("hex");
    const marker = await d.get(
      "SELECT (SELECT value FROM meta WHERE key = ?) AS marker, (SELECT COUNT(*) FROM companies WHERE owner_user_id IS NULL) AS total",
      ["catalog_sha256"],
    );
    if (marker?.marker === hash) {
      impl = d;
      initInfo = { backend: d.backend, catalogTotal: Number(marker.total ?? 0), catalogInserted: 0, catalogDeduped: 0, catalogSynced: 0 };
      return d;
    }
    // Caminho completo. Ordem importa: primeiro remove as duplicatas que
    // já estão no banco, depois cria os índices únicos (que falhariam com
    // duplicatas), e só então insere as empresas do arquivo que faltam.
    const deduped = await dedupeCatalog(d);
    const indexesOk = await ensureCatalogIndexes(d);
    const seeded = await seedCatalog(d, catalog);
    const synced = await syncCatalog(d, catalog);
    if (indexesOk) {
      await d.run(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ["catalog_sha256", hash],
      );
    }
    impl = d;
    initInfo = { backend: d.backend, catalogTotal: seeded.total, catalogInserted: seeded.inserted, catalogDeduped: deduped.removed, catalogSynced: synced.updated };
    return d;
  }
  const deduped = await dedupeCatalog(d);
  await ensureCatalogIndexes(d);
  const seeded = await seedCatalog(d, null);
  impl = d;
  initInfo = { backend: d.backend, catalogTotal: seeded.total, catalogInserted: seeded.inserted, catalogDeduped: deduped.removed };
  return d;
}

export function ensureDb() {
  if (!initPromise) {
    initPromise = init().catch((e) => {
      initPromise = null;
      throw e;
    });
  }
  return initPromise;
}

export function dbInfo() {
  return initInfo;
}

export async function all(sql, params = []) {
  const d = await ensureDb();
  return d.all(sql, params);
}

export async function get(sql, params = []) {
  const d = await ensureDb();
  return d.get(sql, params);
}

export async function run(sql, params = [], opts = {}) {
  const d = await ensureDb();
  return d.run(sql, params, opts);
}
