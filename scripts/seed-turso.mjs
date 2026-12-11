// Pré-carrega o banco Turso do WebHunter (catálogo + tabelas) ANTES de
// trocar a variável na Vercel. Assim a primeira requisição no ar já
// encontra o banco pronto (o seed no primeiro acesso da Vercel também
// funciona, mas demora alguns segundos e depende da função serverless).
//
// Uso (a partir de standalone/, com o banco já criado no Turso):
//   TURSO_DATABASE_URL=libsql://webhunter-xxx.turso.io \
//   TURSO_AUTH_TOKEN=eyJhbGciOi... \
//   node scripts/seed-turso.mjs
//
// O script usa o MESMO init do servidor (DDL + dedupe + seed do
// data/companies.json + marcador de hash), então é idempotente: rodar
// de novo não duplica nada (o marcador pula o seed quando o arquivo não
// mudou). Não toca no banco Neon nem no site no ar.
import { existsSync } from "node:fs";

const url = (process.env.TURSO_DATABASE_URL || "").trim();
const token = (process.env.TURSO_AUTH_TOKEN || "").trim();
if (!url) {
  console.error("Falta TURSO_DATABASE_URL (ex.: libsql://webhunter-xxx.turso.io).");
  process.exit(2);
}
if (!token) {
  console.error("Falta TURSO_AUTH_TOKEN (crie com: turso db tokens create <nome-do-banco>).");
  process.exit(2);
}
if (!existsSync(new URL("../data/companies.json", import.meta.url))) {
  console.error("data/companies.json não encontrado. Rode a partir de standalone/.");
  process.exit(2);
}

console.log(`Banco: ${url}`);
const started = Date.now();
const { ensureDb, dbInfo, get, all } = await import("../server/db.mjs");
await ensureDb();
const info = dbInfo();
console.log(`Init em ${((Date.now() - started) / 1000).toFixed(1)}s — backend: ${info.backend}`);
console.log(`Catálogo: ${info.catalogTotal} empresas (${info.catalogInserted} novas, ${info.catalogDeduped} duplicadas removidas, ${info.catalogSynced} sincronizadas).`);

// Verificação final: contagens reais no banco remoto.
const companies = await get("SELECT COUNT(*) AS n FROM companies");
const users = await get("SELECT COUNT(*) AS n FROM users");
const tables = await all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
console.log(`Empresas no banco: ${Number(companies?.n ?? 0)}`);
console.log(`Usuários no banco: ${Number(users?.n ?? 0)} (tem que ser 0: o João cria a primeira conta no site novo).`);
console.log(`Tabelas: ${tables.map((t) => t.name).join(", ")}`);

const EXPECTED_TABLES = [
  "users", "sessions", "companies", "user_leads", "templates", "send_log",
  "search_log", "last_searches", "meta", "team_members", "support_messages",
  "support_replies", "feedback_entries", "account_settings", "payment_requests",
  "mp_settings", "mp_payments", "mp_withdrawals", "kiwify_settings",
  "kiwify_orders", "cakto_settings", "cakto_orders", "evolution",
  "mission_grants", "lead_activity", "sales", "referral_codes", "referrals",
  "referral_clicks", "signup_attempts", "rate_limits",
];
const missing = EXPECTED_TABLES.filter((t) => !tables.some((r) => r.name === t));
if (Number(companies?.n ?? 0) < 8000) {
  console.error(`ERRO: catálogo incompleto (${companies?.n} empresas, esperado ~8.469).`);
  process.exit(1);
}
if (missing.length > 0) {
  console.error(`ERRO: tabelas faltando: ${missing.join(", ")}.`);
  process.exit(1);
}
console.log("OK — banco Turso pronto. Pode trocar a variável na Vercel.");
process.exit(0);
