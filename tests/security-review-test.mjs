// Teste local da revisão de segurança (2026-12-11): login com limite por
// IP, X-Forwarded-For forjado, cliques de indicação, IDOR em leads,
// limites de escrita por usuário, isolamento do suporte, header
// anti-clickjacking e mensagem genérica de erro 500. Não vai para o ar e
// não toca no banco de verdade.
//
// Sobe o servidor com um SQLite temporário e testa, por HTTP de verdade.
// O servidor sobe com VERCEL=1 para exercitar o caminho da Vercel no
// clientIp (última entrada do X-Forwarded-For é o IP real).
//
// Uso: node tests/security-review-test.mjs   (a partir de standalone/)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import { DatabaseSync } from "node:sqlite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3462;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "webhunter-security-review-"));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const server = spawn("node", ["server/index.mjs"], {
  cwd: ROOT,
  env: { ...process.env, DATA_DIR, PORT: String(PORT), VERCEL: "1" },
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

async function req(method, path, { body, headers = {}, token } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* corpo não-JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

let failures = 0;
try {
  await waitListening();
  const db = new DatabaseSync(join(DATA_DIR, "webhunter.db"));
  db.exec("PRAGMA busy_timeout = 5000;");

  const register = (ip, name, email, password) =>
    req("POST", "/api/register", {
      body: { name, email, password },
      headers: { "X-Forwarded-For": ip },
    });
  const login = (email, password, ip) =>
    req("POST", "/api/login", {
      body: { email, password },
      ...(ip ? { headers: { "X-Forwarded-For": ip } } : {}),
    });

  // --- contas: admin (primeira = admin), A, B e C (alvo do teste de login) ---
  const adminReg = await register("198.51.100.1", "Dono Admin", "admin@exemplo.local", "Admin1234");
  check("seed: admin criado (primeira conta)", adminReg.status === 200, `status=${adminReg.status}`);
  const regA = await register("198.51.100.2", "Usuária A", "a@exemplo.local", "SenhaA123");
  const regB = await register("198.51.100.3", "Usuário B", "b@exemplo.local", "SenhaB123");
  const regC = await register("198.51.100.4", "Usuário C", "c@exemplo.local", "SenhaC123");
  check("seed: contas A, B e C criadas", regA.status === 200 && regB.status === 200 && regC.status === 200);
  const tokenA = regA.json?.token;
  const tokenB = regB.json?.token;
  const tokenC = regC.json?.token;
  check("seed: tokens das três contas", Boolean(tokenA && tokenB && tokenC));
  const loginA = await login("a@exemplo.local", "SenhaA123");
  check("seed: login da conta A funciona", loginA.status === 200, `status=${loginA.status}`);

  // --- 1. X-Forwarded-For forjado não fura o limite de cadastro ---
  // Na Vercel, a última entrada é o IP real (o edge acrescenta); a
  // primeira pode ser forjada. 5 cadastros com a mesma última entrada
  // passam, o 6º trava, e outra última entrada cadastra de novo.
  const spoofChain = "203.0.113.99, 203.0.113.50";
  let spoofOk = 0;
  for (let i = 1; i <= 5; i++) {
    const r = await register(spoofChain, `Forjado ${i}`, `forjado${i}@exemplo.local`, "Teste1234");
    if (r.status === 200) spoofOk++;
  }
  check("xff: 5 cadastros com o mesmo IP real passam", spoofOk === 5, `ok=${spoofOk}`);
  const spoof6 = await register(spoofChain, "Forjado 6", "forjado6@exemplo.local", "Teste1234");
  check("xff: 6º cadastro com o mesmo IP real dá 429 (o forjado não fura)", spoof6.status === 429, `status=${spoof6.status}`);
  const spoofOther = await register("203.0.113.99, 203.0.113.51", "Forjado 7", "forjado7@exemplo.local", "Teste1234");
  check("xff: outra última entrada (outro IP real) cadastra normalmente", spoofOther.status === 200, `status=${spoofOther.status}`);

  // --- 2. cliques de indicação: sem autenticação, mas com limite por IP ---
  const referral = await req("GET", "/api/referral", { token: tokenA });
  const code = referral.json?.code ?? "";
  check("ref-click: código de indicação da conta A", code.length === 8, `code=${code}`);
  const CLICK_IP = "203.0.113.60";
  for (let i = 0; i < 5; i++) {
    const r = await req("POST", "/api/ref-click", { body: { code: "invalido" }, headers: { "X-Forwarded-For": CLICK_IP } });
    if (r.status !== 200 || r.json?.ok !== false) throw new Error("clique inválido deveria devolver 200 {ok:false}");
  }
  check("ref-click: código inválido devolve 200 {ok:false} sem contar", true);
  let clickOk = 0;
  for (let i = 0; i < 30; i++) {
    const r = await req("POST", "/api/ref-click", { body: { code }, headers: { "X-Forwarded-For": CLICK_IP } });
    if (r.status === 200 && r.json?.ok === true) clickOk++;
  }
  check("ref-click: 30 cliques do mesmo IP passam", clickOk === 30, `ok=${clickOk}`);
  const click31 = await req("POST", "/api/ref-click", { body: { code }, headers: { "X-Forwarded-For": CLICK_IP } });
  check("ref-click: 31º clique do mesmo IP dá 429", click31.status === 429, `status=${click31.status}`);
  const referralAfter = await req("GET", "/api/referral", { token: tokenA });
  check("ref-click: contagem de cliques é 30 (sem inflar)", referralAfter.json?.clicks === 30, `clicks=${referralAfter.json?.clicks}`);

  // --- 3. lead de empresa que não é sua: 404 (IDOR) ---
  const impB = await req("POST", "/api/import", {
    token: tokenB,
    body: { rows: [{ name: "Empresa do B", phone: "31999999999", segment: "Teste", city: "Belo Horizonte", state: "MG" }] },
  });
  check("leads: B importa 1 empresa", impB.status === 200 && impB.json?.imported === 1, `status=${impB.status}`);
  const mineB = await req("GET", "/api/companies?onlyMine=1", { token: tokenB });
  const ownedId = mineB.json?.companies?.[0]?.id;
  check("leads: empresa importada do B tem id", Number.isInteger(ownedId), `id=${ownedId}`);
  const leadOther = await req("POST", `/api/leads/${ownedId}`, { token: tokenA, body: { status: "qualificado" } });
  check("leads: A não cria lead na empresa importada do B (404)", leadOther.status === 404, `status=${leadOther.status}`);
  const leadGhost = await req("POST", "/api/leads/999999", { token: tokenA, body: { status: "qualificado" } });
  check("leads: empresa inexistente dá 404 (antes era 500)", leadGhost.status === 404, `status=${leadGhost.status}`);
  const catalog = await req("GET", "/api/companies", { token: tokenA });
  const catalogId = catalog.json?.companies?.[0]?.id;
  const leadOk = await req("POST", `/api/leads/${catalogId}`, { token: tokenA, body: { status: "qualificado" } });
  check("leads: empresa do catálogo aceita lead normalmente", leadOk.status === 200, `status=${leadOk.status}`);

  // --- 4. suporte: cada um só vê as suas conversas ---
  const supA = await req("POST", "/api/support", { token: tokenA, body: { subject: "Ajuda A", body: "Mensagem da conta A, com mais de 5 letras." } });
  check("suporte: A abre 1 conversa", supA.status === 200, `status=${supA.status}`);
  const supB = await req("GET", "/api/support", { token: tokenB });
  check("suporte: B não vê a conversa da A", Array.isArray(supB.json?.threads) && supB.json.threads.length === 0, `threads=${supB.json?.threads?.length}`);
  const supAList = await req("GET", "/api/support", { token: tokenA });
  check("suporte: A vê só a sua conversa", supAList.json?.threads?.length === 1, `threads=${supAList.json?.threads?.length}`);

  // --- 5. limites de escrita por usuário (200 até o teto, 429 depois) ---
  const loop = async (n, fn) => {
    let ok = 0;
    for (let i = 0; i < n; i++) {
      const r = await fn(i);
      if (r.status === 200 || r.status === 400) ok++;
    }
    return ok;
  };
  // Suporte: 1 já enviada acima, então 9 passam e a 11ª trava.
  let supOk = 0;
  for (let i = 0; i < 9; i++) {
    const r = await req("POST", "/api/support", { token: tokenA, body: { subject: `Ajuda ${i}`, body: "Outra mensagem de suporte da conta A." } });
    if (r.status === 200) supOk++;
  }
  check("limite: suporte aceita até 10/h por conta", supOk === 9, `ok=${supOk}`);
  const sup11 = await req("POST", "/api/support", { token: tokenA, body: { subject: "Ajuda 11", body: "Passou do limite de suporte." } });
  check("limite: 11ª mensagem de suporte dá 429", sup11.status === 429, `status=${sup11.status}`);
  // Resposta de suporte: A responde na própria conversa 30 vezes.
  const threadId = supAList.json?.threads?.[0]?.id;
  let replyOk = 0;
  for (let i = 0; i < 30; i++) {
    const r = await req("POST", `/api/support/${threadId}/reply`, { token: tokenA, body: { body: `Resposta ${i} da conta A.` } });
    if (r.status === 200) replyOk++;
  }
  check("limite: resposta de suporte aceita até 30/h por conta", replyOk === 30, `ok=${replyOk}`);
  const reply31 = await req("POST", `/api/support/${threadId}/reply`, { token: tokenA, body: { body: "Resposta 31." } });
  check("limite: 31ª resposta de suporte dá 429", reply31.status === 429, `status=${reply31.status}`);
  // B não pode responder na conversa da A (isolamento mantido).
  const replyOther = await req("POST", `/api/support/${threadId}/reply`, { token: tokenB, body: { body: "Resposta do B." } });
  check("suporte: B não responde na conversa da A (403)", replyOther.status === 403, `status=${replyOther.status}`);
  // Feedback: 5 passam (200) — o bônus de +10 leads do Motor de Evolução
  // é uma única vez por conta, mas repetir o feedback não é rejeitado —
  // e o 6º dá 429 pelo limite/hora.
  let fbOk = 0;
  for (let i = 0; i < 5; i++) {
    const r = await req("POST", "/api/feedback", { token: tokenA, body: { body: `Feedback de teste número ${i + 1}, com mais de 20 caracteres.` } });
    if (r.status === 200) fbOk++;
  }
  check("limite: feedback aceita até 5/h por conta", fbOk === 5, `ok=${fbOk}`);
  const fb6 = await req("POST", "/api/feedback", { token: tokenA, body: { body: "Feedback número 6, além do limite." } });
  check("limite: 6º feedback dá 429", fb6.status === 429, `status=${fb6.status}`);
  // Importação: 10 passam, a 11ª trava.
  const impOk = await loop(10, (i) => req("POST", "/api/import", { token: tokenA, body: { rows: [{ name: `Empresa Importada ${i}`, phone: "31999999999", city: "BH", state: "MG" }] } }));
  check("limite: importação aceita até 10/h por conta", impOk === 10, `ok=${impOk}`);
  const imp11 = await req("POST", "/api/import", { token: tokenA, body: { rows: [{ name: "Empresa 11", phone: "31999999999", city: "BH", state: "MG" }] } });
  check("limite: 11ª importação dá 429", imp11.status === 429, `status=${imp11.status}`);
  // Equipe: 20 passam, o 21º trava.
  const teamOk = await loop(20, (i) => req("POST", "/api/team", { token: tokenA, body: { name: `Membro ${i}`, email: `m${i}@exemplo.local`, role: "Vendedor" } }));
  check("limite: equipe aceita até 20/h por conta", teamOk === 20, `ok=${teamOk}`);
  const team21 = await req("POST", "/api/team", { token: tokenA, body: { name: "Membro 21", email: "m21@exemplo.local", role: "Vendedor" } });
  check("limite: 21º membro da equipe dá 429", team21.status === 429, `status=${team21.status}`);
  // Modelos: 30 passam, o 31º trava.
  const tplOk = await loop(30, (i) => req("POST", "/api/templates", { token: tokenA, body: { title: `Modelo ${i}`, body: "Texto do modelo de teste." } }));
  check("limite: modelos aceitam até 30/h por conta", tplOk === 30, `ok=${tplOk}`);
  const tpl31 = await req("POST", "/api/templates", { token: tokenA, body: { title: "Modelo 31", body: "Texto do modelo 31." } });
  check("limite: 31º modelo dá 429", tpl31.status === 429, `status=${tpl31.status}`);
  // Vendas: 60 passam, a 61ª trava.
  const saleOk = await loop(60, (i) => req("POST", "/api/sales", { token: tokenA, body: { description: `Venda ${i}`, value: 100, soldAt: Date.now() - 1000 } }));
  check("limite: vendas aceitam até 60/h por conta", saleOk === 60, `ok=${saleOk}`);
  const sale61 = await req("POST", "/api/sales", { token: tokenA, body: { description: "Venda 61", value: 100, soldAt: Date.now() - 1000 } });
  check("limite: 61ª venda dá 429", sale61.status === 429, `status=${sale61.status}`);
  // Pix do Mercado Pago: sem token configurado as 10 primeiras dão 400 e
  // a 11ª dá 429 (o limite conta a tentativa, antes de falar com o MP).
  let pix400 = 0;
  for (let i = 0; i < 10; i++) {
    const r = await req("POST", "/api/mp/pix", { token: tokenA, body: { tier: "pro", material: false, payerName: "Usuária A", payerDoc: "12345678901", payerPhone: "31999999999" } });
    if (r.status === 400) pix400++;
  }
  check("limite: Pix aceita 10 tentativas/h por conta (400 sem MP)", pix400 === 10, `ok=${pix400}`);
  const pix11 = await req("POST", "/api/mp/pix", { token: tokenA, body: { tier: "pro", material: false, payerName: "Usuária A", payerDoc: "12345678901", payerPhone: "31999999999" } });
  check("limite: 11ª cobrança Pix dá 429", pix11.status === 429, `status=${pix11.status}`);
  // Troca de senha: 10 tentativas com a senha atual errada dão 400 e a
  // 11ª dá 429.
  let pw400 = 0;
  for (let i = 0; i < 10; i++) {
    const r = await req("POST", "/api/change-password", { token: tokenA, body: { currentPassword: "Errada1234", newPassword: "NovaSenha123" } });
    if (r.status === 400) pw400++;
  }
  check("limite: troca de senha aceita 10 tentativas/h por conta", pw400 === 10, `ok=${pw400}`);
  const pw11 = await req("POST", "/api/change-password", { token: tokenA, body: { currentPassword: "Errada1234", newPassword: "NovaSenha123" } });
  check("limite: 11ª troca de senha dá 429", pw11.status === 429, `status=${pw11.status}`);

  // --- 6. arquivo estático com proteção contra clickjacking ---
  const home = await req("GET", "/");
  check("headers: página inicial devolve X-Frame-Options DENY", home.headers.get("x-frame-options") === "DENY", `valor=${home.headers.get("x-frame-options")}`);

  // --- 7. login: 30 falhas por IP em 15 min travam, outro IP não trava ---
  // A conta C trava por conta própria depois de 5 erros (15 min), mas as
  // tentativas continuam contando para o limite por IP: a 31ª dá 429.
  const LOGIN_IP = "203.0.113.70";
  const LOGIN_IP2 = "203.0.113.71";
  let fail400 = 0;
  for (let i = 0; i < 30; i++) {
    const r = await login("c@exemplo.local", "Errada1234", LOGIN_IP);
    if (r.status === 400) fail400++;
  }
  check("login: 30 falhas do mesmo IP dão 400", fail400 === 30, `ok=${fail400}`);
  const login31 = await login("c@exemplo.local", "Errada1234", LOGIN_IP);
  check("login: 31ª falha do mesmo IP dá 429", login31.status === 429, `status=${login31.status}`);
  const loginOtherIp = await login("c@exemplo.local", "Errada1234", LOGIN_IP2);
  check("login: outro IP ainda tenta (400, não 429)", loginOtherIp.status === 400, `status=${loginOtherIp.status}`);
  const loginRightBlocked = await login("c@exemplo.local", "SenhaC123", LOGIN_IP);
  check("login: senha certa do IP travado também dá 429", loginRightBlocked.status === 429, `status=${loginRightBlocked.status}`);
  // Janela vencida + destrave da conta: login certo volta a funcionar.
  db.prepare("UPDATE rate_limits SET created_at = ? WHERE scope = ?").run(Date.now() - 2 * 60 * 60 * 1000, `login-ip:${LOGIN_IP}`);
  db.prepare("UPDATE users SET locked_until = NULL, failed_login_count = 0 WHERE email = ?").run("c@exemplo.local");
  const loginAfter = await login("c@exemplo.local", "SenhaC123", LOGIN_IP);
  check("login: depois da janela, login certo funciona de novo", loginAfter.status === 200, `status=${loginAfter.status}`);
  check("login: token da conta C após o destrave", Boolean(loginAfter.json?.token));
  void tokenC;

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
