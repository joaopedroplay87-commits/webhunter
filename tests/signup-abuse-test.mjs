// Teste local da limpeza do lote de contas falsas e do limite de cadastro
// (ataque de criação em massa de 2026-12-11). Não vai para o ar e não toca
// no banco de verdade.
//
// Sobe o servidor com um SQLite temporário e testa, por HTTP de verdade:
//  1. a limpeza apaga os falsos (nome "AAAA...", criados em 2026-12-11) em
//     pedaços por requisição, sem quebrar por chave estrangeira, e MANTÉM
//     o Thayan (conta real de 2026-12-11), as contas antigas (mesmo com
//     nome "AAAA..."), a conta com plano pago e a conta com leads;
//  2. a limpeza é idempotente (rodar de novo não apaga nada novo);
//  3. o rate limit bloqueia o 6º cadastro do mesmo IP na mesma hora (429),
//     libera IP diferente e libera de novo depois da janela de 1 h.
//
// Uso: node tests/signup-abuse-test.mjs   (a partir de standalone/)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import { DatabaseSync } from "node:sqlite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3461;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "webhunter-signup-abuse-"));

// Dia 2026-12-11 em horário de Brasília (-03): 00:00 local = 03:00 UTC.
const DAY_START = Date.UTC(2026, 11, 11, 3, 0, 0);
const BATCH_AT = Date.UTC(2026, 11, 11, 18, 9, 0); // 15:09 local, hora do lote
const THAYAN_AT = Date.UTC(2026, 11, 11, 19, 17, 44); // 16:17:44 local

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const server = spawn("node", ["server/index.mjs"], {
  cwd: ROOT,
  env: { ...process.env, DATA_DIR, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d; });
server.stderr.on("data", (d) => { serverLog += d; });

async function waitListening(timeoutMs = 120000) {
  const start = Date.now();
  for (;;) {
    const ok = await new Promise((resolve) => {
      const s = connect(PORT, "127.0.0.1");
      s.on("connect", () => { s.end(); resolve(true); });
      s.on("error", () => resolve(false));
    });
    if (ok) return;
    if (Date.now() - start > timeoutMs) throw new Error("servidor não subiu");
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function req(method, path, { body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* corpo não-JSON */ }
  return { status: res.status, json, text };
}

let failures = 0;
try {
  // Espera o servidor escutar (a inicialização inclui o seed do catálogo).
  // A conexão TCP não dispara o handleRequest, então a limpeza ainda não
  // rodou: o seed das contas falsas vai antes da primeira requisição HTTP.
  await waitListening();

  const db = new DatabaseSync(join(DATA_DIR, "webhunter.db"));
  db.exec("PRAGMA busy_timeout = 5000;");
  const insertUser = db.prepare(
    "INSERT INTO users (name, email, password_hash, plan, plan_tier, plan_activated_at, plan_expires_at, is_admin, onboarding_done, created_at) VALUES (?, ?, 'x', ?, ?, ?, ?, 0, 1, ?)",
  );
  const countUsers = () => db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
  const countFakeCandidates = () =>
    db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? AND substr(name, 1, 4) = 'AAAA'",
    ).get(DAY_START, DAY_START + 24 * 60 * 60 * 1000).n;

  // --- seed: 1.200 falsos do lote (nome AAAA..., criados em 2026-12-11) ---
  const fakeIds = [];
  for (let i = 0; i < 1200; i++) {
    const info = insertUser.run(
      `AAAA${String(i).padStart(5, "0")}`,
      `falso${i}@exemplo.local`,
      "trial",
      null,
      null,
      null,
      BATCH_AT + i * 1000,
    );
    fakeIds.push(Number(info.lastInsertRowid));
  }
  // Dependentes no falso #0: a limpeza tem que apagar as linhas dele sem
  // quebrar por chave estrangeira. (Sem user_leads aqui de propósito: quem
  // tem lead é protegido e nunca é apagado — o caminho de user_leads é
  // testado pela empresa importada do falso #1, abaixo.)
  const fkFake = fakeIds[0];
  db.prepare("INSERT INTO companies (name, segment, city, state, created_at) VALUES ('Empresa Catálogo', 'Teste', 'Cidade', 'UF', ?)").run(BATCH_AT);
  const companyId = Number(db.prepare("SELECT id FROM companies WHERE name = 'Empresa Catálogo'").get().id);
  db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('hash-falso', ?, ?, ?)").run(fkFake, BATCH_AT, BATCH_AT + 1000);
  db.prepare("INSERT INTO templates (user_id, title, body, created_at) VALUES (?, 'T', 'B', ?)").run(fkFake, BATCH_AT);
  db.prepare("INSERT INTO search_log (user_id, found_count, created_at) VALUES (?, 0, ?)").run(fkFake, BATCH_AT);
  db.prepare("INSERT INTO account_settings (user_id) VALUES (?)").run(fkFake);
  db.prepare("INSERT INTO evolution (user_id) VALUES (?)").run(fkFake);
  db.prepare("INSERT INTO mission_grants (user_id, mission, day, credits, created_at) VALUES (?, 'teste', '2026-12-11', 3, ?)").run(fkFake, BATCH_AT);
  db.prepare("INSERT INTO feedback_entries (user_id, body, created_at) VALUES (?, 'x', ?)").run(fkFake, BATCH_AT);
  db.prepare("INSERT INTO team_members (user_id, name, created_at) VALUES (?, 'Vendedor', ?)").run(fkFake, BATCH_AT);
  db.prepare("INSERT INTO send_log (user_id, company_id, company_name, phone, message, created_at) VALUES (?, NULL, 'Ninguém', '11999999999', 'oi', ?)").run(fkFake, BATCH_AT);
  db.prepare("INSERT INTO support_messages (user_id, subject, body, created_at) VALUES (?, 'Ajuda', 'oi', ?)").run(fkFake, BATCH_AT);
  const supportMsgId = Number(db.prepare("SELECT id FROM support_messages WHERE user_id = ?").get(fkFake).id);
  db.prepare("INSERT INTO support_replies (message_id, author_user_id, body, created_at) VALUES (?, ?, 'oi', ?)").run(supportMsgId, fkFake, BATCH_AT);
  db.prepare("INSERT INTO payment_requests (user_id, total_cents, created_at) VALUES (?, 1990, ?)").run(fkFake, BATCH_AT);
  // Empresa importada pelo falso #1: a limpeza apaga a empresa e os leads
  // nela (de qualquer usuário) antes de apagar o dono.
  db.prepare("INSERT INTO companies (owner_user_id, name, segment, city, state, created_at) VALUES (?, 'Empresa do Falso', 'Teste', 'Cidade', 'UF', ?)").run(fakeIds[1], BATCH_AT);
  const ownedCompanyId = Number(db.prepare("SELECT id FROM companies WHERE name = 'Empresa do Falso'").get().id);

  // --- seed: contas que DEVEM sobreviver ---
  const thayan = insertUser.run("Thayan Endrio Pereira Sousa", "thayanendriop@gmail.com", "trial", null, null, null, THAYAN_AT);
  const real = insertUser.run("Maria Silva", "maria@exemplo.local", "trial", null, null, null, BATCH_AT);
  const old1 = insertUser.run("AAAAAntiga", "antiga1@exemplo.local", "trial", null, null, null, Date.UTC(2026, 11, 7, 12, 0, 0));
  const old2 = insertUser.run("AAAAAntiga2", "antiga2@exemplo.local", "trial", null, null, null, Date.UTC(2026, 11, 7, 13, 0, 0));
  const old3 = insertUser.run("AAAAAntiga3", "antiga3@exemplo.local", "trial", null, null, null, Date.UTC(2026, 11, 10, 12, 0, 0));
  const paid = insertUser.run("AAAAComPlano", "pago@exemplo.local", "active", "pro", BATCH_AT, BATCH_AT + 30 * 24 * 60 * 60 * 1000, BATCH_AT);
  const withLeads = insertUser.run("AAAAComLead", "comlead@exemplo.local", "trial", null, null, null, BATCH_AT);
  db.prepare("INSERT INTO user_leads (user_id, company_id, status, updated_at) VALUES (?, ?, 'nao_contatado', ?)").run(Number(withLeads.lastInsertRowid), companyId, BATCH_AT);
  // Maria tem um lead na empresa importada pelo falso #1: o lead some junto
  // com a empresa, mas a Maria sobrevive.
  db.prepare("INSERT INTO user_leads (user_id, company_id, status, updated_at) VALUES (?, ?, 'nao_contatado', ?)").run(Number(real.lastInsertRowid), ownedCompanyId, BATCH_AT);

  const totalSeeded = countUsers();
  check("seed: 1.207 contas no banco (1.200 falsas + 7 reais)", totalSeeded === 1207, `total=${totalSeeded}`);
  check("seed: 1.202 candidatas AAAA de 2026-12-11 (1.200 falsas + pago + com-lead)", countFakeCandidates() === 1202, `candidatas=${countFakeCandidates()}`);

  // --- limpeza em pedaços: cada requisição apaga até 500 ---
  // 1.200 falsos em pedaços de 500 (500 + 500 + 200) e um 4º pedaço que só
  // encontra as 2 protegidas (pago e com-lead) e encerra a limpeza.
  const metaDone = () => db.prepare("SELECT value FROM meta WHERE key = 'fake_accounts_cleanup_2026_12_11'").get()?.value === "done";
  let requests = 0;
  while (!metaDone() && requests < 10) {
    const r = await req("GET", "/");
    if (r.status !== 200) throw new Error(`GET / respondeu ${r.status}`);
    requests++;
  }
  check("limpeza: zerou os falsos em até 10 requisições", metaDone(), `requisições=${requests}`);
  check("limpeza: precisou de 4 pedaços (500 + 500 + 200 + protegidas)", requests === 4, `requisições=${requests}`);
  check("limpeza: restam só as 2 candidatas protegidas (pago e com-lead)", countFakeCandidates() === 2, `candidatas=${countFakeCandidates()}`);
  check("limpeza: total final é 7 contas (as reais)", countUsers() === 7, `total=${countUsers()}`);
  const kept = (email) => db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  check("limpeza: Thayan sobreviveu", !!kept("thayanendriop@gmail.com"));
  check("limpeza: conta real de 2026-12-11 sobreviveu", !!kept("maria@exemplo.local"));
  check("limpeza: 3 contas antigas com nome AAAA sobreviveram", !!kept("antiga1@exemplo.local") && !!kept("antiga2@exemplo.local") && !!kept("antiga3@exemplo.local"));
  check("limpeza: conta com plano pago sobreviveu", !!kept("pago@exemplo.local"));
  check("limpeza: conta com lead sobreviveu (e o lead também)", !!kept("comlead@exemplo.local") && db.prepare("SELECT COUNT(*) AS n FROM user_leads WHERE user_id = ?").get(Number(kept("comlead@exemplo.local").id)).n === 1);
  check("limpeza: dependentes do falso #0 sumiram (sessão, template, log, settings, evolution, missão, feedback, equipe, envio, suporte, pedido)", [
    "SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM templates WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM search_log WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM account_settings WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM evolution WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM mission_grants WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM feedback_entries WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM team_members WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM send_log WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM support_messages WHERE user_id = ?",
    "SELECT COUNT(*) AS n FROM support_replies WHERE author_user_id = ?",
    "SELECT COUNT(*) AS n FROM payment_requests WHERE user_id = ?",
  ].every((sql) => db.prepare(sql).get(fkFake).n === 0));
  check("limpeza: empresa do catálogo sobreviveu (owner NULL, nunca é tocada)", !!db.prepare("SELECT id FROM companies WHERE id = ?").get(companyId));
  check("limpeza: empresa importada pelo falso sumiu com o lead da Maria nela", !db.prepare("SELECT id FROM companies WHERE id = ?").get(ownedCompanyId) && db.prepare("SELECT COUNT(*) AS n FROM user_leads WHERE company_id = ?").get(ownedCompanyId).n === 0);
  check("limpeza: marcador 'done' gravado em meta", metaDone());
  check("limpeza: sem falsa 'AAAA...' de 2026-12-11 no banco (só as 2 protegidas)", countFakeCandidates() === 2);

  // --- idempotência: mais requisições não apagam nada novo ---
  await req("GET", "/");
  await req("GET", "/");
  await req("GET", "/");
  check("idempotência: total continua 7 depois de 3 requisições", countUsers() === 7, `total=${countUsers()}`);

  // --- rate limit: 5 cadastros por IP por hora ---
  const IP_A = "203.0.113.1";
  const IP_B = "203.0.113.2";
  const register = (ip, i) =>
    req("POST", "/api/register", {
      body: { name: `Usuário Teste ${i}`, email: `teste${i}@${ip === IP_A ? "a" : "b"}.exemplo.local`, password: "Teste1234" },
      headers: { "X-Forwarded-For": ip },
    });
  let okCount = 0;
  for (let i = 1; i <= 5; i++) {
    const r = await register(IP_A, i);
    if (r.status === 200) okCount++;
  }
  check("rate limit: 5 cadastros do mesmo IP passam", okCount === 5, `ok=${okCount}`);
  const sixth = await register(IP_A, 6);
  check("rate limit: 6º cadastro do mesmo IP dá 429", sixth.status === 429, `status=${sixth.status}`);
  check("rate limit: mensagem do 429 em pt-BR", typeof sixth.json?.error === "string" && sixth.json.error.includes("Muitas tentativas"), `erro=${sixth.json?.error}`);
  const otherIp = await register(IP_B, 1);
  check("rate limit: IP diferente cadastra normalmente", otherIp.status === 200, `status=${otherIp.status}`);
  // Envelhece as tentativas do IP A para fora da janela de 1 h.
  db.prepare("UPDATE signup_attempts SET created_at = ? WHERE ip = ?").run(Date.now() - 2 * 60 * 60 * 1000, IP_A);
  const afterWindow = await register(IP_A, 7);
  check("rate limit: depois da janela de 1 h o IP cadastra de novo", afterWindow.status === 200, `status=${afterWindow.status}`);
  check("rate limit: tentativas velhas foram podadas na verificação", db.prepare("SELECT COUNT(*) AS n FROM signup_attempts WHERE ip = ? AND created_at < ?").get(IP_A, Date.now() - 60 * 60 * 1000).n === 0);

  check("contas finais: 7 reais + 7 de teste do rate limit = 14", countUsers() === 14, `total=${countUsers()}`);
  db.close();
} catch (e) {
  failures++;
  console.log(`FAIL  exceção no teste — ${e && e.message ? e.message : e}`);
  console.log(serverLog.slice(-3000));
} finally {
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 500));
  rmSync(DATA_DIR, { recursive: true, force: true });
}

failures += results.filter((r) => !r.ok).length;
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passaram.`);
process.exit(failures === 0 ? 0 : 1);
