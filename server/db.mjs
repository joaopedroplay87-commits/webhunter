// Banco de dados do WebHunter (versão site de verdade).
//
// Dois modos, escolhidos sozinhos na primeira conexão:
//
// 1. Postgres externo (modo da Vercel e de qualquer hospedagem sem disco):
//    basta definir a variável DATABASE_URL com o endereço do banco
//    (ex.: o Postgres grátis do Neon). É o modo certo para a Vercel, onde
//    não existe servidor fixo nem disco persistente: os dados (contas,
//    leads, pagamentos) ficam no Postgres e sobrevivem a qualquer
//    reinício. A biblioteca "pg" é carregada só neste modo.
//
// 2. SQLite local (sem DATABASE_URL): usa o SQLite que já vem dentro do
//    Node (node:sqlite), sem instalar nada. O arquivo fica em DATA_DIR
//    (padrão: pasta data do projeto; na Vercel, /tmp). Serve para testar
//    no próprio computador e para hospedagens com disco persistente
//    (Render, Railway, Docker/VPS).
//
// As telas e rotas usam sempre as mesmas funções assíncronas (all, get,
// run), com "?" como marcador de parâmetro nos dois bancos; a tradução
// para o formato do Postgres ($1, $2...) acontece aqui dentro.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
export const usingPostgres = DATABASE_URL.length > 0;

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
CREATE TABLE IF NOT EXISTS search_log (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  found_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
`;

// ---------------------------------------------------------------------------
// Implementações
// ---------------------------------------------------------------------------

function makeSqliteImpl() {
  return (async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const DATA_DIR =
      process.env.DATA_DIR ||
      (process.env.VERCEL ? "/tmp/webhunter-data" : join(here, "..", "data"));
    mkdirSync(DATA_DIR, { recursive: true });
    const sqlite = new DatabaseSync(join(DATA_DIR, "webhunter.db"));
    sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    sqlite.exec(DDL_SQLITE);
    // Bancos criados por versões antigas do pacote: garante as colunas e a
    // tabela que os limites dos planos usam, sem apagar nada.
    const cols = sqlite.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    if (!cols.includes("plan_expires_at")) {
      sqlite.exec("ALTER TABLE users ADD COLUMN plan_expires_at INTEGER");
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

// ---------------------------------------------------------------------------
// Catálogo: importa de data/companies.json só as empresas que ainda não
// estão no banco (nos dois bancos). É um upsert incremental, sem apagar
// nada: roda a cada inicialização do servidor, compara o arquivo com o que
// já existe e insere apenas as que faltam. A chave é o place_id (quando
// existe), o nome+cidade+estado, ou o telefone — qualquer uma delas basta
// para reconhecer uma empresa que já está no banco e não duplicá-la.
// Leads, contas, mensagens e todo o resto nunca são tocados aqui.
// ---------------------------------------------------------------------------

async function seedCatalog(impl) {
  const file = join(here, "..", "data", "companies.json");
  if (!existsSync(file)) return { inserted: 0, total: 0 };
  const catalog = JSON.parse(readFileSync(file, "utf8"));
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
      null, c.name, c.segment, c.address, c.phone ?? null, c.website ?? null,
      status, c.city, c.state, c.placeId || null, c.phoneSource ?? null, now,
    ]);
  }
  // Insere em blocos de 100 linhas: na primeira subida para a Vercel o
  // catálogo inteiro entra em poucas consultas, sem estourar o tempo da função.
  const COLS =
    "(owner_user_id, name, segment, address, phone, website, site_status, city, state, place_id, phone_source, created_at)";
  const ONE = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const sql = `INSERT INTO companies ${COLS} VALUES ${chunk.map(() => ONE).join(", ")}`;
    await impl.run(sql, chunk.flat());
  }
  return { inserted: missing.length, total: existing.length + missing.length };
}

// ---------------------------------------------------------------------------
// Inicialização preguiçosa: na Vercel não existe "ligar o servidor"; o banco
// é preparado na primeira requisição e reaproveitado enquanto a função
// estiver quente. Se a preparação falhar (rede, endereço errado), a próxima
// requisição tenta de novo.
// ---------------------------------------------------------------------------

let impl = null;
let initPromise = null;
let initInfo = { backend: usingPostgres ? "postgres" : "sqlite", catalogTotal: 0, catalogInserted: 0 };

async function init() {
  const d = usingPostgres ? await makePgImpl() : await makeSqliteImpl();
  const seeded = await seedCatalog(d);
  impl = d;
  initInfo = { backend: d.backend, catalogTotal: seeded.total, catalogInserted: seeded.inserted };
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
