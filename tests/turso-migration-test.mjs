// Teste local da migração para o Turso (libSQL) + paginação do catálogo.
// Não vai para o ar e não toca no banco de verdade.
//
// Sobe o servidor com um banco Turso LOCAL (file:, o mesmo código do
// libSQL remoto, sem rede) e testa, por HTTP de verdade:
//  1. o backend é o Turso (log de abertura) e o seed do catálogo carrega
//     8.469 empresas, 85 segmentos e 277 cidades;
//  2. login/cadastro funcionam e a primeira conta nasce administradora;
//  3. a busca paginada encontra 10 barbearias em Belo Horizonte e a cota
//     do teste grátis conta só celular;
//  4. GET /api/companies devolve 50 linhas por vez (nunca o catálogo
//     inteiro), com total/páginas, e a página 2 não repete a página 1;
//  5. os filtros do dashboard continuam com as listas completas (85
//     segmentos, 277 cidades);
//  6. Meus leads/CRM: só revelados em onlyDiscovered, revelados OU
//     importados em onlyLeads; REVERSÃO TEMPORÁRIA (2026-12-12): o número
//     aparece no teste grátis (phone com o número real) e para o admin;
//  7. REVERSÃO TEMPORÁRIA (2026-12-12): o teste grátis manda até 10
//     mensagens (a 1ª passa e o dashboard conta, a 11ª dá 403
//     trial_messages_used);
//  8. no teste grátis a missão "Monte uma lista utilizável" completa 10/10
//     mas NÃO dá lead extra (o teste é 10 cravado, decisão 2026-12-13), o
//     feedback não dá +10 e a 2ª busca volta vazia; no plano pago o Motor
//     continua dando +1 da missão e +10 do feedback;
//  9. o rate limit de cadastro (5/hora por IP) funciona no Turso.
//
// Uso: node tests/turso-migration-test.mjs   (a partir de standalone/)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3463;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "webhunter-turso-mig-"));
const TURSO_FILE = join(DATA_DIR, "turso.db");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const server = spawn("node", ["server/index.mjs"], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_DIR,
    PORT: String(PORT),
    TURSO_DATABASE_URL: `file:${TURSO_FILE}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d; });
server.stderr.on("data", (d) => { serverLog += d; });

async function waitListening(timeoutMs = 180000) {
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

async function req(method, path, { body, token, headers = {} } = {}) {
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
  return { status: res.status, json, text };
}

const register = (name, email) =>
  req("POST", "/api/register", { body: { name, email, password: "Teste1234" } });

let failures = 0;
try {
  await waitListening();
  check("turso: servidor abriu no modo Turso", serverLog.includes("Turso (TURSO_DATABASE_URL)"), serverLog.split("\n")[0] ?? "");

  // --- 1. cadastro/login; a primeira conta é a do admin ---
  const regA = await register("Admin Teste", "admin@exemplo.local");
  check("cadastro: primeira conta cria com token", regA.status === 200 && !!regA.json?.token, `status=${regA.status}`);
  const tokenA = regA.json?.token;
  const meA = await req("GET", "/api/me", { token: tokenA });
  check("cadastro: primeira conta nasce administradora", meA.json?.user?.isAdmin === true, `isAdmin=${meA.json?.user?.isAdmin}`);

  // --- 2. seed do catálogo + listas completas no dashboard ---
  const dashA = await req("GET", "/api/dashboard", { token: tokenA });
  check("seed: catálogo com 8.469 empresas", dashA.json?.total === 8469, `total=${dashA.json?.total}`);
  check("seed: 85 segmentos no dashboard", Array.isArray(dashA.json?.segments) && dashA.json.segments.length === 85, `segmentos=${dashA.json?.segments?.length}`);
  check("seed: Pet Shop é o 2º segmento", dashA.json?.segments?.[1]?.name === "Pet Shop", `segundo=${dashA.json?.segments?.[1]?.name}`);
  check("seed: 277 cidades no dashboard", Array.isArray(dashA.json?.cities) && dashA.json.cities.length === 277, `cidades=${dashA.json?.cities?.length}`);
  check("seed: 8.469 empresas reais (sem importadas)", dashA.json?.realCount === 8469, `real=${dashA.json?.realCount}`);

  const regB = await register("Usuário Teste", "usuario@exemplo.local");
  check("cadastro: segunda conta cria com token", regB.status === 200 && !!regB.json?.token, `status=${regB.status}`);
  const tokenB = regB.json?.token;
  const loginB = await req("POST", "/api/login", { body: { email: "usuario@exemplo.local", password: "Teste1234" } });
  check("login: conta de teste entra com a senha", loginB.status === 200 && !!loginB.json?.token, `status=${loginB.status}`);

  // --- 3. prévia + busca paginada (Barbearia, Belo Horizonte/MG) ---
  const preview = await req("POST", "/api/search-preview", {
    token: tokenB,
    body: { city: "Belo Horizonte", state: "MG", segments: ["Barbearia"] },
  });
  check("prévia: acha barbearias em BH", preview.status === 200 && preview.json?.matching >= 10, `matching=${preview.json?.matching}`);
  check("prévia: 10 para encontrar, 0 já salvos", preview.json?.wouldFind === 10 && preview.json?.alreadySaved === 0, `wouldFind=${preview.json?.wouldFind} alreadySaved=${preview.json?.alreadySaved}`);

  const search = await req("POST", "/api/search", {
    token: tokenB,
    body: { city: "Belo Horizonte", state: "MG", segments: ["Barbearia"] },
  });
  check("busca: encontra 10 leads", search.status === 200 && search.json?.found?.length === 10, `found=${search.json?.found?.length}`);
  check("busca: todos com celular e sem site/site fraco", (search.json?.found ?? []).every((c) => c.phoneKind === "mobile" && (c.siteStatus === "sem site" || c.siteStatus === "site fraco")));
  check("busca: totalDiscovered soma só celular (10)", search.json?.totalDiscovered === 10, `totalDiscovered=${search.json?.totalDiscovered}`);
  check("busca: não estourou a cota do teste", search.json?.cappedByTrial === false, `cappedByTrial=${search.json?.cappedByTrial}`);

  // --- 4. paginação: nunca o catálogo inteiro ---
  const bare = await req("GET", "/api/companies", { token: tokenB });
  check("paginação: chamada sem filtro devolve 50 linhas", bare.json?.companies?.length === 50, `linhas=${bare.json?.companies?.length}`);
  check("paginação: total é 8.469 e há 170 páginas", bare.json?.total === 8469 && bare.json?.pages === 170, `total=${bare.json?.total} pages=${bare.json?.pages}`);
  const p1 = await req("GET", "/api/companies?onlyDiscovered=1&limit=5&page=1", { token: tokenB });
  const p2 = await req("GET", "/api/companies?onlyDiscovered=1&limit=5&page=2", { token: tokenB });
  const ids1 = new Set((p1.json?.companies ?? []).map((c) => c.id));
  const ids2 = (p2.json?.companies ?? []).map((c) => c.id);
  check("paginação: Meus leads tem 10 no total, 2 páginas de 5", p1.json?.total === 10 && p1.json?.pages === 2 && p2.json?.companies?.length === 5, `total=${p1.json?.total} pages=${p1.json?.pages}`);
  check("paginação: página 2 não repete a página 1", ids2.every((id) => !ids1.has(id)) && ids2.length === 5);

  // --- 5. ordenação no servidor ---
  const byName = await req("GET", "/api/companies?onlyDiscovered=1&sort=nome&limit=500", { token: tokenB });
  const names = (byName.json?.companies ?? []).map((c) => c.name);
  const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
  check("ordenação: Nome A-Z vem ordenado do servidor", names.length === 10 && names.every((n, i) => n === sortedNames[i]), `nomes=${names.slice(0, 3).join(" | ")}`);

  // --- 6. número visível no teste (reversão temporária) e no admin ---
  const mineB = await req("GET", "/api/companies?onlyDiscovered=1&limit=500", { token: tokenB });
  check("teste grátis: número aparece (phone com o número, phoneKind mobile)", (mineB.json?.companies ?? []).length === 10 && (mineB.json?.companies ?? []).every((c) => typeof c.phone === "string" && c.phone.length > 0 && c.phoneKind === "mobile"));
  const searchA = await req("POST", "/api/search", {
    token: tokenA,
    body: { city: "Belo Horizonte", state: "MG", segments: ["Barbearia"] },
  });
  check("admin: busca encontra 10 (sem teto)", searchA.json?.found?.length === 10, `found=${searchA.json?.found?.length}`);
  const mineA = await req("GET", "/api/companies?onlyDiscovered=1&limit=500", { token: tokenA });
  check("admin: número aparece na resposta", (mineA.json?.companies ?? []).length === 10 && (mineA.json?.companies ?? []).every((c) => typeof c.phone === "string" && c.phone.length > 0));

  // --- 7. envio no teste grátis: 10 mensagens, a 11ª bloqueia ---
  // REVERSÃO TEMPORÁRIA (2026-12-12): o teste manda até 10 mensagens.
  const leadIds = mineB.json.companies.map((c) => c.id);
  const send1 = await req("POST", "/api/send", { token: tokenB, body: { companyId: leadIds[0], message: "Oi, tudo bem? Vi que vocês ainda não têm site." } });
  check("teste grátis: 1º envio passa (200 + waUrl)", send1.status === 200 && typeof send1.json?.waUrl === "string" && send1.json.waUrl.startsWith("https://wa.me/"), `status=${send1.status}`);
  const dashAfter1 = await req("GET", "/api/dashboard", { token: tokenB });
  check("teste grátis: depois de 1 envio, restam 9 mensagens e canSend true", dashAfter1.json?.messagesRemaining === 9 && dashAfter1.json?.canSend === true, `messagesRemaining=${dashAfter1.json?.messagesRemaining} canSend=${dashAfter1.json?.canSend}`);
  let extraOk = 0;
  for (let i = 1; i < 10; i++) {
    const r = await req("POST", "/api/send", { token: tokenB, body: { companyId: leadIds[i], message: "Oi, tudo bem? Vi que vocês ainda não têm site." } });
    if (r.status === 200) extraOk++;
  }
  check("teste grátis: envios 2 a 10 passam", extraOk === 9, `ok=${extraOk}`);
  const send11 = await req("POST", "/api/send", { token: tokenB, body: { companyId: leadIds[0], message: "Oi, de novo." } });
  check("teste grátis: 11º envio dá 403 trial_messages_used", send11.status === 403 && send11.json?.code === "trial_messages_used", `status=${send11.status} code=${send11.json?.code}`);

  // --- 8. importada aparece no CRM, não em Meus leads ---
  const imp = await req("POST", "/api/import", {
    token: tokenB,
    body: { rows: [{ name: "Empresa Importada Teste", phone: "31999999999", segment: "Teste", city: "Cidade Teste", state: "TT" }] },
  });
  check("importação: 1 empresa importada", imp.status === 200 && imp.json?.imported === 1, `status=${imp.status} imported=${imp.json?.imported}`);
  const crmB = await req("GET", "/api/companies?onlyLeads=1&limit=500", { token: tokenB });
  const crmNames = (crmB.json?.companies ?? []).map((c) => c.name);
  check("CRM: 11 leads (10 revelados + 1 importado)", crmB.json?.total === 11 && crmNames.includes("Empresa Importada Teste"), `total=${crmB.json?.total}`);
  const mineB2 = await req("GET", "/api/companies?onlyDiscovered=1&limit=500", { token: tokenB });
  check("Meus leads: importada sem revelar não aparece", mineB2.json?.total === 10 && !(mineB2.json?.companies ?? []).some((c) => c.name === "Empresa Importada Teste"));

  // --- 9. Motor de Evolução no teste grátis: 10 leads cravado, sem extra ---
  // (decisão 2026-12-13: a missão "lista" completa 10/10, mas não concede
  // créditos nem lead extra no teste; o feedback também não dá +10; a 2ª
  // busca volta vazia.)
  const evo = await req("GET", "/api/evolution", { token: tokenB });
  const lista = (evo.json?.missions ?? []).find((m) => m.id === "lista");
  check("evolução: missão 'lista' com 10/10 depois da busca", lista?.progress === 10 && lista?.done === true, `progress=${lista?.progress} done=${lista?.done}`);
  check("evolução: teste grátis não ganha lead extra da missão", evo.json?.extraLeads === 0 && evo.json?.credits === 0, `extraLeads=${evo.json?.extraLeads} credits=${evo.json?.credits}`);
  check("evolução: Motor travado no teste grátis", evo.json?.locked === true, `locked=${evo.json?.locked}`);
  const fbTrial = await req("POST", "/api/feedback", { token: tokenB, body: { body: "Gostei do app, achei os leads bons de verdade." } });
  check("evolução: feedback no teste é aceito (200)", fbTrial.status === 200, `status=${fbTrial.status}`);
  const evoAfterFb = await req("GET", "/api/evolution", { token: tokenB });
  check("evolução: feedback não dá +10 leads no teste grátis", evoAfterFb.json?.extraLeads === 0 && evoAfterFb.json?.feedbackBonusGranted === false, `extraLeads=${evoAfterFb.json?.extraLeads} bonus=${evoAfterFb.json?.feedbackBonusGranted}`);
  // Segunda busca no teste: a cota acabou (10/10) e não há extras — a
  // busca volta vazia, sem revelar mais nenhum número.
  const search2 = await req("POST", "/api/search", { token: tokenB, body: { city: "São Paulo", state: "SP", segments: ["Pizzaria"] } });
  check("teste grátis: 2ª busca depois dos 10 não revela nada", search2.status === 200 && search2.json?.found?.length === 0 && search2.json?.cappedByTrial === true, `status=${search2.status} found=${search2.json?.found?.length} capped=${search2.json?.cappedByTrial}`);
  const preview2 = await req("POST", "/api/search-preview", { token: tokenB, body: { city: "São Paulo", state: "SP", segments: ["Pizzaria"] } });
  check("teste grátis: prévia depois dos 10 acha 0 para encontrar", preview2.status === 200 && preview2.json?.wouldFind === 0, `wouldFind=${preview2.json?.wouldFind}`);
  const dashB2 = await req("GET", "/api/dashboard", { token: tokenB });
  check("dashboard: teste grátis mostra 0 leads extras", dashB2.json?.extraLeads === 0, `extraLeads=${dashB2.json?.extraLeads}`);

  // --- 10. Motor de Evolução no plano pago continua funcionando ---
  const regC = await register("Usuário Pago", "pago@exemplo.local");
  check("plano pago: terceira conta cria com token", regC.status === 200 && !!regC.json?.token, `status=${regC.status}`);
  const tokenC = regC.json?.token;
  const meC = await req("GET", "/api/me", { token: tokenC });
  // Liberação manual do Pro pelo admin, como no painel.
  const actC = await req("POST", `/api/admin/users/${meC.json?.user?.id}/activate`, { token: tokenA, body: { tier: "pro" } });
  check("plano pago: admin libera o Pro", actC.status === 200, `status=${actC.status}`);
  const searchC = await req("POST", "/api/search", { token: tokenC, body: { city: "Belo Horizonte", state: "MG", segments: ["Barbearia"] } });
  check("plano pago: busca encontra 10 leads", searchC.status === 200 && searchC.json?.found?.length === 10, `found=${searchC.json?.found?.length}`);
  const evoC = await req("GET", "/api/evolution", { token: tokenC });
  check("plano pago: missão 'lista' virou 1 lead extra", evoC.json?.extraLeads === 1 && evoC.json?.locked !== true, `extraLeads=${evoC.json?.extraLeads} locked=${evoC.json?.locked}`);
  const fbC = await req("POST", "/api/feedback", { token: tokenC, body: { body: "Muito bom, achei 10 barbearias sem site em BH." } });
  check("plano pago: feedback aceito (200)", fbC.status === 200, `status=${fbC.status}`);
  const evoC2 = await req("GET", "/api/evolution", { token: tokenC });
  check("plano pago: feedback dá +10 leads (total 11 extras)", evoC2.json?.extraLeads === 11, `extraLeads=${evoC2.json?.extraLeads}`);
  const dashC = await req("GET", "/api/dashboard", { token: tokenC });
  check("plano pago: dashboard mostra os 11 extras", dashC.json?.extraLeads === 11, `extraLeads=${dashC.json?.extraLeads}`);

  // --- 11. rate limit de cadastro funciona no Turso ---
  const IP_D = "203.0.113.9";
  let okCount = 0;
  for (let i = 1; i <= 5; i++) {
    const r = await req("POST", "/api/register", {
      body: { name: `Rate Teste ${i}`, email: `rate${i}@exemplo.local`, password: "Teste1234" },
      headers: { "X-Forwarded-For": IP_D },
    });
    if (r.status === 200) okCount++;
  }
  check("rate limit: 5 cadastros do mesmo IP passam", okCount === 5, `ok=${okCount}`);
  const sixth = await req("POST", "/api/register", {
    body: { name: "Rate Teste 6", email: "rate6@exemplo.local", password: "Teste1234" },
    headers: { "X-Forwarded-For": IP_D },
  });
  check("rate limit: 6º cadastro do mesmo IP dá 429", sixth.status === 429, `status=${sixth.status}`);

  // --- 12. dashboard do teste grátis depois da busca e dos 10 envios ---
  const dashB = await req("GET", "/api/dashboard", { token: tokenB });
  check("dashboard: teste usou 10/10 leads", dashB.json?.leadsUsed === 10 && dashB.json?.leadsRemaining === 0, `used=${dashB.json?.leadsUsed} remaining=${dashB.json?.leadsRemaining}`);
  check("dashboard: 10 leads descobertos", dashB.json?.discoveredCount === 10, `discovered=${dashB.json?.discoveredCount}`);
  check("dashboard: 10 mensagens enviadas no teste", dashB.json?.sentTotal === 10, `sentTotal=${dashB.json?.sentTotal}`);
  check("dashboard: depois das 10 mensagens, canSend false e messagesRemaining 0", dashB.json?.canSend === false && dashB.json?.messagesRemaining === 0, `canSend=${dashB.json?.canSend} messagesRemaining=${dashB.json?.messagesRemaining}`);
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
