// WebHunter — o aplicativo do servidor da versão "site de verdade".
// Este arquivo concentra todas as rotas e regras; quem chama é:
//   - server/index.mjs  → servidor comum (computador, Render, Railway, Docker)
//   - api/index.js      → função serverless da Vercel
// Nos dois casos a função exportada é a mesma: handleRequest(req, res).
// Configuração por variáveis de ambiente (veja .env.example e GUIA-PUBLICACAO.md):
//   PUBLIC_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, DATABASE_URL, DATA_DIR
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { all, get, run, ensureDb, usingPostgres, usingTurso, cleanupFakeAccounts } from "./db.mjs";
import { SITE_PROMPTS } from "./prompts-data.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, "..", "public");
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
// Trava por IP do login: 30 tentativas com falha por IP em 15 min.
const LOGIN_IP_MAX_FAILURES = 30;
const LOGIN_IP_WINDOW_MS = 15 * 60 * 1000;
// Teste grátis mínimo (João, 2027-01-02): só 1 lead e 1 mensagem.
// Número visível só nesse 1 lead; cota cravada no servidor, sem extras
// do Motor/indicação no teste.
const TRIAL_LEADS = 1;
const TRIAL_MESSAGES = 1;
const PLAN_TOTAL_CENTS = { start: 1000, pro: 1900, ultra: 3490, mega: 5990, master: 9990 };
const MATERIAL_CENTS = 1000;

// Planos pagos (5): Start R$ 10,00 = 50 empresas/mês (plano mais barato,
// pedido de João em 2026-12-28), Pro R$ 19,00 = 150, Ultra R$ 34,90 = 400,
// Mega R$ 59,90 = 800, Master R$ 99,90 = 1.200. Valem 30 dias.
// Dentro da validade, o limite é de empresas com WhatsApp reveladas no
// período do plano, e cada envio conta 1 no limite de 200 envios por dia,
// igual para todos os planos. Vencidos os 30 dias, a conta volta ao
// comportamento do teste grátis. No teste grátis não há envios: mandar
// mensagem exige plano pago ativo.
const PLAN_DAYS = 30;
const PLAN_MS = PLAN_DAYS * 24 * 60 * 60 * 1000;
const PLAN_TIERS = ["start", "pro", "ultra", "mega", "master"];
const PLAN_NAMES = { start: "Start", pro: "Pro", ultra: "Ultra", mega: "Mega", master: "Master" };
const PLAN_NEXT = { start: "Pro", pro: "Ultra", ultra: "Mega", mega: "Master", master: null };
const PLAN_COMPANIES_PER_PERIOD = { start: 50, pro: 150, ultra: 400, mega: 800, master: 1200 };
const PLAN_SENDS_PER_DAY = 200;

function planNameOf(tier) {
  return PLAN_NAMES[tier] ?? "Pro";
}

function validTier(t) {
  return PLAN_TIERS.includes(t) ? t : "pro";
}

// Mensagem de teto do plano: "Você usou as 150 empresas do seu plano Pro.
// Renove ou suba para o Ultra." No Master (não há plano acima) a saída é
// só a renovação.
function planLimitMessage(info) {
  const next = PLAN_NEXT[info.tier];
  return `Você usou as ${info.companiesPerPeriod} empresas do seu plano ${planNameOf(info.tier)}. ${next ? `Renove ou suba para o ${next}.` : "Renove para continuar buscando."}`;
}

const DEFAULT_TEMPLATES = [
  {
    title: "Primeiro contato (recomendado)",
    body: "Olá, tudo bem?\n\nEncontrei a {empresa} no Google Maps procurando por {ramo} em {cidade} e reparei que vocês ainda não têm um site. Hoje muita gente procura no Google antes de chamar, e quem não tem site acaba perdendo cliente para a concorrência.\n\nEu crio sites para {ramo} e consigo montar uma prévia gratuita de como ficaria o site de vocês, sem compromisso. Quer que eu monte e te mande para você ver?",
  },
  {
    title: "Primeiro contato (curto)",
    body: "Olá, tudo bem? Eu crio sites para {ramo}. Vi a {empresa} no Google Maps e notei que vocês ainda não têm site. Quer que eu te mostre rapidinho como ficaria um site de vocês?",
  },
  {
    title: "Primeiro contato (cliente indo para a concorrência)",
    body: "Olá, tudo bem?\n\nQuando alguém procura {ramo} em {cidade} no Google, a {empresa} não aparece porque ainda não tem site. Quem aparece é a concorrência, e é para ela que o cliente liga.\n\nEu trabalho com criação de sites e posso resolver isso para vocês em poucos dias. Quer que eu te mostre uma ideia de como ficaria?",
  },
  {
    title: "Proposta completa (com o argumento do nicho)",
    body: "Olá, tudo bem?\n\nSou especialista em sites para {ramo} e encontrei a {empresa} aqui em {cidade}. Um site bem feito ajuda vocês a aparecer no Google, passar mais confiança e receber pedidos direto no WhatsApp, com botão de chamar em todas as páginas.\n\nConsigo entregar o site completo, com serviços, fotos, avaliações e endereço, em poucos dias. Se quiser, monto uma prévia gratuita com o nome e as cores de vocês para você aprovar antes de fechar. Posso montar?",
  },
  {
    title: "Retorno rápido",
    body: "Oi, tudo bem? Passei aqui só pra saber se você conseguiu pensar na ideia do site da {empresa}. Consigo deixar tudo pronto em poucos dias e o cliente já acha vocês no Google e chama direto no WhatsApp. Quer que eu te mande um exemplo?",
  },
];

// ---------- segurança: senha e sessão (mesmas regras do WebHunter) ----------

const SCRYPT_STRONG = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64, SCRYPT_STRONG).toString("hex");
  return `v2:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = String(stored).split(":");
  let salt, hash, strong = false;
  if (parts.length === 3 && parts[0] === "v2") {
    salt = parts[1]; hash = parts[2]; strong = true;
  } else if (parts.length === 2) {
    salt = parts[0]; hash = parts[1];
  }
  if (!salt || !hash) return false;
  const candidate = strong
    ? scryptSync(password, salt, 64, SCRYPT_STRONG)
    : scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// Hash de uma senha que não é de ninguém: quando o e-mail não existe, o login
// confere a senha contra ele mesmo assim, para a resposta demorar o mesmo
// tempo e não revelar se a conta existe.
const DUMMY_PASSWORD_HASH =
  "b18056882256b9fa5c3bb3920a85e8ee:fe2563bf89d9bf5ee875c1616abeb3ff6b553c95e55af6baa445e99a338ed0c46caf401e46639776fff8c596144296fcac75c828be49d03166da5a34c5082d12";

const COMMON_PASSWORDS = new Set([
  "12345678", "123456789", "1234567890", "senha123", "senha1234", "password", "password1",
  "qwerty123", "11111111", "00000000", "abc12345", "brasil123", "futebol1", "mudar123",
  "admin123", "webhunter", "webhunter1",
]);

function assertStrongPassword(password, email, name) {
  if (!/[A-Za-zÀ-ÿ]/.test(password) || !/\d/.test(password)) {
    throw httpError(400, "A senha precisa ter letras e números.");
  }
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) {
    throw httpError(400, "Essa senha é muito comum e fácil de adivinhar. Escolha outra.");
  }
  const emailPrefix = (email.toLowerCase().split("@")[0] ?? "");
  if (emailPrefix.length >= 3 && lower === emailPrefix) {
    throw httpError(400, "A senha não pode ser igual ao seu e-mail.");
  }
  const firstName = (name.trim().toLowerCase().split(/\s+/)[0] ?? "");
  if (firstName.length >= 3 && lower === firstName) {
    throw httpError(400, "A senha não pode ser o seu nome.");
  }
}

const sha256Hex = (input) => createHash("sha256").update(input).digest("hex");

async function createSession(userId) {
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  // No banco fica só o SHA-256 do token: vazamento do banco não entrega sessões.
  await run(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    [sha256Hex(token), userId, now, now + SESSION_TTL_MS],
  );
  return token;
}

async function userByToken(token) {
  if (!token) return null;
  const tokenHash = sha256Hex(token);
  const row = await get(
    `SELECT u.*, s.expires_at AS session_expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    [tokenHash],
  );
  if (!row) return null;
  if (!row.session_expires_at || row.session_expires_at <= Date.now()) {
    await run("DELETE FROM sessions WHERE token_hash = ?", [tokenHash]);
    return null;
  }
  return row;
}

async function requireUser(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const user = await userByToken(token);
  // O código "session_expired" é o único 401 que significa sessão inválida:
  // o app só desloga nesse caso, e nunca por um 401 de outro motivo.
  if (!user) throw httpError(401, "Sessão expirada. Entre de novo na sua conta.", "session_expired");
  return { user, token };
}

async function requireAdmin(req) {
  const ctx = await requireUser(req);
  if (ctx.user.is_admin !== 1) throw httpError(403, "Área restrita ao administrador do WebHunter.");
  return ctx;
}

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

// ---------- plano da conta (validade e limites do dia) ----------

function planInfoOf(user) {
  const tier = PLAN_TIERS.includes(user.plan_tier) ? user.plan_tier : null;
  if (user.plan !== "active") {
    return { active: false, expired: false, tier, expiresAt: null, periodStart: null, companiesPerPeriod: 0, sendsPerDay: 0 };
  }
  // Contas liberadas antes desta regra não têm plan_expires_at gravado: a
  // validade é calculada da data de liberação + 30 dias.
  const expiresAt =
    user.plan_expires_at ??
    (user.plan_activated_at ? user.plan_activated_at + PLAN_MS : null);
  const expired = expiresAt !== null && expiresAt <= Date.now();
  const effectiveTier = tier ?? "pro";
  // Início do período da cota mensal: a liberação do plano. Sem data de
  // liberação, volta 30 dias a partir do vencimento.
  const periodStart =
    user.plan_activated_at ?? (expiresAt !== null ? expiresAt - PLAN_MS : null);
  return {
    active: !expired,
    expired,
    tier: effectiveTier,
    expiresAt,
    periodStart,
    companiesPerPeriod: expired ? 0 : PLAN_COMPANIES_PER_PERIOD[effectiveTier],
    sendsPerDay: expired ? 0 : PLAN_SENDS_PER_DAY,
  };
}

// Plano pago ativo/admin vê números. No teste, só o 1º lead revelado
// (ver trialVisibleCompanyId) e empresas do próprio usuário.
function canSeePhone(user) {
  return planInfoOf(user).active || user.is_admin === 1;
}

// Empresa do único lead do teste: primeiro lead com celular revelado.
// Contas antigas que revelaram vários no teste de 10 passam a ver o
// número só desse primeiro; os demais ficam escondidos no servidor.
async function trialVisibleCompanyId(user) {
  if (canSeePhone(user)) return null;
  const row = await get(
    `SELECT ul.company_id AS id FROM user_leads ul
     LEFT JOIN companies c ON c.id = ul.company_id
     WHERE ul.user_id = ? AND ul.discovered_at IS NOT NULL
     AND ${phoneKindSql(effectiveDigitsSql())} = 'mobile'
     ORDER BY ul.discovered_at ASC, ul.id ASC LIMIT 1`,
    [user.id],
  );
  return row ? Number(row.id) : null;
}

async function phoneVisibility(user) {
  if (canSeePhone(user)) return () => true;
  const visibleId = await trialVisibleCompanyId(user);
  return (company) => company.owner_user_id === user.id || (visibleId !== null && Number(company.id) === visibleId);
}

// Quantos envios o usuário já fez no total (toda a vida da conta): a cota
// de mensagem do teste grátis conta aqui, no servidor, nunca no cliente.
async function trialSendsCount(userId) {
  const row = await get("SELECT COUNT(*) AS n FROM send_log WHERE user_id = ?", [userId]);
  return Number(row?.n ?? 0);
}

function isSameLocalDay(ms, ref) {
  const d = new Date(ms);
  return (
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
  );
}

async function searchesTodayCount(userId) {
  const rows = await all("SELECT created_at FROM search_log WHERE user_id = ?", [userId]);
  const now = new Date();
  return rows.filter((r) => isSameLocalDay(r.created_at, now)).length;
}

async function sendsTodayCount(userId) {
  const rows = await all("SELECT created_at FROM send_log WHERE user_id = ?", [userId]);
  const now = new Date();
  return rows.filter((r) => isSameLocalDay(r.created_at, now)).length;
}

// ---------- helpers de domínio ----------

function normalizePhone(raw) {
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55")) return digits;
  return null;
}

// Celular brasileiro: DDD + 9 dígitos começando com 9 (provável WhatsApp).
// Fixo: DDD + 8 dígitos. Sem telefone: null.
function phoneKindOf(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  const local = digits.startsWith("55") ? digits.slice(2) : digits;
  if (local.length === 11 && local.charAt(2) === "9") return "mobile";
  if (local.length === 10) return "landline";
  return null;
}

// Normalização de segmento: caixa, acento e espaço não mudam o segmento
// ("Auto peças" e "Autopeças" são o mesmo; "Móveis Planejados" e "Móveis
// planejados" também). Serve para juntar a lista de segmentos e para
// comparar o segmento pedido na busca com o do catálogo.
function normalizeSegmentKey(name) {
  return String(name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function canonicalSegment(name, segMap) {
  if (!segMap) return name;
  return segMap.get(normalizeSegmentKey(name)) ?? name;
}

// ---------- motor de evolução: missões, créditos e leads extras ----------
// O usuário completa missões do dia a dia e ganha créditos; cada 3
// créditos viram 1 lead extra, que soma à cota do PLANO PAGO sem furar as
// outras regras. Teto de 9 créditos por dia e 20 por mês. Missões:
// "lista" (revelar 10 empresas com celular num dia, +3) e "funil" (5
// mudanças de etapa ou leads adicionados num dia, +6).
// TESTE GRÁTIS: 1 lead cravado (decisão do João, 2026-12-13) — conta em
// teste grátis NÃO ganha nem usa leads extras do Motor (nem das missões,
// nem do bônus de feedback). A trava é no servidor, em três lugares:
// checkMissions não concede nem converte, a busca/prévia contam extra = 0
// e o dashboard devolve extraLeads = 0. O que já estiver gravado na linha
// de evolução da conta continua lá, mas não vale no teste — só passa a
// valer se a conta assinar um plano.
const EVOLUTION_DAY_CREDITS_LIMIT = 9;
const EVOLUTION_MONTH_CREDITS_LIMIT = 20;
const EVOLUTION_CREDITS_PER_EXTRA_LEAD = 3;
const FEEDBACK_BONUS_LEADS = 10;
const FEEDBACK_BONUS_MIN_CHARS = 20;
const EVOLUTION_MISSIONS = [
  { id: "lista", title: "Monte uma lista utilizável", hint: "Revele 10 empresas com celular em um dia", target: 10, reward: 3 },
  { id: "funil", title: "Mantenha o funil vivo", hint: "5 mudanças de etapa no CRM ou leads adicionados em um dia", target: 5, reward: 6 },
];

function localDayKey(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function localMonthKey(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

async function getEvolution(userId) {
  let row = await get("SELECT * FROM evolution WHERE user_id = ?", [userId]);
  if (!row) {
    await run("INSERT INTO evolution (user_id) VALUES (?)", [userId]);
    row = await get("SELECT * FROM evolution WHERE user_id = ?", [userId]);
  }
  return row;
}

async function saveEvolution(row) {
  await run(
    "UPDATE evolution SET credits = ?, extra_leads = ?, credits_day = ?, credits_earned_today = ?, credits_month = ?, credits_earned_month = ?, feedback_bonus_granted = ? WHERE user_id = ?",
    [
      row.credits, row.extra_leads, row.credits_day, row.credits_earned_today,
      row.credits_month, row.credits_earned_month, row.feedback_bonus_granted, row.user_id,
    ],
  );
}

// Calcula o progresso das missões de hoje e concede os créditos de cada
// missão completa uma única vez por dia (mission_grants trava a repetição
// no próprio banco). Os tetos de 9 créditos por dia e 20 por mês são
// conferidos a partir dos grants já registrados, então uma concessão
// bloqueada pelo teto mensal não é registrada e não é concedida depois.
// Na concessão, os créditos viram leads extras na hora: cada 3 créditos
// viram 1 lead extra. Devolve a linha de evolução atualizada e as missões
// com progresso e conclusão de hoje.
async function checkMissions(user) {
  const today = localDayKey();
  const month = localMonthKey();
  const row = await getEvolution(user.id);
  if (row.credits_day !== today) {
    row.credits_day = today;
    row.credits_earned_today = 0;
  }
  if (row.credits_month !== month) {
    row.credits_month = month;
    row.credits_earned_month = 0;
  }
  // Créditos já ganhos hoje e neste mês, pela tabela de concessões: é a
  // fonte da verdade dos tetos, e não só os contadores da linha.
  const earnedToday = Number(
    (await get("SELECT COALESCE(SUM(credits), 0) AS n FROM mission_grants WHERE user_id = ? AND day = ?", [user.id, today]))?.n ?? 0,
  );
  const earnedMonth = Number(
    (await get("SELECT COALESCE(SUM(credits), 0) AS n FROM mission_grants WHERE user_id = ? AND day LIKE ?", [user.id, `${month}%`]))?.n ?? 0,
  );
  row.credits_earned_today = earnedToday;
  row.credits_earned_month = earnedMonth;
  // Missão 1: leads com celular revelados hoje (só celular conta, como na
  // cota do teste grátis; fixo não revela WhatsApp). Contado no banco.
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const listaProgress = await countDiscoveredMobile(user.id, startOfDay);
  // Missão 2: mudanças de etapa no CRM ou leads adicionados hoje.
  const funilProgress = Number(
    (await get("SELECT COUNT(*) AS n FROM lead_activity WHERE user_id = ? AND created_at >= ?", [user.id, startOfDay]))?.n ?? 0,
  );
  const progressById = { lista: listaProgress, funil: funilProgress };
  const missions = EVOLUTION_MISSIONS.map((m) => ({
    ...m,
    progress: Math.min(progressById[m.id], m.target),
    done: progressById[m.id] >= m.target,
  }));
  // Teste grátis: 1 lead cravado (decisão do João, 2026-12-13) — o Motor
  // não concede créditos nem converte em leads extras para contas em teste
  // grátis. O progresso das missões continua sendo calculado, mas nada é
  // concedido nem convertido. Planos pagos e admin continuam como antes.
  const info = planInfoOf(user);
  if (!info.active && user.is_admin !== 1) {
    await saveEvolution(row);
    return { row, missions, locked: true };
  }
  for (const m of missions) {
    if (!m.done) continue;
    const already = await get(
      "SELECT id FROM mission_grants WHERE user_id = ? AND mission = ? AND day = ?",
      [user.id, m.id, today],
    );
    if (already) continue;
    if (row.credits_earned_today + m.reward > EVOLUTION_DAY_CREDITS_LIMIT) { m.blocked = "day"; continue; }
    if (row.credits_earned_month + m.reward > EVOLUTION_MONTH_CREDITS_LIMIT) { m.blocked = "month"; continue; }
    try {
      await run(
        "INSERT INTO mission_grants (user_id, mission, day, credits, created_at) VALUES (?, ?, ?, ?, ?)",
        [user.id, m.id, today, m.reward, Date.now()],
      );
    } catch {
      continue; // outra chamada concedeu primeiro (UNIQUE): não concede 2x
    }
    row.credits += m.reward;
    row.credits_earned_today += m.reward;
    row.credits_earned_month += m.reward;
  }
  // Conversão automática: cada 3 créditos viram 1 lead extra.
  const extra = Math.floor((row.credits ?? 0) / EVOLUTION_CREDITS_PER_EXTRA_LEAD);
  if (extra > 0) {
    row.credits -= extra * EVOLUTION_CREDITS_PER_EXTRA_LEAD;
    row.extra_leads = (row.extra_leads ?? 0) + extra;
  }
  await saveEvolution(row);
  return { row, missions };
}

function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    isAdmin: u.is_admin === 1,
    displayName: u.display_name ?? null,
    onboardingDone: u.onboarding_done === 1,
  };
}

// Monta o objeto da empresa que vai para a tela. showPhone=false esconde
// o número (o telefone vira null, mas phoneKind continua dizendo se é
// celular ou fixo). REVERSÃO TEMPORÁRIA (2026-12-12): canSeePhone devolve
// true para todo mundo, então o número vai na resposta também no teste
// grátis; o cadeado só aparece quando a empresa não tem telefone de verdade.
function mergeCompany(c, lead, segMap, showPhone = true) {
  const phone = lead?.phone_override ?? c.phone;
  return {
    id: c.id,
    name: c.name,
    segment: canonicalSegment(c.segment, segMap),
    address: c.address,
    phone: showPhone ? phone : null,
    website: c.website,
    siteStatus: c.site_status,
    city: c.city,
    state: c.state,
    isReal: c.owner_user_id === null,
    status: lead?.status ?? "nao_contatado",
    notes: lead?.notes ?? "",
    favorite: (lead?.favorite ?? 0) === 1,
    phoneKind: phoneKindOf(phone),
    discovered: !!lead?.discovered_at,
    discoveredAt: lead?.discovered_at ? new Date(lead.discovered_at).toISOString() : null,
    // CRM: próximo contato (ms) e última atualização do lead, para a visão
    // em lista ordenar por atualização.
    nextContact: lead?.next_contact ? new Date(lead.next_contact).toISOString() : null,
    updatedAt: lead?.updated_at ? new Date(lead.updated_at).toISOString() : null,
  };
}

// ---------- consultas paginadas (migração Turso, 2026-12-11) ----------
// O catálogo inteiro (~8.500 empresas, ~2,5 MB) era devolvido em TODA
// chamada de /api/companies e varrido em JS no dashboard, na prévia e na
// busca — foi isso que estourou a cota de transferência do Neon (5 GB).
// Agora as rotas contam e listam no próprio banco (SQL), e /api/companies
// devolve 50 linhas por vez. As listas dos filtros (85 segmentos, 277
// cidades) continuam completas: vêm de agregações leves, não do catálogo.
// Nada muda nas regras: plano, preço, bloqueio do teste, número escondido
// e segurança continuam iguais; só o jeito de buscar no banco mudou.

// Dígitos do telefone efetivo (o corrigido pelo usuário, se houver, senão
// o do catálogo): phone_override já vem como "+55..." e phone_digits já é
// só dígito, então basta tirar o "+" do override.
function effectiveDigitsSql() {
  return `(CASE WHEN ul.phone_override IS NOT NULL THEN replace(ul.phone_override, '+', '') ELSE COALESCE(c.phone_digits, '') END)`;
}

// Tipo do telefone com a MESMA regra do phoneKindOf em JS: tira o "55"
// do começo quando há; celular é DDD + 9 dígitos começando com 9 (11 no
// total), fixo é DDD + 8 dígitos (10 no total). digitsExpr é uma
// expressão SQL que devolve os dígitos (sem "+").
function phoneKindSql(digitsExpr) {
  const local = `(CASE WHEN substr(${digitsExpr}, 1, 2) = '55' THEN substr(${digitsExpr}, 3) ELSE ${digitsExpr} END)`;
  return `(CASE WHEN length(${local}) = 11 AND substr(${local}, 3, 1) = '9' THEN 'mobile' WHEN length(${local}) = 10 THEN 'landline' ELSE NULL END)`;
}

// Prioridade do lead com a mesma regra do leadPriority em app.js: sem
// site +55, site fraco +40, site próprio +20; celular +35, fixo +15;
// cadastro completo (segmento + endereço) +10. O máximo já é 100.
function prioritySql() {
  return `((CASE c.site_status WHEN 'sem site' THEN 55 WHEN 'site fraco' THEN 40 ELSE 20 END)
    + (CASE ${phoneKindSql(effectiveDigitsSql())} WHEN 'mobile' THEN 35 WHEN 'landline' THEN 15 ELSE 0 END)
    + (CASE WHEN c.segment IS NOT NULL AND trim(c.segment) <> '' AND c.address IS NOT NULL AND trim(c.address) <> '' THEN 10 ELSE 0 END))`;
}

// Grupos de segmentos a partir de uma agregação (não do catálogo
// inteiro): nome canônico (grafia mais frequente, empate alfabético),
// variantes por chave normalizada e total por nome canônico — o mesmo
// resultado do segmentCanonicalMap/segmentVariantLists antigos.
async function loadSegmentGroups(userId) {
  const rows = await all(
    "SELECT segment, COUNT(*) AS n FROM companies WHERE owner_user_id IS NULL OR owner_user_id = ? GROUP BY segment",
    [userId],
  );
  const byKey = new Map();
  for (const row of rows) {
    const name = String(row.segment ?? "").trim();
    if (!name) continue;
    const key = normalizeSegmentKey(name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ name, n: Number(row.n ?? 0) });
  }
  const canonical = new Map();
  const variants = new Map();
  const counts = new Map();
  for (const [key, list] of byKey) {
    const sorted = [...list].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    canonical.set(key, sorted[0].name);
    variants.set(key, list.map((x) => x.name));
    counts.set(sorted[0].name, list.reduce((s, x) => s + x.n, 0));
  }
  return { canonical, variants, counts };
}

// Quantos leads COM WHATSAPP o usuário revelou (só celular conta, como
// no discoveredMobileCount antigo, mas contado no banco). sinceMs
// restringe ao período do plano pago (cota mensal).
async function countDiscoveredMobile(userId, sinceMs = null) {
  const params = [userId];
  let sql = `SELECT COUNT(*) AS n FROM user_leads ul LEFT JOIN companies c ON c.id = ul.company_id
    WHERE ul.user_id = ? AND ul.discovered_at IS NOT NULL
    AND ${phoneKindSql(effectiveDigitsSql())} = 'mobile'`;
  if (sinceMs != null) {
    sql += " AND ul.discovered_at >= ?";
    params.push(sinceMs);
  }
  const row = await get(sql, params);
  return Number(row?.n ?? 0);
}

// Quantos leads o usuário revelou no total (celular e fixo), para os
// contadores do dashboard (discoveredCount / newLeads7d).
async function countDiscovered(userId, sinceMs = null) {
  const params = [userId];
  let sql = "SELECT COUNT(*) AS n FROM user_leads WHERE user_id = ? AND discovered_at IS NOT NULL";
  if (sinceMs != null) {
    sql += " AND discovered_at >= ?";
    params.push(sinceMs);
  }
  const row = await get(sql, params);
  return Number(row?.n ?? 0);
}

// Colunas da lista de empresas: a empresa do catálogo + o lead do usuário
// (quando há), com os campos do lead prefixados para não colidir com os
// da empresa.
const COMPANY_LIST_COLS = `c.id, c.owner_user_id, c.name, c.segment, c.address, c.phone, c.phone_digits, c.website, c.site_status, c.city, c.state, c.place_id, c.phone_source, c.created_at,
  ul.id AS lead_id, ul.user_id AS lead_user_id, ul.company_id AS lead_company_id, ul.status AS lead_status, ul.notes AS lead_notes, ul.favorite AS lead_favorite, ul.phone_override AS lead_phone_override, ul.discovered_at AS lead_discovered_at, ul.updated_at AS lead_updated_at, ul.next_contact AS lead_next_contact`;

// Separa uma linha da consulta acima em empresa + lead (o lead é null
// quando a empresa ainda não tem linha em user_leads).
function splitCompanyRow(row) {
  const c = {
    id: row.id,
    owner_user_id: row.owner_user_id,
    name: row.name,
    segment: row.segment,
    address: row.address,
    phone: row.phone,
    website: row.website,
    site_status: row.site_status,
    city: row.city,
    state: row.state,
  };
  const lead =
    row.lead_id == null
      ? null
      : {
          id: row.lead_id,
          user_id: row.lead_user_id,
          company_id: row.lead_company_id,
          status: row.lead_status,
          notes: row.lead_notes,
          favorite: row.lead_favorite,
          phone_override: row.lead_phone_override,
          discovered_at: row.lead_discovered_at,
          updated_at: row.lead_updated_at,
          next_contact: row.lead_next_contact,
        };
  return { c, lead };
}

// Recompõe empresa + lead de uma linha da consulta acima e aplica o
// mergeCompany de sempre (número escondido no teste, segmento canônico).
function rowToMerged(row, segMap, showPhone) {
  const { c, lead } = splitCompanyRow(row);
  const show = typeof showPhone === "function" ? showPhone(c, lead) : showPhone;
  return mergeCompany(c, lead, segMap, show);
}

// Monta a consulta de empresas visíveis (catálogo + importadas do
// usuário) com os filtros da tela. f: { onlyDiscovered, onlyLeads,
// onlyMine, search, city, state, segments, site, status, phone,
// phonePresent, favorite, sort, pinPlaces }. Devolve { from, where,
// params, orderBy, orderParams } — params na ordem em que aparecem no
// SQL, orderParams depois (o ORDER BY vem depois do WHERE).
function buildCompanyQuery(userId, f, segGroups) {
  const params = [userId, userId];
  const where = ["(c.owner_user_id IS NULL OR c.owner_user_id = ?)"];
  const from = "FROM companies c LEFT JOIN user_leads ul ON ul.company_id = c.id AND ul.user_id = ?";
  if (f.onlyDiscovered) where.push("ul.discovered_at IS NOT NULL");
  if (f.onlyLeads) {
    where.push("(ul.id IS NOT NULL OR c.owner_user_id = ?)");
    params.push(userId);
  }
  if (f.onlyMine) {
    where.push("c.owner_user_id = ?");
    params.push(userId);
  }
  if (f.search) {
    const term = `%${String(f.search).replace(/[%_\\]/g, "\\$&")}%`;
    where.push("(LOWER(c.name) LIKE ? ESCAPE '\\' OR LOWER(c.address) LIKE ? ESCAPE '\\' OR LOWER(c.segment) LIKE ? ESCAPE '\\')");
    params.push(term, term, term);
  }
  if (f.city) {
    where.push("c.city = ?");
    params.push(f.city);
  }
  if (f.state) {
    where.push("c.state = ?");
    params.push(f.state);
  }
  if (f.segments && f.segments.length > 0) {
    // O filtro pede o nome canônico; o catálogo tem as grafias variantes,
    // então expande para todas elas (igual ao filtro antigo, que comparava
    // a chave normalizada).
    const variants = [];
    for (const s of f.segments) {
      const list = segGroups?.variants.get(normalizeSegmentKey(s));
      if (list) variants.push(...list);
      else variants.push(s);
    }
    where.push(`c.segment IN (${variants.map(() => "?").join(", ")})`);
    params.push(...variants);
  }
  if (f.site) {
    where.push("c.site_status = ?");
    params.push(f.site);
  }
  if (f.status) {
    // Sem linha de lead, o status é "nao_contatado" (igual ao mergeCompany).
    where.push("COALESCE(ul.status, 'nao_contatado') = ?");
    params.push(f.status);
  }
  if (f.phone === "mobile" || f.phone === "landline") {
    where.push(`${phoneKindSql(effectiveDigitsSql())} = ?`);
    params.push(f.phone);
  } else if (f.phone === "none") {
    where.push(`${phoneKindSql(effectiveDigitsSql())} IS NULL`);
  }
  if (f.phonePresent) {
    where.push("COALESCE(ul.phone_override, c.phone) IS NOT NULL AND COALESCE(ul.phone_override, c.phone) <> ''");
  }
  if (f.favorite) where.push("ul.favorite = 1");
  // Ordenação: a cidade da última busca fica em primeiro, qualquer que
  // seja a ordenação escolhida (pedido do João); a ordenação vale dentro
  // disso. Sem sort, vale a ordem antiga do catálogo (cidade, nome).
  let orderBy = "c.city, c.name";
  const orderParams = [];
  let pin = "";
  if (f.pinPlaces && f.pinPlaces.length > 0) {
    const ors = [];
    for (const p of f.pinPlaces) {
      const [city, state] = String(p).split("|");
      ors.push("(c.city = ? AND c.state = ?)");
      orderParams.push(city, state ?? "");
    }
    pin = `CASE WHEN ${ors.join(" OR ")} THEN 0 ELSE 1 END, `;
  }
  if (f.sort === "recentes") orderBy = "ul.discovered_at DESC, c.name COLLATE NOCASE";
  else if (f.sort === "prioridade") orderBy = `${prioritySql()} DESC, ul.discovered_at DESC, c.name COLLATE NOCASE`;
  else if (f.sort === "nome") orderBy = "c.name COLLATE NOCASE";
  else if (f.sort === "atualizados") orderBy = "COALESCE(ul.updated_at, ul.discovered_at) DESC, c.name COLLATE NOCASE";
  return { from, where, params, orderBy: pin + orderBy, orderParams };
}

// Lista paginada de empresas visíveis: devolve { companies, total, page,
// limit, pages } — total é a quantidade COM os filtros, para a tela
// mostrar "X empresa(s)" e saber se há mais páginas.
async function listCompanies(userId, f, segMap, showPhone, segGroups = null) {
  if (f.segments && f.segments.length > 0 && !segGroups) segGroups = await loadSegmentGroups(userId);
  const q = buildCompanyQuery(userId, f, segGroups);
  const whereSql = q.where.join(" AND ");
  const page = Math.max(1, Number(f.page ?? 1) || 1);
  const limit = Math.min(500, Math.max(1, Number(f.limit ?? 50) || 50));
  const offset = (page - 1) * limit;
  const totalRow = await get(`SELECT COUNT(*) AS n ${q.from} WHERE ${whereSql}`, q.params);
  const total = Number(totalRow?.n ?? 0);
  const rows = await all(
    `SELECT ${COMPANY_LIST_COLS} ${q.from} WHERE ${whereSql} ORDER BY ${q.orderBy} LIMIT ? OFFSET ?`,
    [...q.params, ...q.orderParams, limit, offset],
  );
  return {
    companies: rows.map((r) => rowToMerged(r, segMap, showPhone)),
    total,
    page,
    limit,
    pages: Math.max(1, Math.ceil(total / limit)),
  };
}

// Filtros da busca/prévia (cidade, estado, segmentos, situação do site):
// devolve os trechos de WHERE + parâmetros. O filtro de telefone (celular
// ou fixo) fica fora, porque prévia e busca usam ele de jeitos diferentes.
function searchFilterClauses(f, segGroups) {
  const where = [];
  const params = [];
  if (f.city) {
    where.push("c.city = ?");
    params.push(f.city);
  }
  if (f.state) {
    where.push("c.state = ?");
    params.push(f.state);
  }
  if (f.segments && f.segments.length > 0) {
    const variants = [];
    for (const s of f.segments) {
      const list = segGroups?.variants.get(normalizeSegmentKey(s));
      if (list) variants.push(...list);
      else variants.push(s);
    }
    where.push(`c.segment IN (${variants.map(() => "?").join(", ")})`);
    params.push(...variants);
  }
  // "Aprimorar busca": onlyNoSite vence withSite quando os dois vêm
  // marcados; sem withSite, só sem site ou site fraco (igual ao siteOk
  // antigo).
  if (f.onlyNoSite) where.push("c.site_status = 'sem site'");
  else if (!f.withSite) where.push("c.site_status IN ('sem site', 'site fraco')");
  return { where, params };
}

function mergePayment(p, u) {
  return {
    id: p.id,
    userId: p.user_id,
    userName: u.name,
    userEmail: u.email,
    payerName: p.payer_name,
    payerPhone: p.payer_phone,
    tier: p.tier,
    material: p.material === 1,
    totalCents: p.total_cents,
    status: p.status,
    source: p.source ?? "",
    createdAt: new Date(p.created_at).toISOString(),
    decidedAt: p.decided_at ? new Date(p.decided_at).toISOString() : null,
  };
}

async function createAccount({ name, email, passwordHash, googleId }) {
  const countRow = await get("SELECT COUNT(*) AS n FROM users");
  // A primeira conta criada no WebHunter é a do dono: ela nasce administradora.
  const isAdmin = Number(countRow?.n ?? 0) === 0 ? 1 : 0;
  const info = await run(
    "INSERT INTO users (name, email, password_hash, google_id, is_admin, onboarding_done, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [name, email, passwordHash ?? "", googleId ?? null, isAdmin, 0, Date.now()],
    { returningId: true },
  );
  const userId = Number(info.lastInsertRowid);
  await run("INSERT INTO account_settings (user_id) VALUES (?)", [userId]);
  for (const t of DEFAULT_TEMPLATES) {
    await run(
      "INSERT INTO templates (user_id, title, body, created_at) VALUES (?, ?, ?, ?)",
      [userId, t.title, t.body, Date.now()],
    );
  }
  return get("SELECT * FROM users WHERE id = ?", [userId]);
}

function brlFormat(v) {
  return Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

// ---------- Mercado Pago ----------
// Integração real com a API oficial (https://api.mercadopago.com):
// - cobrança Pix: POST /v1/payments (payment_method_id "pix"), que devolve
//   qr_code (copia e cola) e qr_code_base64 em point_of_interaction;
// - confirmação: GET /v1/payments/{id} até o status virar "approved";
// - saldo: GET /users/me e GET /users/{id}/mercadopago_account/balance; esse
//   endpoint antigo devolve 403 "forbidden" para tokens novos, e o relatório
//   oficial de conta também não gera para este token. O saldo então é
//   calculado no app pelo livro-caixa: soma dos valores líquidos recebidos
//   nas vendas aprovadas (transaction_details.net_received_amount de cada
//   pagamento) menos os saques com status "enviado". O saldo fica em cache
//   no banco (tabela mp_balance_cache) por 15 minutos só quando vem do
//   endpoint de saldo;
// - saque Pix: POST /v1/payouts com transactions[].type = "pix".
// O Access Token fica guardado só no servidor (tabela mp_settings) e nunca é
// devolvido inteiro a nenhuma tela: as rotas expõem apenas "conectado" e uma
// dica mascarada. Sem token, tudo responde "não conectado" e o fluxo manual
// (chave Pix direta + pedido de liberação) segue funcionando como antes.

async function mpRequest({ method, path, accessToken, bodyJson, idempotencyKey, auth, maxChars }) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  let urlPath = path;
  if (auth === "query") {
    // Estilo antigo da API: token como parâmetro de URL, sem header Bearer.
    const sep = path.includes("?") ? "&" : "?";
    urlPath = `${path}${sep}access_token=${encodeURIComponent(accessToken)}`;
  } else {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  if (idempotencyKey) headers["X-Idempotency-Key"] = idempotencyKey;
  try {
    const res = await fetch(`https://api.mercadopago.com${urlPath}`, {
      method,
      headers,
      body: method === "POST" || method === "PUT" || method === "PATCH" ? (bodyJson ?? "{}") : undefined,
      signal: AbortSignal.timeout(25000),
    });
    const text = await res.text();
    return { status: res.status, bodyText: text.slice(0, maxChars ?? 200000) };
  } catch (err) {
    // Sem rede ou tempo esgotado: devolve status 0 e o motivo no corpo, para
    // a rota traduzir em mensagem honesta em vez de fingir sucesso.
    return {
      status: 0,
      bodyText: JSON.stringify({
        message: err instanceof Error ? err.message : "Falha de rede ao falar com o Mercado Pago.",
      }),
    };
  }
}

async function loadMpToken() {
  const row = await get("SELECT access_token FROM mp_settings WHERE id = 1");
  return row?.access_token ?? "";
}

async function saveMpToken(accessToken) {
  const existing = await get("SELECT id FROM mp_settings WHERE id = 1");
  if (existing) {
    await run("UPDATE mp_settings SET access_token = ? WHERE id = 1", [accessToken]);
  } else {
    await run("INSERT INTO mp_settings (id, access_token) VALUES (1, ?)", [accessToken]);
  }
}

// Dica mascarada do token: tipo (TEST/APP_USR) + últimos 4 caracteres. Nunca o
// token inteiro, para a tela do administrador não virar um vazamento.
function mpTokenHint(token) {
  if (!token) return "";
  const kind = token.startsWith("TEST-")
    ? "Token de teste"
    : token.startsWith("APP_USR-")
      ? "Token de produção"
      : "Token";
  return `${kind} ••••${token.slice(-4)}`;
}

function parseMpJson(text) {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    return null;
  } catch {
    return null;
  }
}

function mpErrorMessage(status, body, fallback) {
  if (status === 0) return "Não foi possível falar com o Mercado Pago agora. Tente de novo em instantes.";
  const raw = body?.message ?? body?.error;
  const msg = typeof raw === "string" && raw.trim() ? raw.trim() : "";
  if (status === 401 || status === 403) {
    // Mostra o motivo real devolvido pelo Mercado Pago (e o código), para o
    // erro de saldo não esconder a causa. Só usa a mensagem genérica quando
    // o Mercado Pago não devolve nenhuma mensagem.
    if (msg) {
      return `O Mercado Pago recusou o Access Token (${status}): ${msg}`;
    }
    return "O Mercado Pago recusou o Access Token. Confira se ele está certo e é o de produção.";
  }
  return msg ? `${fallback} (Mercado Pago: ${msg})` : fallback;
}

// Libera o plano na conta (30 dias, limites do plano), igual à confirmação
// manual do administrador, mas disparada pela confirmação do Mercado Pago.
async function activatePlanForUser(userId, tier, material) {
  const now = Date.now();
  await run(
    "UPDATE users SET plan = 'active', plan_tier = ?, plan_material = ?, plan_activated_at = ?, plan_expires_at = ? WHERE id = ?",
    [tier, material ? 1 : 0, now, now + PLAN_MS, userId],
  );
}

async function fetchMpBalance(accessToken) {
  const meRes = await mpRequest({ method: "GET", path: "/users/me", accessToken });
  const meJson = parseMpJson(meRes.bodyText);
  const mpUserId = meJson && typeof meJson.id === "number" ? meJson.id : null;
  if (meRes.status !== 200 || mpUserId === null) {
    const err = new Error(
      mpErrorMessage(meRes.status, meJson, "Não foi possível identificar a conta do Mercado Pago."),
    );
    err.mpStatus = meRes.status;
    throw err;
  }
  let balRes = await mpRequest({
    method: "GET",
    path: `/users/${mpUserId}/mercadopago_account/balance`,
    accessToken,
  });
  // O endpoint de saldo é antigo e pode não aceitar o header Bearer com
  // tokens novos: se recusar o token, tenta de novo no estilo antigo, com o
  // token como parâmetro de URL em vez do header.
  if (balRes.status === 401 || balRes.status === 403) {
    balRes = await mpRequest({
      method: "GET",
      path: `/users/${mpUserId}/mercadopago_account/balance`,
      accessToken,
      auth: "query",
    });
  }
  const bal = parseMpJson(balRes.bodyText);
  if (balRes.status !== 200 || !bal) {
    const err = new Error(
      mpErrorMessage(balRes.status, bal, "Não foi possível ler o saldo do Mercado Pago."),
    );
    err.mpStatus = balRes.status;
    // Recusa do endpoint de saldo (401/403): o chamador pode tentar o
    // relatório oficial em vez de desistir. Outros erros não levam a ele.
    err.mpRefused = balRes.status === 401 || balRes.status === 403;
    throw err;
  }
  const toCents = (v) =>
    typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) : 0;
  return {
    totalCents: toCents(bal.total_amount),
    availableCents: toCents(bal.available_balance),
    unavailableCents: toCents(bal.unavailable_balance),
  };
}

// ---------- saldo pelo livro-caixa das vendas ----------
//
// O endpoint antigo de saldo (GET /users/{id}/mercadopago_account/balance)
// devolve 403 "forbidden" para tokens novos, mesmo válidos, e o relatório
// oficial de conta (settlement report) também não gera para este token —
// o Mercado Pago não entrega o saldo por API aqui. O saldo então é
// calculado dentro do app, a partir de dados reais:
//   saldo = soma dos valores líquidos recebidos nas vendas aprovadas
//           − soma dos saques com status "enviado" (os que saíram de fato).
// O líquido de cada venda é o transaction_details.net_received_amount do
// pagamento no Mercado Pago, gravado quando a cobrança é confirmada como
// aprovada. As vendas do WebHunter são só Pix, com liberação imediata,
// então disponível = total e indisponível = 0. Saldo nunca é inventado:
// com zero vendas aprovadas, o saldo é zero. O saldo do livro-caixa não
// conta dinheiro que tenha entrado na conta do Mercado Pago por fora do
// WebHunter (nem o Pix manual, que vai direto para a chave Pix do João),
// e saques "enviando" ou "falhou" não descontam.

const MP_BALANCE_CACHE_MS = 15 * 60 * 1000;

async function ensureMpBalanceCacheTable() {
  // DDL neutro (INTEGER/TEXT) para valer no SQLite e no Postgres. A tabela
  // é criada na primeira leitura de saldo, sem tocar em db.mjs.
  await run(`CREATE TABLE IF NOT EXISTS mp_balance_cache (
    id INTEGER PRIMARY KEY,
    total_cents INTEGER,
    available_cents INTEGER,
    unavailable_cents INTEGER,
    source TEXT NOT NULL DEFAULT '',
    read_at INTEGER,
    report_task_id TEXT,
    report_task_created_at INTEGER,
    report_task_status TEXT
  )`);
}

async function loadMpBalanceCache() {
  await ensureMpBalanceCacheTable();
  const row = await get("SELECT * FROM mp_balance_cache WHERE id = 1");
  if (!row) return null;
  return {
    totalCents: row.total_cents ?? null,
    availableCents: row.available_cents ?? null,
    unavailableCents: row.unavailable_cents ?? null,
    source: row.source ?? "",
    readAt: row.read_at ?? null,
    reportTaskId: row.report_task_id ?? null,
    reportTaskCreatedAt: row.report_task_created_at ?? null,
    reportTaskStatus: row.report_task_status ?? null,
  };
}

async function saveMpBalanceCache(patch) {
  await ensureMpBalanceCacheTable();
  const cur = (await get("SELECT * FROM mp_balance_cache WHERE id = 1")) || {};
  const next = {
    total_cents: patch.totalCents !== undefined ? patch.totalCents : (cur.total_cents ?? null),
    available_cents: patch.availableCents !== undefined ? patch.availableCents : (cur.available_cents ?? null),
    unavailable_cents: patch.unavailableCents !== undefined ? patch.unavailableCents : (cur.unavailable_cents ?? null),
    source: patch.source !== undefined ? patch.source : (cur.source ?? ""),
    read_at: patch.readAt !== undefined ? patch.readAt : (cur.read_at ?? null),
    report_task_id: patch.reportTaskId !== undefined ? patch.reportTaskId : (cur.report_task_id ?? null),
    report_task_created_at: patch.reportTaskCreatedAt !== undefined ? patch.reportTaskCreatedAt : (cur.report_task_created_at ?? null),
    report_task_status: patch.reportTaskStatus !== undefined ? patch.reportTaskStatus : (cur.report_task_status ?? null),
  };
  await run(
    `INSERT INTO mp_balance_cache (id, total_cents, available_cents, unavailable_cents, source, read_at, report_task_id, report_task_created_at, report_task_status)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET total_cents = excluded.total_cents, available_cents = excluded.available_cents, unavailable_cents = excluded.unavailable_cents, source = excluded.source, read_at = excluded.read_at, report_task_id = excluded.report_task_id, report_task_created_at = excluded.report_task_created_at, report_task_status = excluded.report_task_status`,
    [
      next.total_cents,
      next.available_cents,
      next.unavailable_cents,
      next.source,
      next.read_at,
      next.report_task_id,
      next.report_task_created_at,
      next.report_task_status,
    ],
  );
  return next;
}

// Migração leve para bancos já existentes: a coluna é criada na primeira
// cobrança aprovada ou na primeira leitura do livro-caixa.
async function ensureMpPaymentsNetColumn() {
  if (usingPostgres) {
    await run("ALTER TABLE mp_payments ADD COLUMN IF NOT EXISTS net_amount_cents INTEGER");
  } else {
    const cols = await all("PRAGMA table_info(mp_payments)");
    if (!cols.some((c) => c.name === "net_amount_cents")) {
      await run("ALTER TABLE mp_payments ADD COLUMN net_amount_cents INTEGER");
    }
  }
}

// Extrai o valor líquido recebido de um pagamento do Mercado Pago
// (transaction_details.net_received_amount, em reais) em centavos.
function mpNetReceivedCents(paymentJson) {
  const td =
    paymentJson && typeof paymentJson.transaction_details === "object" && paymentJson.transaction_details !== null
      ? paymentJson.transaction_details
      : null;
  const net = td ? td.net_received_amount : null;
  if (typeof net !== "number" || !Number.isFinite(net)) return null;
  return Math.round(net * 100);
}

// Livro-caixa: soma dos líquidos das vendas aprovadas menos os saques
// enviados. Vendas aprovadas antigas sem o líquido gravado são
// preenchidas buscando o pagamento no Mercado Pago (no máximo 5 por
// chamada); se a busca falhar, a venda fica fora da soma até a próxima
// leitura, sem inventar valor.
async function ledgerMpBalance(accessToken) {
  await ensureMpPaymentsNetColumn();
  const missing = await all(
    "SELECT id, mp_payment_id FROM mp_payments WHERE status = 'aprovado' AND net_amount_cents IS NULL AND mp_payment_id <> '' ORDER BY id ASC LIMIT 5",
  );
  for (const row of missing) {
    try {
      const res = await mpRequest({ method: "GET", path: `/v1/payments/${row.mp_payment_id}`, accessToken });
      const json = parseMpJson(res.bodyText);
      const netCents = res.status === 200 ? mpNetReceivedCents(json) : null;
      if (netCents !== null) {
        await run("UPDATE mp_payments SET net_amount_cents = ? WHERE id = ?", [netCents, row.id]);
      }
    } catch {
      // Falha de uma busca não trava o saldo: a venda é preenchida na
      // próxima leitura.
    }
  }
  const salesRow = await get(
    "SELECT COALESCE(SUM(net_amount_cents), 0) AS s FROM mp_payments WHERE status = 'aprovado' AND net_amount_cents IS NOT NULL",
  );
  const outRow = await get(
    "SELECT COALESCE(SUM(amount_cents), 0) AS s FROM mp_withdrawals WHERE status = 'enviado'",
  );
  const totalCents = Math.max(0, Number(salesRow?.s ?? 0) - Number(outRow?.s ?? 0));
  return { totalCents, availableCents: totalCents, unavailableCents: 0 };
}

// Resolve o saldo: caminho rápido (endpoint de saldo) primeiro; se ele
// recusar o token (403/401), calcula pelo livro-caixa das vendas. Devolve
// sempre { balance, status, updatedAt, error } e nunca inventa saldo:
// - status "live": saldo lido no endpoint de saldo.
// - status "vendas": saldo calculado a partir das vendas aprovadas menos
//   os saques enviados.
// - status "error": não foi possível saber o saldo; error explica o motivo.
async function resolveMpBalance(accessToken) {
  const cache = await loadMpBalanceCache();
  const now = Date.now();
  const cacheBalance =
    cache && cache.totalCents !== null && cache.availableCents !== null && cache.source === "live"
      ? {
          totalCents: cache.totalCents,
          availableCents: cache.availableCents,
          unavailableCents:
            cache.unavailableCents ?? Math.max(0, cache.totalCents - cache.availableCents),
        }
      : null;
  if (cacheBalance && cache.readAt !== null && now - cache.readAt < MP_BALANCE_CACHE_MS) {
    return {
      balance: cacheBalance,
      status: "live",
      updatedAt: cache.readAt,
      error: null,
    };
  }
  // Caminho rápido: endpoint de saldo.
  try {
    const balance = await fetchMpBalance(accessToken);
    await saveMpBalanceCache({
      totalCents: balance.totalCents,
      availableCents: balance.availableCents,
      unavailableCents: balance.unavailableCents,
      source: "live",
      readAt: now,
      reportTaskId: null,
      reportTaskCreatedAt: null,
      reportTaskStatus: null,
    });
    return { balance, status: "live", updatedAt: now, error: null };
  } catch (e) {
    // Só a recusa do endpoint de saldo (401/403) leva ao livro-caixa.
    // Token inválido, rede fora do ar e outros erros voltam como erro honesto.
    if (!(e instanceof Error) || e.mpRefused !== true) throw e;
  }
  // Livro-caixa das vendas aprovadas menos os saques enviados.
  const ledger = await ledgerMpBalance(accessToken);
  return { balance: ledger, status: "vendas", updatedAt: now, error: null };
}

// Tipo da chave Pix para a API de Payouts (EMAIL, CPF, CNPJ, PHONE ou
// PIX_CODE). CPF e CNPJ são conferidos pelos dígitos verificadores; celular é
// DDD válido + 9 dígitos começando com 9; o resto é chave aleatória (EVP).
function isValidCpf(digits) {
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  const check = (upto) => {
    let sum = 0;
    for (let i = 0; i < upto; i++) sum += Number(digits[i]) * (upto + 1 - i);
    const rest = (sum * 10) % 11;
    return (rest === 10 ? 0 : rest) === Number(digits[upto]);
  };
  return check(9) && check(10);
}

function isValidCnpj(digits) {
  if (!/^\d{14}$/.test(digits) || /^(\d)\1{13}$/.test(digits)) return false;
  const check = (upto) => {
    let sum = 0;
    let weight = upto - 7;
    for (let i = 0; i < upto; i++) {
      sum += Number(digits[i]) * weight;
      weight = weight === 2 ? 9 : weight - 1;
    }
    const rest = sum % 11;
    return (rest < 2 ? 0 : 11 - rest) === Number(digits[upto]);
  };
  return check(12) && check(13);
}

function detectPixKeyType(key) {
  const trimmed = String(key).trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return "EMAIL";
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 14 && isValidCnpj(digits)) return "CNPJ";
  if (digits.length === 11) {
    if (isValidCpf(digits)) return "CPF";
    const ddd = Number(digits.slice(0, 2));
    if (ddd >= 11 && ddd <= 99 && digits.charAt(2) === "9") return "PHONE";
    return "CPF";
  }
  if (digits.length === 14) return "CNPJ";
  return "PIX_CODE";
}

function mergeMpWithdrawal(w) {
  return {
    id: w.id,
    amountCents: w.amount_cents,
    pixKey: w.pix_key,
    pixKeyType: w.pix_key_type,
    status: w.status,
    detail: w.detail,
    createdAt: new Date(w.created_at).toISOString(),
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function checkEmail(email) {
  if (!EMAIL_RE.test(email) || email.length > 120) throw httpError(400, "E-mail inválido.");
}
function checkPasswordLen(password) {
  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    throw httpError(400, "A senha precisa ter pelo menos 8 caracteres.");
  }
}

// ---------- limite de cadastros por IP (contra criação em massa) ----------
// Em 2026-12-11 um robô criou 48.558 contas em ~1 minuto porque o cadastro
// não tinha limite nenhum. Agora cada IP pode criar no máximo 5 contas por
// hora; a 6ª tentativa na mesma hora responde 429. O contador fica no
// banco (tabela signup_attempts), porque limite em memória não sobrevive
// entre as invocações serverless da Vercel. Linhas com mais de 1 h são
// apagadas a cada verificação. O IP vem do X-Forwarded-For (Vercel) ou do
// endereço da conexão (servidor comum); só a primeira entrada da lista,
// que é o IP de quem chamou.
const SIGNUP_MAX_PER_IP_PER_HOUR = 5;
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

function clientIp(req) {
  const forwarded = String(req.headers?.["x-forwarded-for"] ?? "");
  const parts = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length > 0) {
    // Na Vercel, o edge acrescenta o IP real do cliente ao FINAL da lista:
    // a primeira entrada pode ser forjada por quem chama (bastava mandar
    // "X-Forwarded-For: <qualquer coisa>" para o limite por IP contar
    // outro IP e o ataque de criação em massa continuar). Fora da Vercel
    // (servidor comum atrás de um único proxy), a primeira é a do cliente.
    const ip = process.env.VERCEL ? parts[parts.length - 1] : parts[0];
    return ip.slice(0, 120);
  }
  const remote = req.socket?.remoteAddress ?? "";
  return String(remote).slice(0, 120) || "desconhecido";
}

async function checkSignupRateLimit(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const windowStart = now - SIGNUP_WINDOW_MS;
  await run("DELETE FROM signup_attempts WHERE created_at < ?", [windowStart]);
  const row = await get("SELECT COUNT(*) AS n FROM signup_attempts WHERE ip = ? AND created_at >= ?", [
    ip,
    windowStart,
  ]);
  if (Number(row?.n ?? 0) >= SIGNUP_MAX_PER_IP_PER_HOUR) {
    throw httpError(429, "Muitas tentativas. Tente de novo em alguns minutos.");
  }
  await run("INSERT INTO signup_attempts (ip, created_at) VALUES (?, ?)", [ip, now]);
}

// ---------- limite genérico por escopo (login, cliques, escrita) ----------
// Mesmo padrão do limite de cadastro, mas para qualquer "escopo" (ex.:
// "login-ip:1.2.3.4" ou "support-user:42"), na tabela rate_limits — o
// contador fica no banco porque limite em memória não sobrevive entre as
// invocações serverless da Vercel. Linhas com mais de 24 h são podadas a
// cada verificação (a poda é de 24 h, maior que qualquer janela usada,
// para a contagem de cada janela continuar exata).
// checkRateLimit: conta e registra a tentativa de uma vez (rotas de
// escrita e cliques). O login usa as duas funções separadas: confere no
// começo e só registra quando a tentativa FALHA, para login certo nunca
// gastar a cota de ninguém.
const RATE_LIMIT_PRUNE_MS = 24 * 60 * 60 * 1000;

async function rateLimitCount(scope, windowMs) {
  const now = Date.now();
  await run("DELETE FROM rate_limits WHERE created_at < ?", [now - RATE_LIMIT_PRUNE_MS]);
  const row = await get("SELECT COUNT(*) AS n FROM rate_limits WHERE scope = ? AND created_at >= ?", [
    scope,
    now - windowMs,
  ]);
  return Number(row?.n ?? 0);
}

async function rateLimitRecord(scope) {
  await run("INSERT INTO rate_limits (scope, created_at) VALUES (?, ?)", [scope, Date.now()]);
}

async function checkRateLimit(scope, max, windowMs, message) {
  if ((await rateLimitCount(scope, windowMs)) >= max) {
    throw httpError(429, message ?? "Muitas tentativas. Tente de novo em alguns minutos.");
  }
  await rateLimitRecord(scope);
}

// ---------- rotas da API ----------

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const regex = new RegExp(
    "^" + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return "([^/]+)"; }) + "$",
  );
  routes.push({ method, regex, keys, handler });
}

route("POST", "/api/register", async (req, res, body) => {
  await checkSignupRateLimit(req);
  const name = String(body.name ?? "").trim();
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  if (name.length < 2 || name.length > 80) throw httpError(400, "Escreva seu nome.");
  checkEmail(email);
  checkPasswordLen(password);
  const existing = await get("SELECT id FROM users WHERE email = ?", [email]);
  if (existing) throw httpError(400, "Já existe uma conta com esse e-mail. Tente entrar.");
  assertStrongPassword(password, email, name);
  const user = await createAccount({ name, email, passwordHash: hashPassword(password) });
  const token = await createSession(user.id);
  sendJson(res, 200, { token, user: publicUser(user) });
});

route("POST", "/api/login", async (req, res, body) => {
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  // Trava por IP contra teste de senha em massa (password spraying) e
  // contra travar a conta dos outros: o bloqueio por conta (5 erros =
  // 15 min) não segura quem testa uma senha em várias contas, nem quem
  // tranca a conta de alguém com 5 erros a cada 15 min. Só as tentativas
  // que FALHAM contam — login certo nunca gasta a cota. 30 falhas por IP
  // em 15 min é folga para uso normal e trava o robô.
  const loginScope = `login-ip:${clientIp(req)}`;
  if ((await rateLimitCount(loginScope, LOGIN_IP_WINDOW_MS)) >= LOGIN_IP_MAX_FAILURES) {
    throw httpError(429, "Muitas tentativas de login. Tente de novo em alguns minutos.");
  }
  const user = await get("SELECT * FROM users WHERE email = ?", [email]);
  const now = Date.now();
  if (user?.locked_until && user.locked_until > now) {
    const minutes = Math.max(1, Math.ceil((user.locked_until - now) / 60000));
    await rateLimitRecord(loginScope);
    throw httpError(400, `Conta bloqueada por muitas tentativas de login erradas. Tente de novo em ${minutes} min.`);
  }
  const valid = verifyPassword(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
  if (!user || !valid) {
    await rateLimitRecord(loginScope);
    if (user) {
      const next = (user.failed_login_count ?? 0) + 1;
      if (next >= LOGIN_MAX_FAILURES) {
        await run("UPDATE users SET failed_login_count = 0, locked_until = ? WHERE id = ?", [now + LOGIN_LOCK_MS, user.id]);
        throw httpError(400, "Muitas tentativas de login erradas. A conta ficou bloqueada por 15 minutos.");
      }
      await run("UPDATE users SET failed_login_count = ? WHERE id = ?", [next, user.id]);
    }
    throw httpError(400, "E-mail ou senha incorretos.");
  }
  if (user.failed_login_count !== 0 || user.locked_until) {
    await run("UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?", [user.id]);
  }
  const token = await createSession(user.id);
  sendJson(res, 200, { token, user: publicUser(user) });
});

route("POST", "/api/logout", async (req, res) => {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (token) await run("DELETE FROM sessions WHERE token_hash = ?", [sha256Hex(token)]);
  sendJson(res, 200, { ok: true });
});

route("GET", "/api/me", async (req, res) => {
  const { user } = await requireUser(req);
  const info = planInfoOf(user);
  sendJson(res, 200, {
    user: {
      ...publicUser(user),
      createdAt: new Date(user.created_at).toISOString(),
      plan: info.active ? "active" : "trial",
      planTier: user.plan_tier ?? null,
      planMaterial: user.plan_material === 1,
      planExpiresAt: info.expiresAt ? new Date(info.expiresAt).toISOString() : null,
      planExpired: info.expired,
      // Contas que entraram pelo Google ainda não têm senha: a tela de
      // Segurança usa isto para oferecer "Definir senha" em vez de
      // "Trocar senha" (a senha é pedida para conectar o Mercado Pago e sacar).
      hasPassword: !!user.password_hash,
    },
    sessionExpiresAt: new Date(user.session_expires_at).toISOString(),
  });
});

// Tela de configuração inicial: aparece uma vez só, logo depois de criar
// a conta (e-mail ou Google), antes de entrar no app. Salva as respostas
// e marca o onboarding como concluído. Com skipped=true só marca como
// concluído, sem gravar nada — ninguém fica preso na tela.
const ONBOARDING_ROLES = ["Freelancer", "Agência", "Autônomo", "Empresa", "Outro"];
const ONBOARDING_SERVICES = ["Sites", "Social media", "Tráfego pago", "Design", "Outro"];
const ONBOARDING_GOALS = ["Conseguir mais clientes", "Vender mais sites", "Organizar minha prospecção", "Outro"];

route("POST", "/api/onboarding", async (req, res, body) => {
  const { user } = await requireUser(req);
  if (body.skipped === true) {
    await run("UPDATE users SET onboarding_done = 1 WHERE id = ?", [user.id]);
    const fresh = await get("SELECT * FROM users WHERE id = ?", [user.id]);
    return sendJson(res, 200, { ok: true, user: publicUser(fresh) });
  }
  const displayName = String(body.displayName ?? "").trim();
  const phone = String(body.phone ?? "").trim();
  const role = String(body.role ?? "").trim();
  const mainService = String(body.mainService ?? "").trim();
  const mainGoal = String(body.mainGoal ?? "").trim();
  if (displayName && (displayName.length < 2 || displayName.length > 80)) {
    throw httpError(400, "Escreva como devemos te chamar (pelo menos 2 letras).");
  }
  if (phone.length > 30) throw httpError(400, "Telefone muito longo.");
  if (role && !ONBOARDING_ROLES.includes(role)) throw httpError(400, "Escolha como você atua.");
  if (mainService && !ONBOARDING_SERVICES.includes(mainService)) {
    throw httpError(400, "Escolha seu serviço principal.");
  }
  if (mainGoal && !ONBOARDING_GOALS.includes(mainGoal)) throw httpError(400, "Escolha seu objetivo principal.");
  await run(
    "UPDATE users SET display_name = ?, phone = ?, role = ?, main_service = ?, main_goal = ?, onboarding_done = 1 WHERE id = ?",
    [displayName || null, phone || null, role || null, mainService || null, mainGoal || null, user.id],
  );
  const fresh = await get("SELECT * FROM users WHERE id = ?", [user.id]);
  sendJson(res, 200, { ok: true, user: publicUser(fresh) });
});

// Prompts de sites: vitrine para todo mundo, uso só para quem pagou.
// Quem tem Pro/Ultra ativo (a mesma validade de 30 dias usada nos limites
// de busca e envio) ou é admin recebe os 13 prompts completos (título,
// descrição, texto e prévia). Quem não pagou recebe 200 com os 13 em modo
// vitrine — título, descrição e prévia, sem o campo do texto — para ver
// os prompts mas não usar. Os textos nunca saem do servidor para o teste
// grátis: o objeto da vitrine é montado só com os 3 campos, sem "body".
route("GET", "/api/prompts", async (req, res) => {
  const { user } = await requireUser(req);
  const info = planInfoOf(user);
  if (user.is_admin === 1 || info.active) {
    return sendJson(res, 200, { prompts: SITE_PROMPTS, canUse: true });
  }
  const showcase = SITE_PROMPTS.map((p) => ({
    title: p.title,
    description: p.description,
    preview: p.preview,
  }));
  sendJson(res, 200, { prompts: showcase, canUse: false });
});

route("POST", "/api/change-password", async (req, res, body) => {
  const { user, token } = await requireUser(req);
  // 10 trocas por hora por conta: troca de senha é rara, e sem limite uma
  // sessão roubada poderia chutar a senha atual sem parar.
  await checkRateLimit(`change-password-user:${user.id}`, 10, 60 * 60 * 1000);
  const currentPassword = String(body.currentPassword ?? "");
  const newPassword = String(body.newPassword ?? "");
  if (user.password_hash) {
    // Conta com senha: a senha atual precisa conferir, como antes.
    if (!verifyPassword(currentPassword, user.password_hash)) {
      throw httpError(400, "A senha atual está incorreta.");
    }
    if (newPassword === currentPassword) throw httpError(400, "A nova senha precisa ser diferente da atual.");
  }
  // Conta sem senha (entrou pelo Google): define a senha pela primeira vez,
  // sem pedir a atual, que não existe. A sessão já prova quem é o dono da
  // conta, e a senha nova passa pelas mesmas regras de força.
  checkPasswordLen(newPassword);
  assertStrongPassword(newPassword, user.email, user.name);
  await run(
    "UPDATE users SET password_hash = ?, failed_login_count = 0, locked_until = NULL WHERE id = ?",
    [hashPassword(newPassword), user.id],
  );
  // Troca de senha derruba todas as outras sessões da conta; só este aparelho continua.
  await run("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", [user.id, sha256Hex(token)]);
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/logout-all", async (req, res) => {
  const { user } = await requireUser(req);
  await run("DELETE FROM sessions WHERE user_id = ?", [user.id]);
  sendJson(res, 200, { ok: true });
});

route("GET", "/api/config", async (req, res) => {
  sendJson(res, 200, { googleEnabled: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && PUBLIC_URL) });
});

route("GET", "/api/dashboard", async (req, res) => {
  const { user } = await requireUser(req);
  // Tudo contado no banco (SQL): o dashboard antigo varria o catálogo
  // inteiro em JS (~8.500 linhas por chamada) e foi o maior culpado pelo
  // estouro da cota de transferência. Os valores são os mesmos de antes.
  const segGroups = await loadSegmentGroups(user.id);
  const visibleWhere = "(c.owner_user_id IS NULL OR c.owner_user_id = ?)";
  const totalRow = await get(`SELECT COUNT(*) AS n FROM companies c WHERE ${visibleWhere}`, [user.id]);
  const realRow = await get("SELECT COUNT(*) AS n FROM companies c WHERE c.owner_user_id IS NULL", []);
  const noSiteRow = await get(`SELECT COUNT(*) AS n FROM companies c WHERE ${visibleWhere} AND c.site_status = 'sem site'`, [user.id]);
  const weakSiteRow = await get(`SELECT COUNT(*) AS n FROM companies c WHERE ${visibleWhere} AND c.site_status = 'site fraco'`, [user.id]);
  // withPhone: telefone efetivo (corrigido pelo usuário ou do catálogo)
  // não vazio. O dashboard conta com o número real mesmo no teste grátis
  // — a resposta só traz a contagem, nunca o número.
  const withPhoneRow = await get(
    `SELECT COUNT(*) AS n FROM companies c LEFT JOIN user_leads ul ON ul.company_id = c.id AND ul.user_id = ? WHERE ${visibleWhere} AND COALESCE(ul.phone_override, c.phone) IS NOT NULL AND COALESCE(ul.phone_override, c.phone) <> ''`,
    [user.id, user.id],
  );
  // Contagem por status: sem linha de lead, o status é "nao_contatado"
  // (igual ao mergeCompany). "contacted" inclui "respondeu", como antes.
  const statusRows = await all(
    `SELECT COALESCE(ul.status, 'nao_contatado') AS status, COUNT(*) AS n FROM companies c LEFT JOIN user_leads ul ON ul.company_id = c.id AND ul.user_id = ? WHERE ${visibleWhere} GROUP BY COALESCE(ul.status, 'nao_contatado')`,
    [user.id, user.id],
  );
  const statusCount = new Map(statusRows.map((r) => [r.status, Number(r.n ?? 0)]));
  const cityRows = await all(
    `SELECT DISTINCT city, state FROM companies c WHERE ${visibleWhere} ORDER BY state COLLATE NOCASE, city COLLATE NOCASE`,
    [user.id],
  );
  const sends = await all("SELECT created_at FROM send_log WHERE user_id = ?", [user.id]);
  const today = new Date();
  const sentToday = sends.filter((s) => isSameLocalDay(s.created_at, today)).length;
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const info = planInfoOf(user);
  const isTrial = !info.active;
  const trialLeadsUsed = await countDiscoveredMobile(user.id);
  const discoveredCount = await countDiscovered(user.id);
  const newLeads7d = await countDiscovered(user.id, weekAgo);
  const userTemplates = await all("SELECT title, body FROM templates WHERE user_id = ?", [user.id]);
  // Abordagem pronta: o usuário personalizou um modelo de mensagem (criou
  // um novo ou editou um padrão) ou já enviou alguma mensagem — nos dois
  // casos ele preparou uma abordagem de verdade. Os modelos padrão nascem
  // iguais para todo mundo no cadastro, então só contam os diferentes.
  const approachReady =
    sends.length > 0 ||
    userTemplates.some((t) => !DEFAULT_TEMPLATES.some((dt) => dt.title === t.title && dt.body === t.body));
  // Cota mensal do plano pago: empresas com WhatsApp reveladas no período
  // (da liberação até hoje). No teste grátis a cota continua sendo os
  // 1 lead revelado no total.
  const companiesUsed = info.active ? await countDiscoveredMobile(user.id, info.periodStart ?? 0) : 0;
  const companiesLimit = info.companiesPerPeriod;
  sendJson(res, 200, {
    total: Number(totalRow?.n ?? 0),
    realCount: Number(realRow?.n ?? 0),
    withPhone: Number(withPhoneRow?.n ?? 0),
    noSite: Number(noSiteRow?.n ?? 0),
    weakSite: Number(weakSiteRow?.n ?? 0),
    notContacted: statusCount.get("nao_contatado") ?? 0,
    contacted: (statusCount.get("contatado") ?? 0) + (statusCount.get("respondeu") ?? 0),
    interested: statusCount.get("interessado") ?? 0,
    closed: statusCount.get("fechado") ?? 0,
    sentToday,
    sentTotal: sends.length,
    plan: info.active ? "active" : "trial",
    planTier: user.plan_tier ?? null,
    planMaterial: user.plan_material === 1,
    planExpiresAt: info.expiresAt ? new Date(info.expiresAt).toISOString() : null,
    planExpired: info.expired,
    // REVERSÃO TEMPORÁRIA (João, 2026-12-12): o teste grátis tem
    // 1 mensagem. canSend é verdadeiro enquanto restar mensagem grátis;
    // a contagem é no servidor (send_log), nunca no cliente. O admin não
    // tem cota de trial (manda 200/dia, como antes). A tela usa isto para
    // mostrar o bloqueio antes mesmo de abrir o formulário.
    canSend: info.active || user.is_admin === 1 || (isTrial && sends.length < TRIAL_MESSAGES),
    companiesUsed,
    companiesRemaining: info.active ? Math.max(0, companiesLimit - companiesUsed) : -1,
    companiesLimit,
    sendsRemainingToday: info.active
      ? Math.max(0, info.sendsPerDay - sentToday)
      : user.is_admin === 1
        ? Math.max(0, PLAN_SENDS_PER_DAY - sentToday)
        : Math.max(0, TRIAL_MESSAGES - sends.length),
    sendLimitPerDay: info.active ? info.sendsPerDay : user.is_admin === 1 ? PLAN_SENDS_PER_DAY : TRIAL_MESSAGES,
    discoveredCount,
    newLeads7d,
    leadsRemaining: isTrial ? Math.max(0, TRIAL_LEADS - trialLeadsUsed) : Math.max(0, companiesLimit - companiesUsed),
    // Contadores de uso do Início (números reais): no teste grátis o teto
    // é de leads com WhatsApp (1); no plano pago o teto é de empresas
    // reveladas no período do plano (150/400/800/1.200 por mês).
    leadsUsed: isTrial ? Math.min(trialLeadsUsed, TRIAL_LEADS) : companiesUsed,
    leadsLimit: isTrial ? TRIAL_LEADS : companiesLimit,
    approachReady,
    // REVERSÃO TEMPORÁRIA (2026-12-12): 1 mensagem no teste grátis
    // (o admin não tem cota: -1, ilimitado no trial).
    messagesRemaining: isTrial && user.is_admin !== 1 ? Math.max(0, TRIAL_MESSAGES - sends.length) : -1,
    responded: (statusCount.get("respondeu") ?? 0) + (statusCount.get("interessado") ?? 0) + (statusCount.get("fechado") ?? 0),
    segments: [...segGroups.counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    cities: cityRows.map((r) => ({ name: r.city, state: r.state })),
    // Motor de Evolução: leads extras já ganhos e ainda não usados. A tela
    // do Início mostra "+X leads extras" junto ao saldo quando há algum.
    // No teste grátis o saldo é 0 aqui (o teste é 1 lead cravado).
    extraLeads: isTrial && user.is_admin !== 1 ? 0 : (await getEvolution(user.id)).extra_leads ?? 0,
  });
});

// Motor de Evolução: saldo de créditos e leads extras, progresso das
// missões de hoje e se o bônus de feedback já foi liberado. A chamada
// confere as missões antes de responder, então uma missão completa hoje
// já aparece concedida aqui.
route("GET", "/api/evolution", async (req, res) => {
  const { user } = await requireUser(req);
  const { row, missions, locked } = await checkMissions(user);
  // No teste grátis o Motor fica travado (locked): os saldos vêm zerados
  // aqui (o que estiver gravado no banco não vale no teste) e a tela
  // mostra a seção como benefício do plano pago.
  sendJson(res, 200, {
    credits: locked ? 0 : row.credits ?? 0,
    extraLeads: locked ? 0 : row.extra_leads ?? 0,
    creditsToday: locked ? 0 : row.credits_earned_today ?? 0,
    creditsTodayLimit: EVOLUTION_DAY_CREDITS_LIMIT,
    creditsMonth: locked ? 0 : row.credits_earned_month ?? 0,
    creditsMonthLimit: EVOLUTION_MONTH_CREDITS_LIMIT,
    feedbackBonusGranted: locked ? false : row.feedback_bonus_granted === 1,
    locked: locked === true,
    missions,
  });
});

// ---------- Indique e ganhe ----------
//
// Recompensa decidida pelo João: 100 LEADS por indicação (não dias de
// plano). A recompensa só cai quando o indicado CONFIRMA O PAGAMENTO de
// um plano — a concessão acontece no webhook da Cakto
// (grantReferralReward), depois de activatePlanForUser. Isso evita o povo
// criar várias contas para farmar leads, problema que já existe no teste
// grátis. A ativação manual do admin NÃO concede recompensa.

const REFERRAL_REWARD_LEADS = 100;

// Código exclusivo do usuário (8 caracteres hex). Cria na hora se o
// usuário ainda não tiver; se o código colidir com o de outro usuário
// (UNIQUE), tenta outro.
async function getOrCreateReferralCode(userId) {
  const existing = await get("SELECT * FROM referral_codes WHERE user_id = ?", [userId]);
  if (existing) return existing.code;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomBytes(4).toString("hex");
    try {
      await run("INSERT INTO referral_codes (user_id, code) VALUES (?, ?)", [userId, code]);
      return code;
    } catch {
      // Código colidiu com outro usuário, ou a linha já foi criada por
      // outra requisição ao mesmo tempo: lê de novo antes de tentar outro.
      const again = await get("SELECT * FROM referral_codes WHERE user_id = ?", [userId]);
      if (again) return again.code;
    }
  }
  throw httpError(500, "Não foi possível gerar seu link agora. Tente de novo.");
}

route("GET", "/api/referral", async (req, res) => {
  const { user } = await requireUser(req);
  const code = await getOrCreateReferralCode(user.id);
  const clicksRow = await get("SELECT COUNT(*) AS n FROM referral_clicks WHERE code = ?", [code]);
  const rows = await all(
    "SELECT r.*, u.name AS referred_name FROM referrals r JOIN users u ON u.id = r.referred_user_id WHERE r.referrer_user_id = ? ORDER BY r.created_at DESC",
    [user.id],
  );
  const paidCount = rows.filter((r) => r.status === "pago").length;
  sendJson(res, 200, {
    code,
    clicks: Number(clicksRow?.n ?? 0),
    signups: rows.length,
    paidCount,
    leadsEarned: paidCount * REFERRAL_REWARD_LEADS,
    referrals: rows.map((r) => ({
      name: String(r.referred_name ?? "").split(" ")[0],
      createdAt: new Date(r.created_at).toISOString(),
      status: r.status,
    })),
  });
});

// Clique no link de indicação: SEM autenticação (quem clica ainda não tem
// conta). Código inválido devolve 200 { ok: false } sem revelar nada.
// Sem limite, qualquer um enchia a tabela de cliques e inflava a contagem
// de quem indicou: 30 cliques por IP por hora (clique de verdade é um por
// visitante; código inválido nem conta, porque não grava nada).
route("POST", "/api/ref-click", async (req, res, body) => {
  const code = String(body.code ?? "").trim().slice(0, 64);
  if (!code) return sendJson(res, 200, { ok: false });
  const row = await get("SELECT user_id FROM referral_codes WHERE code = ?", [code]);
  if (!row) return sendJson(res, 200, { ok: false });
  await checkRateLimit(`refclick-ip:${clientIp(req)}`, 30, 60 * 60 * 1000);
  await run("INSERT INTO referral_clicks (code, created_at) VALUES (?, ?)", [code, Date.now()]);
  sendJson(res, 200, { ok: true });
});

// Resgate do link de indicação: COM autenticação. Um usuário só pode ter
// um indicador, e não pode usar o próprio link.
route("POST", "/api/referral/claim", async (req, res, body) => {
  const { user } = await requireUser(req);
  const code = String(body.code ?? "").trim();
  const row = await get("SELECT * FROM referral_codes WHERE code = ?", [code]);
  if (!row) throw httpError(400, "Link de indicação inválido.");
  if (row.user_id === user.id) throw httpError(400, "Você não pode usar o seu próprio link de indicação.");
  const existing = await get("SELECT * FROM referrals WHERE referred_user_id = ?", [user.id]);
  if (existing) throw httpError(400, "Sua conta já foi indicada por alguém.");
  try {
    await run(
      "INSERT INTO referrals (referrer_user_id, referred_user_id, status, created_at, reward_granted) VALUES (?, ?, 'cadastrado', ?, 0)",
      [row.user_id, user.id, Date.now()],
    );
  } catch {
    // Corrida com outra requisição: o UNIQUE de referred_user_id travou.
    const again = await get("SELECT * FROM referrals WHERE referred_user_id = ?", [user.id]);
    if (again) throw httpError(400, "Sua conta já foi indicada por alguém.");
    throw httpError(400, "Não foi possível registrar a indicação. Tente de novo.");
  }
  sendJson(res, 200, { ok: true });
});

// Concede a recompensa da indicação quando o indicado paga um plano.
// Idempotente: só concede se a indicação ainda estiver "cadastrado" — o
// UPDATE com o status na condição trava a repetição, e os leads extras só
// somam quando ele realmente mudou a linha. Os leads caem em
// evolution.extra_leads do indicador (cria a linha dele se não existir),
// e passam a somar à cota de busca como os extras do Motor de Evolução.
async function grantReferralReward(paidUserId, now) {
  const ref = await get(
    "SELECT * FROM referrals WHERE referred_user_id = ? AND status = 'cadastrado'",
    [paidUserId],
  );
  if (!ref) return false;
  const updated = await run(
    "UPDATE referrals SET status = 'pago', paid_at = ?, reward_granted = 1 WHERE id = ? AND status = 'cadastrado'",
    [now, ref.id],
  );
  if (updated.changes === 0) return false;
  const evo = await getEvolution(ref.referrer_user_id);
  evo.extra_leads = (evo.extra_leads ?? 0) + REFERRAL_REWARD_LEADS;
  await saveEvolution(evo);
  return true;
}

// Prévia da busca sem gastar cota nem salvar nada: só conta os números
// reais do cartão de progresso da busca (lugares analisados, já salvos e
// sem celular desta busca). Respeita o mesmo limite mensal de empresas do
// plano pago da busca de verdade, para o erro aparecer antes da animação.
route("POST", "/api/search-preview", async (req, res, body) => {
  const { user } = await requireUser(req);
  const city = String(body.city ?? "");
  const state = String(body.state ?? "");
  const segments = Array.isArray(body.segments) ? body.segments.map(String).slice(0, 12) : [];
  // Filtros "Aprimorar busca" (mesmos da busca abaixo): withSite inclui
  // empresas com site próprio, onlyNoSite restringe a só sem site e
  // noWhatsApp restringe a empresas sem celular. onlyNoSite vence withSite
  // quando os dois vêm marcados.
  const withSite = body.withSite === true;
  const onlyNoSite = body.onlyNoSite === true;
  const noWhatsApp = body.noWhatsApp === true;
  const info = planInfoOf(user);
  const isTrial = !info.active;
  const isAdmin = user.is_admin === 1;
  const discoveredCount = isTrial && !isAdmin ? await countDiscovered(user.id) : await countDiscoveredMobile(user.id);
  // Motor: extras só no plano pago; no teste de 1 lead o extra é 0.
  const extraLeads = isAdmin || isTrial ? 0 : ((await getEvolution(user.id)).extra_leads ?? 0);
  let allowed = 10;
  if (isTrial && !isAdmin) allowed = Math.min(allowed, Math.max(0, TRIAL_LEADS - discoveredCount) + extraLeads);
  // Plano pago: a cota é mensal, de empresas com WhatsApp reveladas no
  // período. Sem saldo (nem extras), a prévia já barra antes da animação
  // da busca.
  if (info.active && !isAdmin) {
    const companiesUsed = await countDiscoveredMobile(user.id, info.periodStart ?? 0);
    const remaining = Math.max(0, info.companiesPerPeriod - companiesUsed);
    if (remaining + extraLeads <= 0) throw httpError(400, planLimitMessage(info));
    allowed = Math.min(allowed, remaining + extraLeads);
  }
  // Contagens no banco (mesmas regras da prévia antiga): empresas que
  // casam com os filtros, quantas já foram salvas, quantas novas têm
  // celular e quantas novas não têm. "Sem WhatsApp" procura só empresas
  // com telefone fixo (para ligar): empresa sem telefone nenhum não serve
  // nem para ligar, e as de fixo não entram em "ignoradas".
  const segGroups = segments.length > 0 ? await loadSegmentGroups(user.id) : null;
  const filters = searchFilterClauses({ city, state, segments, withSite, onlyNoSite }, segGroups);
  const from = "FROM companies c LEFT JOIN user_leads ul ON ul.company_id = c.id AND ul.user_id = ?";
  const baseWhere = "(c.owner_user_id IS NULL OR c.owner_user_id = ?)";
  const baseParams = [user.id, user.id];
  const filterSql = filters.where.length > 0 ? ` AND ${filters.where.join(" AND ")}` : "";
  const kindSql = phoneKindSql(effectiveDigitsSql());
  const countWhere = async (extra) => {
    const row = await get(
      `SELECT COUNT(*) AS n ${from} WHERE ${baseWhere}${filterSql}${extra}`,
      [...baseParams, ...filters.params],
    );
    return Number(row?.n ?? 0);
  };
  const matching = await countWhere("");
  const alreadySaved = await countWhere(" AND ul.discovered_at IS NOT NULL");
  const newMobile = await countWhere(` AND ul.discovered_at IS NULL AND ${kindSql} = 'mobile'`);
  const newNonMobile = await countWhere(` AND ul.discovered_at IS NULL AND COALESCE(${kindSql}, 'none') <> 'mobile'`);
  const landlineNew = noWhatsApp
    ? await countWhere(` AND ul.discovered_at IS NULL AND ${kindSql} = 'landline'`)
    : 0;
  const wouldFind = Math.min(noWhatsApp ? landlineNew : newMobile, allowed);
  sendJson(res, 200, {
    matching,
    wouldFind,
    alreadySaved,
    noMobileNew: noWhatsApp ? 0 : newNonMobile,
  });
});

route("POST", "/api/search", async (req, res, body) => {
  const { user } = await requireUser(req);
  const city = String(body.city ?? "");
  const state = String(body.state ?? "");
  const segments = Array.isArray(body.segments) ? body.segments.map(String).slice(0, 12) : [];
  const limit = Math.min(10, Math.max(1, Number(body.limit ?? 10) || 10));
  // Filtros "Aprimorar busca" (mesmos da prévia acima).
  const withSite = body.withSite === true;
  const onlyNoSite = body.onlyNoSite === true;
  const noWhatsApp = body.noWhatsApp === true;
  const info = planInfoOf(user);
  const isTrial = !info.active;
  const isAdmin = user.is_admin === 1;
  const discoveredCount = isTrial && !isAdmin ? await countDiscovered(user.id) : await countDiscoveredMobile(user.id);
  // Motor: extras só no plano pago; no teste de 1 lead o extra é 0.
  const evo = isAdmin || isTrial ? null : await getEvolution(user.id);
  const extraLeads = evo?.extra_leads ?? 0;
  let allowed = limit;
  let cappedByTrial = false;
  let remainingCap = Infinity;
  if (isTrial && !isAdmin) {
    remainingCap = Math.max(0, TRIAL_LEADS - discoveredCount);
    allowed = Math.min(allowed, remainingCap + extraLeads);
    if (allowed < limit) cappedByTrial = true;
  }
  // Plano pago: a cota é mensal, de empresas com WhatsApp reveladas no
  // período. Bateu o teto (e sem extras), a busca é bloqueada no servidor.
  let companiesRemaining = -1;
  if (info.active && !isAdmin) {
    const companiesUsed = await countDiscoveredMobile(user.id, info.periodStart ?? 0);
    companiesRemaining = Math.max(0, info.companiesPerPeriod - companiesUsed);
    remainingCap = companiesRemaining;
    if (companiesRemaining + extraLeads <= 0) throw httpError(400, planLimitMessage(info));
    allowed = Math.min(allowed, companiesRemaining + extraLeads);
  }
  // Padrão, só vira lead empresa sem site ou com site fraco E com celular:
  // site próprio não entra em buscas novas e fixo não consome a cota de
  // leads com WhatsApp (a cota conta só leads com celular, como
  // countDiscoveredMobile acima). Os filtros "Aprimorar busca" afrouxam
  // isso por escolha do usuário: withSite inclui site próprio (para vender
  // a reforma do site) e noWhatsApp procura só empresas com telefone fixo
  // — essas aparecem com "Telefone fixo — sem WhatsApp" para ligar e NÃO
  // consomem a cota do teste (só celular conta).
  // Candidatos no banco: ainda não revelados, com os filtros da busca, na
  // ordem antiga do catálogo (cidade, nome) e limitados à cota — a busca
  // nunca mais varre o catálogo inteiro.
  const segGroups = await loadSegmentGroups(user.id);
  const filters = searchFilterClauses({ city, state, segments, withSite, onlyNoSite }, segGroups);
  const kindSql = phoneKindSql(effectiveDigitsSql());
  const candWhere = [
    "(c.owner_user_id IS NULL OR c.owner_user_id = ?)",
    "ul.discovered_at IS NULL",
    noWhatsApp ? `${kindSql} = 'landline'` : `${kindSql} = 'mobile'`,
    ...filters.where,
  ].join(" AND ");
  const candRows = await all(
    `SELECT ${COMPANY_LIST_COLS} FROM companies c LEFT JOIN user_leads ul ON ul.company_id = c.id AND ul.user_id = ? WHERE ${candWhere} ORDER BY c.city, c.name LIMIT ?`,
    [user.id, user.id, ...filters.params, allowed],
  );
  const segMap = segGroups.canonical;
  const now = Date.now();
  const found = [];
  // REVERSÃO TEMPORÁRIA (2026-12-12): o número vai na resposta também no
  // teste grátis (canSeePhone devolve true); antes, a busca devolvia só a
  // empresa (nome, segmento, cidade e que tem WhatsApp).
  const showPhone = true; // busca devolve no máximo o 1 lead do teste (ou plano/admin)
  for (const row of candRows) {
    const { c, lead: existing } = splitCompanyRow(row);
    if (existing) {
      await run("UPDATE user_leads SET discovered_at = ?, updated_at = ? WHERE id = ?", [now, now, existing.id]);
      found.push(mergeCompany(c, { ...existing, discovered_at: now }, segMap, showPhone));
    } else {
      const insertInfo = await run(
        "INSERT INTO user_leads (user_id, company_id, discovered_at, updated_at) VALUES (?, ?, ?, ?)",
        [user.id, c.id, now, now],
        { returningId: true },
      );
      const leadRow = await get("SELECT * FROM user_leads WHERE id = ?", [Number(insertInfo.lastInsertRowid)]);
      found.push(mergeCompany(c, leadRow, segMap, showPhone));
    }
  }
  // A busca fica registrada no histórico (não conta mais no limite: o
  // limite do plano pago é de empresas reveladas no mês, não de buscas).
  if (info.active) {
    await run("INSERT INTO search_log (user_id, found_count, created_at) VALUES (?, ?, ?)", [user.id, found.length, now]);
  }
  // Guarda os lugares desta busca como a "última busca" da conta: a tela
  // de leads deixa a cidade procurada em primeiro. Busca que não encontrou
  // nada novo não mexe na última busca guardada.
  if (found.length > 0) {
    const places = [...new Set(found.map((c) => `${c.city}|${c.state}`))];
    await run(
      "INSERT INTO last_searches (user_id, places, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET places = ?, updated_at = ?",
      [user.id, JSON.stringify(places), now, JSON.stringify(places), now],
    );
  }
  // totalDiscovered é o total de leads COM WHATSAPP revelados: empresa de
  // telefone fixo achada com o filtro "Sem WhatsApp" não entra na conta.
  const mobileFound = found.filter((f) => f.phoneKind === "mobile").length;
  // Motor de Evolução: o que passou da cota normal foi pago com leads
  // extras, então desconta daqui. Empresa de fixo não consome extra.
  const extraUsed = isAdmin ? 0 : Math.max(0, mobileFound - remainingCap);
  if (extraUsed > 0) {
    await run("UPDATE evolution SET extra_leads = extra_leads - ? WHERE user_id = ?", [extraUsed, user.id]);
  }
  // Revelar leads hoje pode completar a missão "Monte uma lista utilizável".
  await checkMissions(user);
  sendJson(res, 200, {
    found,
    totalDiscovered: discoveredCount + mobileFound,
    cappedByTrial,
    companiesRemaining: info.active ? Math.max(0, companiesRemaining - mobileFound) : -1,
    planExpired: info.expired,
  });
});

route("GET", "/api/companies", async (req, res, _body, query) => {
  const { user } = await requireUser(req);
  // Lista paginada (50 por vez, padrão): o catálogo inteiro nunca mais
  // viaja na resposta — cada chamada devolve no máximo 50 linhas. Os
  // filtros e a ordenação acontecem no banco; a tela passa os mesmos
  // filtros que aplicava em JS. Escopo:
  //  - padrão: todas as empresas visíveis (catálogo + importadas);
  //  - onlyDiscovered=1: só leads já revelados (Meus leads, Início,
  //    modal de venda, Conversas);
  //  - onlyLeads=1: revelados OU importados (CRM).
  // REVERSÃO TEMPORÁRIA (2026-12-12): a lista de leads vem COM o número
  // também no teste grátis (ver mergeCompany); esconder só na tela não
  // bastaria, o número vazaria na resposta da API — por isso o corte é
  // aqui, no servidor.
  const segGroups = await loadSegmentGroups(user.id);
  const f = {
    onlyDiscovered: query.get("onlyDiscovered") === "1",
    onlyLeads: query.get("onlyLeads") === "1",
    onlyMine: query.get("onlyMine") === "1",
    search: (query.get("query") ?? "").trim(),
    city: query.get("city") ?? "",
    state: query.get("state") ?? "",
    segments: query.get("segment") ? [query.get("segment")] : [],
    site: query.get("siteStatus") ?? "",
    status: query.get("status") ?? "",
    phonePresent: query.get("onlyWithPhone") === "1",
    favorite: query.get("onlyFavorites") === "1",
    sort: query.get("sort") ?? "",
    page: query.get("page") ?? "1",
    limit: query.get("limit") ?? "50",
  };
  // Lugares ("Cidade|UF") da busca mais recente da conta que encontrou
  // leads, para a tela de leads deixar essa cidade em primeiro. O pin só
  // vale quando a tela pede (pin=1): o CRM ordena sem pinar.
  const lastRow = await get("SELECT places, updated_at FROM last_searches WHERE user_id = ?", [user.id]);
  let lastSearchPlaces = [];
  try {
    const parsed = JSON.parse(lastRow?.places ?? "[]");
    if (Array.isArray(parsed)) lastSearchPlaces = parsed.filter((p) => typeof p === "string");
  } catch {
    lastSearchPlaces = [];
  }
  if (query.get("pin") === "1" && lastSearchPlaces.length > 0) f.pinPlaces = lastSearchPlaces;
  const showPhone = await phoneVisibility(user);
  const page = await listCompanies(user.id, f, segGroups.canonical, showPhone, segGroups);
  // Contador da última busca: quantos leads foram revelados no instante
  // da busca mais recente (no máximo 10 por busca). O selo "Última busca"
  // só vale para esses leads (mesmo discovered_at), não para todos os
  // leads da cidade — antes, todo lead da cidade ganhava o selo.
  let lastSearchCount = 0;
  if (lastRow?.updated_at) {
    const row = await get("SELECT COUNT(*) AS n FROM user_leads WHERE user_id = ? AND discovered_at = ?", [user.id, lastRow.updated_at]);
    lastSearchCount = Number(row?.n ?? 0);
  }
  sendJson(res, 200, {
    companies: page.companies,
    total: page.total,
    page: page.page,
    limit: page.limit,
    pages: page.pages,
    lastSearchPlaces,
    lastSearchAt: lastRow?.updated_at ?? null,
    lastSearchCount,
  });
});

route("POST", "/api/leads/:companyId", async (req, res, body, _query, params) => {
  const { user } = await requireUser(req);
  const companyId = Number(params.companyId);
  if (!Number.isInteger(companyId) || companyId <= 0) throw httpError(400, "Empresa inválida.");
  // A empresa tem que existir e ser visível para quem chama (catálogo ou
  // importada por ele): antes, qualquer id criava uma linha de lead — até
  // de empresa importada por outro usuário ou de empresa que nem existe
  // (nesse caso o banco devolvia 500). Mesmo padrão do /api/send.
  const company = await get("SELECT * FROM companies WHERE id = ?", [companyId]);
  if (!company || (company.owner_user_id !== null && company.owner_user_id !== user.id)) {
    throw httpError(404, "Empresa não encontrada.");
  }
  // CRM: os 7 status válidos (Novo lead, Qualificado, Primeiro contato,
  // Respondeu, Fechado, Perdido — Respondeu inclui Interessado). Status
  // fora desta lista é recusado com 400.
  const LEAD_STATUSES = ["nao_contatado", "qualificado", "contatado", "respondeu", "interessado", "fechado", "perdido"];
  if (body.status !== undefined && !LEAD_STATUSES.includes(String(body.status))) {
    throw httpError(400, "Status inválido.");
  }
  // CRM: próximo contato em ms (ou null para limpar). Tem que ser número.
  let nextContact;
  if (body.nextContact !== undefined) {
    if (body.nextContact === null) {
      nextContact = null;
    } else {
      const n = Number(body.nextContact);
      if (!Number.isFinite(n) || n <= 0) throw httpError(400, "Data do próximo contato inválida.");
      nextContact = Math.trunc(n);
    }
  }
  let phoneOverride;
  if (body.phone !== undefined) {
    if (body.phone === null || String(body.phone).trim() === "") {
      phoneOverride = null;
    } else {
      const normalized = normalizePhone(String(body.phone));
      if (!normalized) throw httpError(400, "Número inválido. Use DDD + número, por exemplo 31 99999-9999.");
      phoneOverride = `+${normalized}`;
    }
  }
  const current = await get(
    "SELECT * FROM user_leads WHERE user_id = ? AND company_id = ?",
    [user.id, companyId],
  );
  const values = {
    status: body.status ?? current?.status ?? "nao_contatado",
    notes: body.notes ?? current?.notes ?? "",
    favorite: body.favorite !== undefined ? (body.favorite ? 1 : 0) : (current?.favorite ?? 0),
    phoneOverride: phoneOverride !== undefined ? phoneOverride : (current?.phone_override ?? null),
    nextContact: nextContact !== undefined ? nextContact : (current?.next_contact ?? null),
  };
  const now = Date.now();
  const statusChanged = Boolean(current) && body.status !== undefined && String(body.status) !== current.status;
  if (current) {
    await run(
      "UPDATE user_leads SET status = ?, notes = ?, favorite = ?, phone_override = ?, next_contact = ?, updated_at = ? WHERE id = ?",
      [values.status, String(values.notes).slice(0, 1000), values.favorite, values.phoneOverride, values.nextContact, now, current.id],
    );
  } else {
    await run(
      "INSERT INTO user_leads (user_id, company_id, status, notes, favorite, phone_override, next_contact, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [user.id, companyId, values.status, String(values.notes).slice(0, 1000), values.favorite, values.phoneOverride, values.nextContact, now],
    );
  }
  // Motor de Evolução: mudança de etapa de verdade conta para a missão
  // "Mantenha o funil vivo". Só mudar nota ou favorito não conta.
  if (statusChanged) {
    await run(
      "INSERT INTO lead_activity (user_id, company_id, action, created_at) VALUES (?, ?, 'stage_change', ?)",
      [user.id, companyId, now],
    );
    await checkMissions(user);
  }
  sendJson(res, 200, { ok: true });
});

// CRM: histórico do lead — mudanças de etapa, lead adicionado e envios
// no WhatsApp, mais recentes primeiro. Só do próprio usuário e só de
// empresa visível a ele (catálogo ou importada por ele).
route("GET", "/api/leads/:companyId/activity", async (req, res, _body, _query, params) => {
  const { user } = await requireUser(req);
  const companyId = Number(params.companyId);
  if (!Number.isInteger(companyId) || companyId <= 0) throw httpError(400, "Empresa inválida.");
  const company = await get("SELECT * FROM companies WHERE id = ?", [companyId]);
  if (!company || (company.owner_user_id !== null && company.owner_user_id !== user.id)) {
    throw httpError(404, "Empresa não encontrada.");
  }
  const activityRows = await all(
    "SELECT action, created_at FROM lead_activity WHERE user_id = ? AND company_id = ? ORDER BY created_at DESC, id DESC LIMIT 50",
    [user.id, companyId],
  );
  const sendRows = await all(
    "SELECT created_at FROM send_log WHERE user_id = ? AND company_id = ? ORDER BY created_at DESC, id DESC LIMIT 50",
    [user.id, companyId],
  );
  const activities = [
    ...activityRows.map((r) => ({
      type: r.action === "lead_added" ? "added" : "stage",
      text: r.action === "lead_added" ? "Lead adicionado" : "Mudou de etapa",
      at: new Date(r.created_at).toISOString(),
    })),
    ...sendRows.map((r) => ({
      type: "send",
      text: "Mensagem enviada no WhatsApp",
      at: new Date(r.created_at).toISOString(),
    })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  sendJson(res, 200, { activities });
});

// Exclui o lead da lista do usuário: some de Meus leads. Se a empresa foi
// importada por ele (não é do catálogo real), é apagada de vez.
route("DELETE", "/api/leads/:companyId", async (req, res, _body, _query, params) => {
  const { user } = await requireUser(req);
  const companyId = Number(params.companyId);
  if (!Number.isInteger(companyId) || companyId <= 0) throw httpError(400, "Empresa inválida.");
  const info = await run("DELETE FROM user_leads WHERE user_id = ? AND company_id = ?", [user.id, companyId]);
  const company = await get("SELECT * FROM companies WHERE id = ?", [companyId]);
  if (company && company.owner_user_id !== null && company.owner_user_id === user.id) {
    // A empresa importada some de vez, mas as linhas que apontam para ela
    // (atividades e envios do próprio usuário) travariam o DELETE com
    // FOREIGN KEY: apagam junto com o lead. Vendas vinculadas não somem
    // (é registro de dinheiro): só desvinculam e viram "venda sem lead".
    await run("DELETE FROM lead_activity WHERE user_id = ? AND company_id = ?", [user.id, companyId]);
    await run("DELETE FROM send_log WHERE user_id = ? AND company_id = ?", [user.id, companyId]);
    await run("UPDATE sales SET company_id = NULL WHERE user_id = ? AND company_id = ?", [user.id, companyId]);
    await run("DELETE FROM companies WHERE id = ?", [companyId]);
  }
  sendJson(res, 200, { ok: true, removed: info.changes > 0 ? 1 : 0 });
});

route("GET", "/api/templates", async (req, res) => {
  const { user } = await requireUser(req);
  const rows = await all("SELECT id, title, body FROM templates WHERE user_id = ? ORDER BY id", [user.id]);
  sendJson(res, 200, { templates: rows });
});

route("POST", "/api/templates", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 30 modelos por hora por conta: modelo é criado de vez em quando, e sem
  // limite uma conta enchia a tabela de linhas.
  await checkRateLimit(`templates-user:${user.id}`, 30, 60 * 60 * 1000);
  const title = String(body.title ?? "").trim().slice(0, 80);
  const text = String(body.body ?? "").trim().slice(0, 2000);
  if (!title || !text) throw httpError(400, "Escreva o título e o texto do modelo.");
  if (body.id) {
    await run("UPDATE templates SET title = ?, body = ? WHERE id = ? AND user_id = ?", [title, text, Number(body.id), user.id]);
    sendJson(res, 200, { id: Number(body.id) });
    return;
  }
  const info = await run(
    "INSERT INTO templates (user_id, title, body, created_at) VALUES (?, ?, ?, ?)",
    [user.id, title, text, Date.now()],
    { returningId: true },
  );
  sendJson(res, 200, { id: Number(info.lastInsertRowid) });
});

route("POST", "/api/templates/:id/delete", async (req, res, _body, _query, params) => {
  const { user } = await requireUser(req);
  await run("DELETE FROM templates WHERE id = ? AND user_id = ?", [Number(params.id), user.id]);
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/send", async (req, res, body) => {
  const { user } = await requireUser(req);
  const companyId = Number(body.companyId);
  const message = String(body.message ?? "").slice(0, 2000);
  if (!message) throw httpError(400, "Escreva a mensagem.");
  const company = await get("SELECT * FROM companies WHERE id = ?", [companyId]);
  if (!company || (company.owner_user_id !== null && company.owner_user_id !== user.id)) {
    throw httpError(404, "Empresa não encontrada.");
  }
  const info = planInfoOf(user);
  // REVERSÃO TEMPORÁRIA (João, 2026-12-12): o teste grátis tem 10
  // mensagens, contadas no servidor (send_log). Só bloqueia quando as 10
  // acabarem (403 trial_messages_used). Quando a promoção acabar, voltar
  // para o bloqueio plan_required aqui (teste grátis não envia nada).
  if (!info.active && user.is_admin !== 1) {
    const trialSends = await trialSendsCount(user.id);
    if (trialSends >= TRIAL_MESSAGES) {
      throw httpError(403, "Você usou a mensagem do teste grátis. Assine um plano a partir de R$ 10 para continuar mandando.", "trial_messages_used");
    }
    const visibleId = await trialVisibleCompanyId(user);
    if (company.owner_user_id !== user.id && company.id !== visibleId) {
      throw httpError(403, "No teste grátis você manda mensagem só para o seu 1 lead. Assine um plano a partir de R$ 10 para continuar.", "plan_required");
    }
  }
  const lead = await get(
    "SELECT * FROM user_leads WHERE user_id = ? AND company_id = ?",
    [user.id, company.id],
  );
  const phone = lead?.phone_override ?? company.phone;
  if (!phone) throw httpError(400, "Esta empresa não tem telefone real cadastrado.");
  if (phoneKindOf(phone) === "landline") {
    throw httpError(400, "Este número é um telefone fixo e não tem WhatsApp. Ligue para a empresa pelo número exibido no cartão.");
  }
  const sentToday = await sendsTodayCount(user.id);
  if (sentToday >= PLAN_SENDS_PER_DAY) {
    throw httpError(
      400,
      `Você atingiu o limite de ${PLAN_SENDS_PER_DAY} envios de hoje do plano ${planNameOf(info.tier)}. O limite renova amanhã.`,
    );
  }
  await run(
    "INSERT INTO send_log (user_id, company_id, company_name, phone, message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [user.id, company.id, company.name, phone, message, Date.now()],
  );
  const newStatus = !lead || lead.status === "nao_contatado" ? "contatado" : lead.status;
  const now = Date.now();
  if (lead) {
    await run("UPDATE user_leads SET status = ?, updated_at = ? WHERE id = ?", [newStatus, now, lead.id]);
  } else {
    await run(
      "INSERT INTO user_leads (user_id, company_id, status, updated_at) VALUES (?, ?, 'contatado', ?)",
      [user.id, company.id, now],
    );
  }
  const digits = String(phone).replace(/\D/g, "");
  sendJson(res, 200, { waUrl: `https://wa.me/${digits}?text=${encodeURIComponent(message)}` });
});

route("GET", "/api/history", async (req, res) => {
  const { user } = await requireUser(req);
  const rows = await all("SELECT * FROM send_log WHERE user_id = ? ORDER BY id DESC LIMIT 100", [user.id]);
  // REVERSÃO TEMPORÁRIA (2026-12-12): o histórico mostra o número também
  // no teste grátis (canSeePhone devolve true); antes, uma conta que pagou
  // e venceu ainda teria os envios antigos no histórico sem o número.
  const visibleId = await trialVisibleCompanyId(user);
  const showAll = canSeePhone(user);
  sendJson(res, 200, {
    entries: rows.map((r) => ({
      id: r.id,
      companyId: r.company_id,
      companyName: r.company_name,
      phone: showAll || (visibleId !== null && Number(r.company_id) === visibleId) ? r.phone : null,
      message: r.message,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  });
});

// ---------- Minhas vendas ----------
// Só dados digitados pelo usuário: nada aqui inventa receita nem preenche
// valores de exemplo. Tudo é filtrado por user_id.

function salesRange(query) {
  const startOfDay = (d) => {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x.getTime();
  };
  const endOfDay = (d) => startOfDay(d) + 86400000;
  const now = new Date();
  const period = query.get("period") || "30";
  if (period === "hoje") return { from: startOfDay(now), to: endOfDay(now) };
  if (period === "custom") {
    const parseDay = (s) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? "").trim());
      if (!m) return null;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
      return d;
    };
    const fromDay = parseDay(query.get("from"));
    const toDay = parseDay(query.get("to"));
    if (!fromDay || !toDay) throw httpError(400, "Escolha as duas datas do período.");
    const from = startOfDay(fromDay);
    const to = endOfDay(toDay);
    if (from >= to) throw httpError(400, "A data inicial precisa ser anterior à data final.");
    if (to - from > 366 * 86400000) throw httpError(400, "O período personalizado pode ter no máximo 1 ano.");
    return { from, to };
  }
  const days = { 7: 7, 30: 30, 90: 90 }[period] ?? 30;
  const to = endOfDay(now);
  return { from: startOfDay(now) - (days - 1) * 86400000, to };
}

function salesDayKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

route("GET", "/api/sales", async (req, res, _body, query) => {
  const { user } = await requireUser(req);
  const { from, to } = salesRange(query);
  const rows = await all(
    `SELECT s.*, c.name AS company_name FROM sales s
     LEFT JOIN companies c ON c.id = s.company_id
     WHERE s.user_id = ? AND s.sold_at >= ? AND s.sold_at < ?
     ORDER BY s.sold_at DESC, s.id DESC`,
    [user.id, from, to],
  );
  const totalCents = rows.reduce((sum, r) => sum + Number(r.value_cents ?? 0), 0);
  const count = rows.length;
  const avgCents = count ? Math.round(totalCents / count) : 0;
  const perDay = new Map();
  for (const r of rows) {
    const day = salesDayKey(r.sold_at);
    perDay.set(day, (perDay.get(day) ?? 0) + Number(r.value_cents ?? 0));
  }
  // Todos os dias do período entram no gráfico, com zero quando não houve
  // venda, para as barras ficarem espaçadas do jeito certo.
  const byDay = [];
  for (let d = from; d < to; d += 86400000) {
    const day = salesDayKey(d);
    byDay.push({ day, totalCents: perDay.get(day) ?? 0 });
  }
  sendJson(res, 200, {
    sales: rows.map((r) => ({
      id: r.id,
      description: r.description,
      valueCents: Number(r.value_cents),
      soldAt: Number(r.sold_at),
      companyId: r.company_id ?? null,
      companyName: r.company_name ?? null,
    })),
    totalCents,
    count,
    avgCents,
    byDay,
  });
});

route("POST", "/api/sales", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 60 vendas por hora por conta: venda é digitada uma a uma, e sem limite
  // uma conta enchia a tabela (e o gráfico) de linhas inventadas.
  await checkRateLimit(`sales-user:${user.id}`, 60, 60 * 60 * 1000);
  const description = String(body.description ?? "").trim().slice(0, 200);
  if (!description) throw httpError(400, "Escreva a descrição da venda.");
  const value = Number(body.value);
  if (!Number.isFinite(value) || value <= 0 || value > 99999999) {
    throw httpError(400, "Informe um valor maior que zero e menor que R$ 99.999.999,00.");
  }
  const valueCents = Math.round(value * 100);
  const soldAt = Number(body.soldAt);
  if (!Number.isInteger(soldAt) || soldAt <= 0) throw httpError(400, "Informe a data da venda.");
  if (soldAt > Date.now()) throw httpError(400, "A data da venda não pode ser no futuro.");
  let companyId = null;
  if (body.companyId !== undefined && body.companyId !== null && body.companyId !== "") {
    companyId = Number(body.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) throw httpError(400, "Empresa inválida.");
    // Só empresa do catálogo visível ou importada pelo próprio usuário:
    // empresa de outro usuário não aparece aqui e a venda é recusada.
    const company = await get(
      "SELECT id FROM companies WHERE id = ? AND (owner_user_id IS NULL OR owner_user_id = ?)",
      [companyId, user.id],
    );
    if (!company) throw httpError(400, "Empresa inválida.");
  }
  const info = await run(
    "INSERT INTO sales (user_id, company_id, description, value_cents, sold_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [user.id, companyId, description, valueCents, soldAt, Date.now()],
    { returningId: true },
  );
  sendJson(res, 200, { id: Number(info.lastInsertRowid) });
});

route("DELETE", "/api/sales/:id", async (req, res, _body, _query, params) => {
  const { user } = await requireUser(req);
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Venda inválida.");
  const info = await run("DELETE FROM sales WHERE id = ? AND user_id = ?", [id, user.id]);
  // Venda de outro usuário (ou inexistente) cai no mesmo 404: não revela
  // se a venda existe nem a quem pertence.
  if (info.changes === 0) throw httpError(404, "Venda não encontrada.");
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/import", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 10 importações por hora por conta: cada chamada pode criar 500
  // empresas + 500 linhas de atividade, então sem limite uma conta
  // sozinha inchava o banco (e o tráfego) sem parar.
  await checkRateLimit(`import-user:${user.id}`, 10, 60 * 60 * 1000);
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : [];
  if (rows.length === 0) throw httpError(400, "Nenhuma linha para importar.");
  let imported = 0;
  let skipped = 0;
  const now = Date.now();
  for (const r of rows) {
    const name = String(r.name ?? "").trim().slice(0, 160);
    if (!name) { skipped++; continue; }
    let phone = null;
    let normalized = null;
    if (String(r.phone ?? "").trim()) {
      normalized = normalizePhone(String(r.phone));
      if (!normalized) { skipped++; continue; }
      phone = `+${normalized}`;
    }
    const status =
      r.siteStatus === "site fraco" || r.siteStatus === "site próprio" ? r.siteStatus : "sem site";
    const insertInfo = await run(
      `INSERT INTO companies (owner_user_id, name, segment, address, phone, phone_digits, website, site_status, city, state, place_id, phone_source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'Importado pelo usuário', ?)`,
      [
        user.id, name, String(r.segment ?? "").slice(0, 80), String(r.address ?? "").slice(0, 240),
        // Só grava o site quando é um endereço de verdade (http...). O texto
        // "sem site" (ou qualquer outro texto) no campo do site vira null,
        // para nunca renderizar um link quebrado no card do lead.
        phone, normalized, /^https?:\/\//i.test(String(r.website ?? "").trim()) ? String(r.website).trim().slice(0, 240) : null,
        status, String(r.city ?? "").slice(0, 80), String(r.state ?? "").slice(0, 2).toUpperCase(), now,
      ],
      { returningId: true },
    );
    // Motor de Evolução: cada lead adicionado conta para a missão
    // "Mantenha o funil vivo".
    if (insertInfo.lastInsertRowid != null) {
      await run(
        "INSERT INTO lead_activity (user_id, company_id, action, created_at) VALUES (?, ?, 'lead_added', ?)",
        [user.id, Number(insertInfo.lastInsertRowid), now],
      );
    }
    imported++;
  }
  // Importar leads pode completar a missão "Mantenha o funil vivo": concede
  // na hora, sem esperar o usuário abrir o Início.
  if (imported > 0) await checkMissions(user);
  sendJson(res, 200, { imported, skipped });
});

route("GET", "/api/team", async (req, res) => {
  const { user } = await requireUser(req);
  const members = await all("SELECT id, name, email, role FROM team_members WHERE user_id = ? ORDER BY id", [user.id]);
  sendJson(res, 200, { members });
});

route("POST", "/api/team", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 20 membros por hora por conta: equipe é montada de vez em quando, e
  // sem limite uma conta enchia a tabela de linhas.
  await checkRateLimit(`team-user:${user.id}`, 20, 60 * 60 * 1000);
  const name = String(body.name ?? "").trim().slice(0, 80);
  if (name.length < 2) throw httpError(400, "Escreva o nome do membro.");
  const info = await run(
    "INSERT INTO team_members (user_id, name, email, role, created_at) VALUES (?, ?, ?, ?, ?)",
    [user.id, name, String(body.email ?? "").trim().slice(0, 120), String(body.role ?? "Vendedor").trim().slice(0, 40) || "Vendedor", Date.now()],
    { returningId: true },
  );
  sendJson(res, 200, { id: Number(info.lastInsertRowid) });
});

route("POST", "/api/team/:id/delete", async (req, res, _body, _query, params) => {
  const { user } = await requireUser(req);
  await run("DELETE FROM team_members WHERE id = ? AND user_id = ?", [Number(params.id), user.id]);
  sendJson(res, 200, { ok: true });
});

route("GET", "/api/settings", async (req, res) => {
  const { user } = await requireUser(req);
  const row = await get("SELECT * FROM account_settings WHERE user_id = ?", [user.id]);
  sendJson(res, 200, {
    businessName: row?.business_name ?? "",
    supportEmail: row?.support_email ?? "",
    supportWhatsapp: row?.support_whatsapp ?? "",
    pixKey: row?.pix_key ?? "",
  });
});

route("POST", "/api/settings", async (req, res, body) => {
  const { user } = await requireUser(req);
  const businessName = String(body.businessName ?? "").trim().slice(0, 80);
  const supportEmail = String(body.supportEmail ?? "").trim().slice(0, 120);
  const pixKey = String(body.pixKey ?? "").trim().slice(0, 140);
  if (supportEmail && !EMAIL_RE.test(supportEmail)) throw httpError(400, "E-mail de suporte inválido.");
  // Segurança do saque: a chave Pix do administrador é o destino do
  // dinheiro, então ela só muda na área do Administrador, na aba Saldo,
  // confirmando com a senha da conta dele. Salvar o perfil com a mesma
  // chave continua normal.
  if (user.is_admin === 1) {
    const stored = await get("SELECT pix_key FROM account_settings WHERE user_id = ?", [user.id]);
    if (pixKey !== (stored?.pix_key ?? "")) {
      throw httpError(400, "A sua chave Pix só pode ser trocada na área do Administrador, na aba Saldo, confirmando com a sua senha.");
    }
  }
  let supportWhatsapp = "";
  if (String(body.supportWhatsapp ?? "").trim()) {
    const normalized = normalizePhone(String(body.supportWhatsapp));
    if (!normalized) throw httpError(400, "WhatsApp de suporte inválido. Use DDD + número.");
    supportWhatsapp = `+${normalized}`;
  }
  await run(
    `INSERT INTO account_settings (user_id, business_name, support_email, support_whatsapp, pix_key)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET business_name = excluded.business_name,
       support_email = excluded.support_email, support_whatsapp = excluded.support_whatsapp,
       pix_key = excluded.pix_key`,
    [user.id, businessName, supportEmail, supportWhatsapp, pixKey],
  );
  sendJson(res, 200, { ok: true });
});

// ---------- suporte: conversas (mensagem original + respostas) ----------
// Uma conversa é a mensagem original (support_messages) com as respostas
// (support_replies). Status "respondida" quando a última resposta é do
// suporte; senão, "aguardando". Mensagens antigas, gravadas antes das
// respostas existirem, continuam aparecendo (só não têm respostas ainda).
async function loadSupportThreads(onlyUserId) {
  // O filtro por usuário é no SQL: antes, a função carregava TODAS as
  // conversas de suporte (com nome e e-mail de todo mundo) e filtrava em
  // JavaScript — a resposta só trazia as próprias, mas o servidor lia os
  // dados de todos a cada chamada de um usuário comum.
  const messageRows = onlyUserId
    ? await all(
        `SELECT m.*, u.name AS user_name, u.email AS user_email FROM support_messages m
         JOIN users u ON u.id = m.user_id WHERE m.user_id = ? ORDER BY m.id DESC`,
        [onlyUserId],
      )
    : await all(
        `SELECT m.*, u.name AS user_name, u.email AS user_email FROM support_messages m
         JOIN users u ON u.id = m.user_id ORDER BY m.id DESC`,
      );
  const filtered = messageRows;
  if (filtered.length === 0) return [];
  const ids = filtered.map((r) => r.id);
  const replyRows = await all(
    `SELECT * FROM support_replies WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`,
    ids,
  );
  const repliesByMessage = new Map();
  for (const r of replyRows) {
    const list = repliesByMessage.get(r.message_id) ?? [];
    list.push({
      id: r.id,
      authorRole: r.author_role,
      body: r.body,
      createdAt: new Date(r.created_at).toISOString(),
    });
    repliesByMessage.set(r.message_id, list);
  }
  return filtered.map((r) => {
    const replies = repliesByMessage.get(r.id) ?? [];
    const last = replies[replies.length - 1];
    return {
      id: r.id,
      userId: r.user_id,
      userName: r.user_name,
      userEmail: r.user_email,
      subject: r.subject,
      body: r.body,
      createdAt: new Date(r.created_at).toISOString(),
      status: last && last.authorRole === "suporte" ? "respondida" : "aguardando",
      replies,
    };
  });
}

route("POST", "/api/support", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 10 mensagens por hora por conta: suporte é conversa, não rajada — sem
  // limite uma conta enchia a caixa de entrada do administrador.
  await checkRateLimit(`support-user:${user.id}`, 10, 60 * 60 * 1000);
  const subject = String(body.subject ?? "").trim().slice(0, 120);
  const text = String(body.body ?? "").trim().slice(0, 2000);
  if (subject.length < 2 || text.length < 5) throw httpError(400, "Escreva o assunto e a mensagem.");
  await run(
    "INSERT INTO support_messages (user_id, subject, body, created_at) VALUES (?, ?, ?, ?)",
    [user.id, subject, text, Date.now()],
  );
  sendJson(res, 200, { ok: true });
});

// Conversas de suporte da própria conta: cada usuário só vê as suas.
route("GET", "/api/support", async (req, res) => {
  const { user } = await requireUser(req);
  sendJson(res, 200, { threads: await loadSupportThreads(user.id) });
});

// Responde dentro de uma conversa: o admin responde a qualquer conversa; o
// usuário, só às suas próprias (a separação é conferida aqui, no servidor).
route("POST", "/api/support/:id/reply", async (req, res, body, _query, params) => {
  const { user } = await requireUser(req);
  // 30 respostas por hora por conta: conversa de suporte, com folga.
  await checkRateLimit(`support-reply-user:${user.id}`, 30, 60 * 60 * 1000);
  const messageId = Number(params.id);
  if (!Number.isInteger(messageId) || messageId <= 0) throw httpError(400, "Conversa inválida.");
  const text = String(body.body ?? "").trim().slice(0, 2000);
  if (text.length < 1) throw httpError(400, "Escreva a resposta antes de enviar.");
  const message = await get("SELECT * FROM support_messages WHERE id = ?", [messageId]);
  if (!message) throw httpError(404, "Essa conversa de suporte não existe mais.");
  const isAdmin = user.is_admin === 1;
  if (!isAdmin && message.user_id !== user.id) {
    throw httpError(403, "Você só pode responder nas suas próprias conversas de suporte.");
  }
  await run(
    "INSERT INTO support_replies (message_id, author_user_id, author_role, body, created_at) VALUES (?, ?, ?, ?, ?)",
    [message.id, user.id, isAdmin ? "suporte" : "usuario", text, Date.now()],
  );
  sendJson(res, 200, { ok: true });
});

// Todas as conversas de suporte, só para o administrador ler e responder.
route("GET", "/api/admin/support", async (req, res) => {
  await requireAdmin(req);
  sendJson(res, 200, { threads: await loadSupportThreads() });
});

route("POST", "/api/feedback", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 5 feedbacks por hora por conta: feedback é raro, e sem limite uma
  // conta enchia a tabela (o bônus de +10 leads já é uma única vez).
  await checkRateLimit(`feedback-user:${user.id}`, 5, 60 * 60 * 1000);
  const text = String(body.body ?? "").trim().slice(0, 2000);
  if (text.length < 3) throw httpError(400, "Escreva seu feedback.");
  await run(
    "INSERT INTO feedback_entries (user_id, body, created_at) VALUES (?, ?, ?)",
    [user.id, text, Date.now()],
  );
  // Bônus de feedback do Motor de Evolução: um feedback de verdade (20 ou
  // mais caracteres) libera +10 leads extras, uma única vez por conta.
  // No teste grátis o bônus não vale (o teste é 1 lead cravado, decisão
  // 2026-12-13): o feedback é registrado do mesmo jeito, mas nada é
  // concedido — nem o marcador, para a conta poder ganhar depois que
  // assinar um plano.
  const isTrial = !planInfoOf(user).active && user.is_admin !== 1;
  if (text.length >= FEEDBACK_BONUS_MIN_CHARS && !isTrial) {
    const evo = await getEvolution(user.id);
    if (evo.feedback_bonus_granted !== 1) {
      await run(
        "UPDATE evolution SET extra_leads = extra_leads + ?, feedback_bonus_granted = 1 WHERE user_id = ?",
        [FEEDBACK_BONUS_LEADS, user.id],
      );
    }
  }
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/payment-requests", async (req, res, body) => {
  const { user } = await requireUser(req);
  if (planInfoOf(user).active) {
    throw httpError(400, "Seu plano já está ativo. Se quiser renovar, fale com o suporte.");
  }
  const pending = await get(
    "SELECT id FROM payment_requests WHERE user_id = ? AND status = 'pendente'",
    [user.id],
  );
  if (pending) {
    throw httpError(400, "Você já tem um pedido aguardando confirmação. Aguarde o administrador conferir o pagamento.");
  }
  const tier = validTier(body.tier);
  const material = body.material === true;
  const payerName = String(body.payerName ?? "").trim().slice(0, 80);
  if (payerName.length < 2) throw httpError(400, "Escreva o nome de quem pagou.");
  const payerPhone = String(body.payerPhone ?? "").trim().slice(0, 30);
  const totalCents = PLAN_TOTAL_CENTS[tier] + (material ? MATERIAL_CENTS : 0);
  const info = await run(
    "INSERT INTO payment_requests (user_id, payer_name, payer_phone, tier, material, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [user.id, payerName, payerPhone, tier, material ? 1 : 0, totalCents, Date.now()],
    { returningId: true },
  );
  sendJson(res, 200, { id: Number(info.lastInsertRowid), totalCents });
});

route("GET", "/api/my-payment-requests", async (req, res) => {
  const { user } = await requireUser(req);
  const rows = await all("SELECT * FROM payment_requests WHERE user_id = ? ORDER BY id DESC", [user.id]);
  sendJson(res, 200, { requests: rows.map((r) => mergePayment(r, user)) });
});

// ---------- Mercado Pago ----------

route("GET", "/api/mp/status", async (req, res) => {
  await requireUser(req);
  const accessToken = await loadMpToken();
  sendJson(res, 200, { connected: accessToken.trim().length > 0 });
});

route("POST", "/api/mp/pix", async (req, res, body) => {
  const { user } = await requireUser(req);
  // 10 cobranças Pix por hora por conta: cada chamada cria uma linha e
  // chama a API do Mercado Pago, então sem limite uma conta enchia a
  // tabela de cobranças "criando" e martelava o Mercado Pago.
  await checkRateLimit(`mp-pix-user:${user.id}`, 10, 60 * 60 * 1000);
  if (planInfoOf(user).active) {
    throw httpError(400, "Seu plano já está ativo e dentro da validade. Se quiser renovar, fale com o suporte.");
  }
  const accessToken = await loadMpToken();
  if (!accessToken) {
    throw httpError(400, "O Mercado Pago ainda não está conectado. Use a chave Pix direta nesta tela.");
  }
  const tier = validTier(body.tier);
  const material = body.material === true;
  const payerName = String(body.payerName ?? "").trim().slice(0, 80);
  if (payerName.length < 2) throw httpError(400, "Escreva seu nome completo para gerar o Pix.");
  const docDigits = String(body.payerDoc ?? "").replace(/\D/g, "");
  if (docDigits.length !== 11 && docDigits.length !== 14) {
    throw httpError(400, "Confira o CPF ou CNPJ: são 11 dígitos (CPF) ou 14 dígitos (CNPJ).");
  }
  const payerPhone = String(body.payerPhone ?? "").trim().slice(0, 30);
  const totalCents = PLAN_TOTAL_CENTS[tier] + (material ? MATERIAL_CENTS : 0);
  // O CPF ou CNPJ vai só para o Mercado Pago gerar a cobrança e não fica
  // guardado no WebHunter: a tabela mp_payments não tem coluna de documento.
  const info = await run(
    "INSERT INTO mp_payments (user_id, tier, material, total_cents, payer_name, payer_phone, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'criando', ?)",
    [user.id, tier, material ? 1 : 0, totalCents, payerName, payerPhone, Date.now()],
    { returningId: true },
  );
  const rowId = Number(info.lastInsertRowid);
  if (!rowId) throw httpError(400, "Não foi possível gerar o Pix. Tente de novo.");
  const firstName = payerName.split(/\s+/)[0] ?? payerName;
  const idem = randomBytes(32).toString("hex");
  const mpRes = await mpRequest({
    method: "POST",
    path: "/v1/payments",
    accessToken,
    idempotencyKey: idem,
    bodyJson: JSON.stringify({
      transaction_amount: totalCents / 100,
      description: `WebHunter plano ${planNameOf(tier)} 30 dias${material ? " + material Como vender sites com IA" : ""}`,
      payment_method_id: "pix",
      external_reference: `webhunter-mp-${rowId}`,
      payer: {
        email: user.email,
        first_name: firstName,
        identification: {
          type: docDigits.length === 11 ? "CPF" : "CNPJ",
          number: docDigits,
        },
      },
    }),
  });
  const json = parseMpJson(mpRes.bodyText);
  const poi = json && typeof json.point_of_interaction === "object" && json.point_of_interaction !== null
    ? json.point_of_interaction
    : null;
  const td = poi && typeof poi.transaction_data === "object" && poi.transaction_data !== null
    ? poi.transaction_data
    : null;
  const qrCode = typeof td?.qr_code === "string" ? td.qr_code : "";
  const qrCodeBase64 = typeof td?.qr_code_base64 === "string" ? td.qr_code_base64 : "";
  const ticketUrl = typeof td?.ticket_url === "string" ? td.ticket_url : "";
  const mpId = json && (typeof json.id === "number" || typeof json.id === "string") ? String(json.id) : "";
  if (mpRes.status !== 201 || !mpId || !qrCode) {
    await run("UPDATE mp_payments SET status = 'falhou' WHERE id = ?", [rowId]);
    throw httpError(400, mpErrorMessage(mpRes.status, json, "O Mercado Pago não gerou a cobrança Pix."));
  }
  await run("UPDATE mp_payments SET status = 'pendente', mp_payment_id = ? WHERE id = ?", [mpId, rowId]);
  sendJson(res, 200, { id: rowId, qrCode, qrCodeBase64, ticketUrl, totalCents });
});

route("POST", "/api/mp/pix/:id/check", async (req, res, _body, _query, params) => {
  const { user } = await requireUser(req);
  await ensurePaymentRequestsSourceColumn();
  const payment = await get("SELECT * FROM mp_payments WHERE id = ?", [Number(params.id)]);
  if (!payment || payment.user_id !== user.id) {
    throw httpError(404, "Cobrança não encontrada nesta conta.");
  }
  if (payment.status === "aprovado") {
    return sendJson(res, 200, { status: "aprovado", planActive: planInfoOf(user).active });
  }
  if (!payment.mp_payment_id) {
    return sendJson(res, 200, { status: payment.status, planActive: false });
  }
  const accessToken = await loadMpToken();
  if (!accessToken) return sendJson(res, 200, { status: payment.status, planActive: false });
  const mpRes = await mpRequest({
    method: "GET",
    path: `/v1/payments/${payment.mp_payment_id}`,
    accessToken,
  });
  const json = parseMpJson(mpRes.bodyText);
  if (mpRes.status !== 200 || !json) {
    // Falha de consulta não muda nada: segue pendente e a tela tenta de novo.
    return sendJson(res, 200, { status: payment.status, planActive: planInfoOf(user).active });
  }
  const mpStatus = typeof json.status === "string" ? json.status : "";
  if (mpStatus === "approved") {
    const now = Date.now();
    await ensureMpPaymentsNetColumn();
    const netCents = mpNetReceivedCents(json);
    if (netCents !== null) {
      // Grava o líquido recebido: é ele que alimenta o saldo do livro-caixa.
      await run("UPDATE mp_payments SET status = 'aprovado', confirmed_at = ?, net_amount_cents = ? WHERE id = ?", [now, netCents, payment.id]);
    } else {
      await run("UPDATE mp_payments SET status = 'aprovado', confirmed_at = ? WHERE id = ?", [now, payment.id]);
    }
    await activatePlanForUser(user.id, payment.tier, payment.material === 1);
    // Entra no histórico de vendas do administrador como pedido confirmado,
    // para a receita e a aba Pagamentos contarem também o que veio do
    // Mercado Pago.
    await run(
      "INSERT INTO payment_requests (user_id, payer_name, payer_phone, tier, material, total_cents, status, source, decided_at, decided_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'confirmado', 'mercado-pago', ?, NULL, ?)",
      [user.id, payment.payer_name, payment.payer_phone, payment.tier, payment.material, payment.total_cents, now, now],
    );
    return sendJson(res, 200, { status: "aprovado", planActive: true });
  }
  if (mpStatus === "cancelled" || mpStatus === "refunded" || mpStatus === "charged_back") {
    await run("UPDATE mp_payments SET status = 'cancelado' WHERE id = ?", [payment.id]);
    return sendJson(res, 200, { status: "cancelado", planActive: false });
  }
  if (mpStatus === "expired") {
    await run("UPDATE mp_payments SET status = 'expirado' WHERE id = ?", [payment.id]);
    return sendJson(res, 200, { status: "expirado", planActive: false });
  }
  sendJson(res, 200, { status: "pendente", planActive: planInfoOf(user).active });
});

// ---------- Kiwify (alternativa desativada) ----------
//
// A Kiwify foi o pagamento do WebHunter até 2026-12-06; o pagamento atual
// é a Cakto (seção abaixo). O código da Kiwify continua inteiro e dormente:
// o cliente pagava no checkout da Kiwify (o Pix era recebido no nome da
// Kiwify, não no nome pessoal do dono) e a Kiwify avisava este servidor
// por webhook quando o pedido era aprovado. O Mercado Pago continua no
// código como alternativa desativada (rotas /api/mp/* e a parte dele na
// aba Saldo), sem aparecer na tela de pagamento. Para voltar atrás, basta
// trocar a tela de pagamento de volta — nada da Kiwify foi apagado.
//
// Configuração (tabela kiwify_settings, preenchida pelo administrador na aba
// Saldo; passo a passo em KIWIFY-SETUP.md): 4 links de checkout (Pro, Pro +
// kit, Ultra, Ultra + kit), os 4 ids de produto correspondentes (para
// identificar o plano no webhook) e o segredo (token) do webhook. Sem eles,
// o checkout devolve erro e o webhook recusa tudo.
//
// Segurança do webhook (documentação oficial da Kiwify,
// docs.kiwify.com.br — "Receber e validar webhooks"): a Kiwify acrescenta à
// URL o parâmetro `signature`, um HMAC-SHA1 em hexadecimal calculado sobre o
// corpo da requisição exatamente como chegou, com o token do webhook como
// chave. Nunca calcular sobre o JSON depois de parse + serializar de novo.

async function loadKiwifySettings() {
  const row = await get("SELECT * FROM kiwify_settings WHERE id = 1");
  return {
    webhookToken: row?.webhook_token ?? "",
    checkoutPro: row?.checkout_pro ?? "",
    checkoutProKit: row?.checkout_pro_kit ?? "",
    checkoutUltra: row?.checkout_ultra ?? "",
    checkoutUltraKit: row?.checkout_ultra_kit ?? "",
    productPro: row?.product_pro ?? "",
    productProKit: row?.product_pro_kit ?? "",
    productUltra: row?.product_ultra ?? "",
    productUltraKit: row?.product_ultra_kit ?? "",
  };
}

async function saveKiwifySettings(s) {
  const params = [
    s.webhookToken, s.checkoutPro, s.checkoutProKit, s.checkoutUltra, s.checkoutUltraKit,
    s.productPro, s.productProKit, s.productUltra, s.productUltraKit,
  ];
  const existing = await get("SELECT id FROM kiwify_settings WHERE id = 1");
  if (existing) {
    await run(
      "UPDATE kiwify_settings SET webhook_token = ?, checkout_pro = ?, checkout_pro_kit = ?, checkout_ultra = ?, checkout_ultra_kit = ?, product_pro = ?, product_pro_kit = ?, product_ultra = ?, product_ultra_kit = ? WHERE id = 1",
      params,
    );
  } else {
    await run(
      "INSERT INTO kiwify_settings (id, webhook_token, checkout_pro, checkout_pro_kit, checkout_ultra, checkout_ultra_kit, product_pro, product_pro_kit, product_ultra, product_ultra_kit) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params,
    );
  }
}

// Migração leve para bancos já existentes: coluna source em
// payment_requests (de onde veio a venda: kiwify, mercado-pago ou manual).
async function ensurePaymentRequestsSourceColumn() {
  if (usingPostgres) {
    await run("ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT ''");
  } else {
    const cols = await all("PRAGMA table_info(payment_requests)");
    if (!cols.some((c) => c.name === "source")) {
      await run("ALTER TABLE payment_requests ADD COLUMN source TEXT NOT NULL DEFAULT ''");
    }
  }
}

// Link de checkout da Kiwify para o plano escolhido, com os dados da conta
// pré-preenchidos (parâmetros documentados: email, name) e o id do usuário
// em s1, que volta no webhook (TrackingParameters) para amarrar o pedido à
// conta mesmo se o comprador trocar o e-mail no checkout.
route("GET", "/api/kiwify/checkout", async (req, res, _body, query) => {
  const { user } = await requireUser(req);
  if (planInfoOf(user).active) {
    throw httpError(400, "Seu plano já está ativo e dentro da validade. Se quiser renovar, fale com o suporte.");
  }
  const tier = validTier(query.get("tier"));
  const material = query.get("material") === "1";
  const settings = await loadKiwifySettings();
  // Link do plano com kit: se o administrador cadastrou um produto separado
  // (Pro + kit / Ultra + kit), usa ele; se não, usa o link do plano e o kit
  // entra como order bump dentro do checkout da Kiwify.
  const baseLink = tier === "ultra" ? settings.checkoutUltra : settings.checkoutPro;
  const kitLink = tier === "ultra" ? settings.checkoutUltraKit : settings.checkoutProKit;
  let base = baseLink;
  let kitViaOrderBump = false;
  if (material && kitLink) base = kitLink;
  else if (material && !kitLink) kitViaOrderBump = true;
  if (!base) {
    throw httpError(400, "O pagamento pela Kiwify ainda não está configurado. Fale com o suporte.");
  }
  let url;
  try {
    url = new URL(base);
  } catch {
    throw httpError(400, "O link de checkout da Kiwify está inválido. Fale com o suporte.");
  }
  url.searchParams.set("email", user.email);
  url.searchParams.set("name", user.name);
  url.searchParams.set("s1", String(user.id));
  sendJson(res, 200, {
    url: url.toString(),
    tier,
    material,
    kitViaOrderBump,
    totalCents: PLAN_TOTAL_CENTS[tier] + (material ? MATERIAL_CENTS : 0),
  });
});

// Extrai um campo de texto do payload procurando em vários lugares: a Kiwify
// não publica o schema completo do payload, então o mesmo dado pode vir em
// Customer, customer ou no nível raiz.
function kiwifyField(body, ...paths) {
  for (const path of paths) {
    let cur = body;
    let ok = true;
    for (const key of path.split(".")) {
      if (cur && typeof cur === "object" && key in cur) cur = cur[key];
      else { ok = false; break; }
    }
    if (ok && typeof cur === "string" && cur.trim()) return cur.trim();
  }
  return "";
}

// Identifica o plano do pedido: primeiro pelo id do produto configurado;
// sem ele, pelo nome do produto (ex.: "WebHunter Ultra", "WebHunter Pro +
// kit"); por último, pelo valor total do pedido (quando o kit entrou como
// order bump, o payload pode não trazer o produto do kit separado). Devolve
// null quando não dá para identificar com segurança.
function kiwifyNumber(body, ...paths) {
  for (const path of paths) {
    let cur = body;
    let ok = true;
    for (const key of path.split(".")) {
      if (cur && typeof cur === "object" && key in cur) cur = cur[key];
      else { ok = false; break; }
    }
    if (ok && typeof cur === "number" && Number.isFinite(cur)) return cur;
  }
  return null;
}

function kiwifyPlanOf(body, settings) {
  const productId = kiwifyField(body, "Product.id", "product.id", "product_id");
  const byId = {};
  if (settings.productPro) byId[settings.productPro] = { tier: "pro", material: false };
  if (settings.productProKit) byId[settings.productProKit] = { tier: "pro", material: true };
  if (settings.productUltra) byId[settings.productUltra] = { tier: "ultra", material: false };
  if (settings.productUltraKit) byId[settings.productUltraKit] = { tier: "ultra", material: true };
  if (productId && byId[productId]) return byId[productId];
  const productName = kiwifyField(body, "Product.name", "product.name", "product_name");
  if (productName) {
    const lower = productName.toLowerCase();
    const tier = /master/.test(lower) ? "master" : /mega/.test(lower) ? "mega" : /ultra/.test(lower) ? "ultra" : /\bpro\b/.test(lower) ? "pro" : /\bstart\b/.test(lower) ? "start" : null;
    if (tier) return { tier, material: /kit|material|como vender/i.test(productName) };
  }
  const amount = kiwifyNumber(body, "amount", "total_amount", "order_amount", "total", "price", "value", "Product.price", "product.price", "Product.amount", "product.amount");
  if (amount !== null) {
    const cents = amount >= 100 ? Math.round(amount) : Math.round(amount * 100);
    const byAmount = {
      // Sem 1000 aqui: o kit sozinho também custa R$ 10,00. O Start é
      // identificado pelo nome do produto ("WebHunter Start") ou pela oferta.
      2000: { tier: "start", material: true },
      1900: { tier: "pro", material: false },
      2890: { tier: "pro", material: true },
      1990: { tier: "pro", material: false },
      2990: { tier: "pro", material: true },
      3490: { tier: "ultra", material: false },
      4490: { tier: "ultra", material: true },
      5990: { tier: "mega", material: false },
      6990: { tier: "mega", material: true },
      9990: { tier: "master", material: false },
      10990: { tier: "master", material: true },
    };
    if (byAmount[cents]) return byAmount[cents];
  }
  return null;
}

async function processKiwifyEvent(body, orderId, eventType, orderStatus, settings, now) {
  if (eventType === "order_approved" && orderStatus === "paid") {
    const plan = kiwifyPlanOf(body, settings);
    if (!plan) return "sem-produto";
    // Acha a conta: primeiro pelo s1 (id do usuário, enviado no link do
    // checkout), depois pelo e-mail do comprador no webhook.
    const s1 = Number(kiwifyField(body, "TrackingParameters.s1", "trackingParameters.s1", "s1"));
    let user = null;
    if (Number.isInteger(s1) && s1 > 0) user = await get("SELECT * FROM users WHERE id = ?", [s1]);
    if (!user) {
      const email = kiwifyField(body, "Customer.email", "customer.email", "Customer.Email", "customer.Email", "buyer_email", "email").toLowerCase();
      if (email) user = await get("SELECT * FROM users WHERE lower(email) = ?", [email]);
    }
    if (!user) return "sem-conta";
    // Já aplicado numa tentativa anterior (reenvio depois de uma queda no
    // meio do caminho): não libera nem registra de novo.
    const prior = await get("SELECT * FROM kiwify_orders WHERE order_id = ? AND event_type = 'order_approved'", [orderId]);
    if (prior?.payment_request_id) return "processado";
    const totalCents = PLAN_TOTAL_CENTS[plan.tier] + (plan.material ? MATERIAL_CENTS : 0);
    const recent = await get(
      "SELECT * FROM payment_requests WHERE user_id = ? AND tier = ? AND material = ? AND total_cents = ? AND status = 'confirmado' AND source = 'kiwify' AND created_at >= ? ORDER BY id DESC",
      [user.id, plan.tier, plan.material ? 1 : 0, totalCents, now - 30 * 60 * 1000],
    );
    let paymentRequestId = recent?.id ?? null;
    if (!recent) {
      const payerName = kiwifyField(body, "Customer.name", "customer.name", "Customer.Name", "buyer_name") || user.name;
      const payerPhone = kiwifyField(body, "Customer.phone", "customer.phone", "Customer.mobile", "customer.mobile", "buyer_phone");
      await activatePlanForUser(user.id, plan.tier, plan.material);
      const info = await run(
        "INSERT INTO payment_requests (user_id, payer_name, payer_phone, tier, material, total_cents, status, source, decided_at, decided_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'confirmado', 'kiwify', ?, NULL, ?)",
        [user.id, payerName, payerPhone, plan.tier, plan.material ? 1 : 0, totalCents, now, now],
        { returningId: true },
      );
      paymentRequestId = Number(info.lastInsertRowid) || null;
    }
    await run(
      "UPDATE kiwify_orders SET user_id = ?, payment_request_id = ?, tier = ?, material = ?, total_cents = ? WHERE order_id = ? AND event_type = ?",
      [user.id, paymentRequestId, plan.tier, plan.material ? 1 : 0, totalCents, orderId, eventType],
    );
    return "processado";
  }
  if (eventType === "order_refunded" || eventType === "chargeback") {
    // Reembolso (o comprador tem 7 dias) ou chargeback: revoga o plano que
    // este pedido tinha liberado e tira a venda da receita confirmada.
    const approved = await get("SELECT * FROM kiwify_orders WHERE order_id = ? AND event_type = 'order_approved'", [orderId]);
    if (!approved || !approved.user_id) return "sem-pedido";
    await run(
      "UPDATE users SET plan = 'trial', plan_tier = NULL, plan_material = 0, plan_activated_at = NULL, plan_expires_at = NULL WHERE id = ?",
      [approved.user_id],
    );
    if (approved.payment_request_id) {
      await run("UPDATE payment_requests SET status = 'reembolsado' WHERE id = ?", [approved.payment_request_id]);
    }
    await run(
      "UPDATE kiwify_orders SET user_id = ?, tier = ?, material = ?, total_cents = ? WHERE order_id = ? AND event_type = ?",
      [approved.user_id, approved.tier, approved.material, approved.total_cents, orderId, eventType],
    );
    return "processado";
  }
  return "ignorado";
}

route("POST", "/api/kiwify/webhook", async (req, res, body, query) => {
  await ensurePaymentRequestsSourceColumn();
  const settings = await loadKiwifySettings();
  const token = settings.webhookToken || "";
  const signature = String(query.get("signature") ?? "");
  const rawBody = typeof req.rawBody === "string" ? req.rawBody : "";
  // Sem segredo configurado, ou sem o corpo cru (a assinatura é calculada
  // sobre ele), não dá para validar: recusa. Falha fechada.
  if (!token || !rawBody) {
    return sendJson(res, 401, { error: "Webhook da Kiwify sem validação." });
  }
  const expected = createHmac("sha1", token).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return sendJson(res, 401, { error: "Assinatura do webhook inválida." });
  }
  const orderId = typeof body.order_id === "string" ? body.order_id : "";
  const eventType = typeof body.webhook_event_type === "string" ? body.webhook_event_type : "";
  const orderStatus = typeof body.order_status === "string" ? body.order_status : "";
  if (!orderId || !eventType) {
    return sendJson(res, 200, { ok: true, ignored: true });
  }
  const now = Date.now();
  const inserted = await run(
    "INSERT INTO kiwify_orders (order_id, event_type, status, payload, created_at) VALUES (?, ?, 'recebido', ?, ?) ON CONFLICT (order_id, event_type) DO NOTHING",
    [orderId, eventType, JSON.stringify(body).slice(0, 20000), now],
  );
  if (inserted.changes === 0) {
    // Reenvio da Kiwify: o evento já foi registrado. Se ainda estava só
    // "recebido" (a primeira tentativa caiu no meio), processa agora; se já
    // foi processado, não faz nada de novo.
    const existing = await get("SELECT * FROM kiwify_orders WHERE order_id = ? AND event_type = ?", [orderId, eventType]);
    if (!existing || existing.status !== "recebido") {
      return sendJson(res, 200, { ok: true, duplicate: true });
    }
  }
  try {
    const outcome = await processKiwifyEvent(body, orderId, eventType, orderStatus, settings, now);
    await run("UPDATE kiwify_orders SET status = ? WHERE order_id = ? AND event_type = ?", [outcome, orderId, eventType]);
  } catch (e) {
    // Erro ao processar: o pedido fica "recebido" e a resposta é 500, para a
    // Kiwify reenviar o evento depois.
    console.error("Kiwify webhook: falha ao processar", orderId, eventType, e);
    throw e;
  }
  return sendJson(res, 200, { ok: true });
});

route("GET", "/api/admin/kiwify", async (req, res) => {
  await requireAdmin(req);
  await ensurePaymentRequestsSourceColumn();
  const settings = await loadKiwifySettings();
  const orders = await all("SELECT * FROM kiwify_orders ORDER BY created_at DESC LIMIT 50");
  sendJson(res, 200, {
    webhookUrl: PUBLIC_URL ? `${PUBLIC_URL}/api/kiwify/webhook` : "",
    configured: Boolean(settings.webhookToken && settings.checkoutPro && settings.checkoutUltra),
    tokenHint: settings.webhookToken ? `••••${settings.webhookToken.slice(-4)}` : "",
    checkoutPro: settings.checkoutPro,
    checkoutProKit: settings.checkoutProKit,
    checkoutUltra: settings.checkoutUltra,
    checkoutUltraKit: settings.checkoutUltraKit,
    productPro: settings.productPro,
    productProKit: settings.productProKit,
    productUltra: settings.productUltra,
    productUltraKit: settings.productUltraKit,
    orders: orders.map((o) => ({
      orderId: o.order_id,
      eventType: o.event_type,
      userId: o.user_id,
      tier: o.tier,
      material: o.material === 1,
      totalCents: o.total_cents,
      status: o.status,
      createdAt: new Date(o.created_at).toISOString(),
    })),
  });
});

route("POST", "/api/admin/kiwify/settings", async (req, res, body) => {
  const { user: admin } = await requireAdmin(req);
  const password = String(body.password ?? "");
  if (!verifyPassword(password, admin.password_hash)) {
    throw httpError(400, "Senha incorreta. A Kiwify não foi alterada.");
  }
  const clean = (v) => String(v ?? "").trim().slice(0, 500);
  // Mesmo caso da Cakto: o campo do token fica vazio no formulário, então
  // campo vazio preserva o token guardado e campo preenchido troca ele.
  const existing = await loadKiwifySettings();
  const next = {
    webhookToken: clean(body.webhookToken) || existing.webhookToken,
    checkoutPro: clean(body.checkoutPro),
    checkoutProKit: clean(body.checkoutProKit),
    checkoutUltra: clean(body.checkoutUltra),
    checkoutUltraKit: clean(body.checkoutUltraKit),
    productPro: clean(body.productPro),
    productProKit: clean(body.productProKit),
    productUltra: clean(body.productUltra),
    productUltraKit: clean(body.productUltraKit),
  };
  for (const key of ["checkoutPro", "checkoutProKit", "checkoutUltra", "checkoutUltraKit"]) {
    if (next[key] && !next[key].startsWith("https://pay.kiwify.com.br/")) {
      throw httpError(400, "Os links de checkout precisam começar com https://pay.kiwify.com.br/");
    }
  }
  await saveKiwifySettings(next);
  sendJson(res, 200, { ok: true });
});

// ---------- Cakto (pagamento atual) ----------
//
// O pagamento do WebHunter é feito no checkout da Cakto: o cliente paga lá
// (o Pix é recebido no nome da Cakto, não no nome pessoal do dono) e a
// Cakto avisa este servidor por webhook quando o pedido é aprovado. A
// Kiwify acima e o Mercado Pago continuam no código como alternativas
// desativadas, sem aparecer na tela de pagamento.
//
// Configuração (tabela cakto_settings, preenchida pelo administrador na aba
// Saldo; passo a passo em CAKTO-SETUP.md): 4 links de checkout (Pro, Pro +
// kit, Ultra, Ultra + kit), os 4 ids de produto correspondentes (para
// identificar o plano no webhook) e o segredo do webhook. Sem eles, o
// checkout devolve erro e o webhook recusa tudo. O kit também pode entrar
// como order bump dentro do checkout (o caminho recomendado: só Pro, Ultra
// e o kit como bump); nesse caso os links "Pro + kit" e "Ultra + kit"
// ficam vazios e o kit chega no webhook como um pedido próprio.
//
// Segurança do webhook (documentação oficial da Cakto,
// docs.cakto.com.br — "Webhooks" / "Validando a origem"): a Cakto envia os
// headers X-Cakto-Timestamp (Unix, segundos) e X-Cakto-Signature com
// `v1=<hmac-sha256>`, calculado sobre `{timestamp}.{corpo cru byte a
// byte}` com o segredo do webhook como chave. Nunca calcular sobre o JSON
// depois de parse + serializar de novo. A tolerância do exemplo oficial é
// de 5 minutos. O corpo sempre tem 3 campos: secret, event e data. No
// Webhook V2 (só pelo painel), data é um array com todos os pedidos da
// cobrança (principal + bump); no V1 é um único pedido.

async function loadCaktoSettings() {
  const row = await get("SELECT * FROM cakto_settings WHERE id = 1");
  return {
    webhookSecret: row?.webhook_secret ?? "",
    checkoutPro: row?.checkout_pro ?? "",
    checkoutProKit: row?.checkout_pro_kit ?? "",
    checkoutUltra: row?.checkout_ultra ?? "",
    checkoutUltraKit: row?.checkout_ultra_kit ?? "",
    productPro: row?.product_pro ?? "",
    productProKit: row?.product_pro_kit ?? "",
    productUltra: row?.product_ultra ?? "",
    productUltraKit: row?.product_ultra_kit ?? "",
  };
}

async function saveCaktoSettings(s) {
  const params = [
    s.webhookSecret, s.checkoutPro, s.checkoutProKit, s.checkoutUltra, s.checkoutUltraKit,
    s.productPro, s.productProKit, s.productUltra, s.productUltraKit,
  ];
  const existing = await get("SELECT id FROM cakto_settings WHERE id = 1");
  if (existing) {
    await run(
      "UPDATE cakto_settings SET webhook_secret = ?, checkout_pro = ?, checkout_pro_kit = ?, checkout_ultra = ?, checkout_ultra_kit = ?, product_pro = ?, product_pro_kit = ?, product_ultra = ?, product_ultra_kit = ? WHERE id = 1",
      params,
    );
  } else {
    await run(
      "INSERT INTO cakto_settings (id, webhook_secret, checkout_pro, checkout_pro_kit, checkout_ultra, checkout_ultra_kit, product_pro, product_pro_kit, product_ultra, product_ultra_kit) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params,
    );
  }
}

// Mega e Master criados na Cakto em 2026-12-13 (João aprovou): produtos
// "WebHunter Mega" R$ 59,90, "WebHunter Mega + kit" R$ 69,90, "WebHunter
// Master" R$ 99,90 e "WebHunter Master + kit" R$ 109,90, com o kit como
// order bump no Mega e no Master, todos no webhook "WebHunter". O webhook
// identifica o plano pelo nome do produto e pelo valor (caktoPlanOf).
// Start R$ 10,00 (50 empresas/mês) e Start + kit R$ 20,00 criados na
// Cakto em 2026-12-28 ("WebHunter Start" e "WebHunter Start + kit", kit
// como order bump no Start); os dois produtos precisam estar no webhook
// "WebHunter" existente para a liberação automática.
const CAKTO_URL_START = "https://pay.cakto.com.br/q6z95b4_1576606";
const CAKTO_URL_START_KIT = "https://pay.cakto.com.br/3bj56ag_1576629";
const CAKTO_URL_MEGA = "https://pay.cakto.com.br/75fuw22_1461350";
const CAKTO_URL_MEGA_KIT = "https://pay.cakto.com.br/c4g66i7_1461367";
const CAKTO_URL_MASTER = "https://pay.cakto.com.br/33vyh8w_1461374";
const CAKTO_URL_MASTER_KIT = "https://pay.cakto.com.br/cjigeiz_1461388";

// Link de checkout da Cakto para o plano escolhido, com os dados da conta
// pré-preenchidos (parâmetros documentados: email, name) e o id do usuário
// em callback, que volta no webhook (data.callback) para amarrar o pedido
// à conta mesmo se o comprador trocar o e-mail no checkout. O callback é
// só o id numérico do usuário (opaco, não é dado pessoal). Não preenchemos
// document nem phone: o WebHunter não guarda CPF nem telefone.
route("GET", "/api/cakto/checkout", async (req, res, _body, query) => {
  const { user } = await requireUser(req);
  if (planInfoOf(user).active) {
    throw httpError(400, "Seu plano já está ativo e dentro da validade. Se quiser renovar, fale com o suporte.");
  }
  const tier = validTier(query.get("tier"));
  const material = query.get("material") === "1";
  const settings = await loadCaktoSettings();
  // Link do plano com kit: se o administrador cadastrou um produto separado
  // (Pro + kit / Ultra + kit), usa ele; se não, usa o link do plano e o kit
  // entra como order bump dentro do checkout da Cakto. Mega e Master usam
  // as constantes CAKTO_URL_* acima (ainda vazias: produto não criado).
  const baseLink =
    tier === "start" ? CAKTO_URL_START
    : tier === "ultra" ? settings.checkoutUltra
    : tier === "mega" ? CAKTO_URL_MEGA
    : tier === "master" ? CAKTO_URL_MASTER
    : settings.checkoutPro;
  const kitLink =
    tier === "start" ? CAKTO_URL_START_KIT
    : tier === "ultra" ? settings.checkoutUltraKit
    : tier === "mega" ? CAKTO_URL_MEGA_KIT
    : tier === "master" ? CAKTO_URL_MASTER_KIT
    : settings.checkoutProKit;
  let base = baseLink;
  let kitViaOrderBump = false;
  if (material && kitLink) base = kitLink;
  else if (material && !kitLink) kitViaOrderBump = true;
  if (!base) {
    if (tier === "start" || tier === "mega" || tier === "master") {
      throw httpError(400, `O plano ${planNameOf(tier)} ainda não está à venda. Em breve.`);
    }
    throw httpError(400, "O pagamento pela Cakto ainda não está configurado. Fale com o suporte.");
  }
  let url;
  try {
    url = new URL(base);
  } catch {
    throw httpError(400, "O link de checkout da Cakto está inválido. Fale com o suporte.");
  }
  url.searchParams.set("email", user.email);
  url.searchParams.set("name", user.name);
  url.searchParams.set("callback", String(user.id));
  sendJson(res, 200, {
    url: url.toString(),
    tier,
    material,
    kitViaOrderBump,
    totalCents: PLAN_TOTAL_CENTS[tier] + (material ? MATERIAL_CENTS : 0),
  });
});

// Extrai um campo do pedido (o objeto data do webhook). Os nomes seguem o
// payload documentado da Cakto; os caminhos alternativos cobrem pequenas
// variações de entrega.
function caktoField(data, ...paths) {
  for (const path of paths) {
    let cur = data;
    let ok = true;
    for (const key of path.split(".")) {
      if (cur && typeof cur === "object" && key in cur) cur = cur[key];
      else { ok = false; break; }
    }
    if (ok && typeof cur === "string" && cur.trim()) return cur.trim();
  }
  return "";
}

function caktoNumber(data, ...paths) {
  for (const path of paths) {
    let cur = data;
    let ok = true;
    for (const key of path.split(".")) {
      if (cur && typeof cur === "object" && key in cur) cur = cur[key];
      else { ok = false; break; }
    }
    if (ok && typeof cur === "number" && Number.isFinite(cur)) return cur;
  }
  return null;
}

// Identifica o plano do pedido principal: primeiro pelo id do produto
// configurado, depois pelo id da oferta (o trecho final do link de
// checkout), depois pelo nome do produto (ex.: "WebHunter Ultra",
// "WebHunter Pro + kit"); por último, pelo valor total do pedido. Devolve
// null quando não dá para identificar com segurança. O pedido do kit
// (order bump) não passa por aqui: ele é tratado à parte, pelo offer_type.
function caktoPlanOf(data, settings) {
  const byId = {};
  if (settings.productPro) byId[settings.productPro] = { tier: "pro", material: false };
  if (settings.productProKit) byId[settings.productProKit] = { tier: "pro", material: true };
  if (settings.productUltra) byId[settings.productUltra] = { tier: "ultra", material: false };
  if (settings.productUltraKit) byId[settings.productUltraKit] = { tier: "ultra", material: true };
  const productId = caktoField(data, "product.id");
  if (productId && byId[productId]) return byId[productId];
  const byOffer = {};
  const offerOfLink = (link) => {
    try {
      const parts = new URL(link).pathname.split("/").filter(Boolean);
      return parts.length ? parts[parts.length - 1] : "";
    } catch { return ""; }
  };
  if (CAKTO_URL_START) byOffer[offerOfLink(CAKTO_URL_START)] = { tier: "start", material: false };
  if (CAKTO_URL_START_KIT) byOffer[offerOfLink(CAKTO_URL_START_KIT)] = { tier: "start", material: true };
  if (settings.checkoutPro) byOffer[offerOfLink(settings.checkoutPro)] = { tier: "pro", material: false };
  if (settings.checkoutProKit) byOffer[offerOfLink(settings.checkoutProKit)] = { tier: "pro", material: true };
  if (settings.checkoutUltra) byOffer[offerOfLink(settings.checkoutUltra)] = { tier: "ultra", material: false };
  if (settings.checkoutUltraKit) byOffer[offerOfLink(settings.checkoutUltraKit)] = { tier: "ultra", material: true };
  const offerId = caktoField(data, "offer.id");
  if (offerId && byOffer[offerId]) return byOffer[offerId];
  const productName = caktoField(data, "product.name");
  if (productName) {
    const lower = productName.toLowerCase();
    const tier = /master/.test(lower) ? "master" : /mega/.test(lower) ? "mega" : /ultra/.test(lower) ? "ultra" : /\bpro\b/.test(lower) ? "pro" : /\bstart\b/.test(lower) ? "start" : null;
    if (tier) return { tier, material: /kit|material|como vender/i.test(productName) };
  }
  const amount = caktoNumber(data, "amount", "offer.price");
  if (amount !== null) {
    const cents = amount >= 100 ? Math.round(amount) : Math.round(amount * 100);
    const byAmount = {
      // Sem 1000 aqui: o kit sozinho também custa R$ 10,00. O Start é
      // identificado pelo nome do produto ("WebHunter Start") ou pela oferta.
      2000: { tier: "start", material: true },
      1900: { tier: "pro", material: false },
      2890: { tier: "pro", material: true },
      1990: { tier: "pro", material: false },
      2990: { tier: "pro", material: true },
      3490: { tier: "ultra", material: false },
      4490: { tier: "ultra", material: true },
      5990: { tier: "mega", material: false },
      6990: { tier: "mega", material: true },
      9990: { tier: "master", material: false },
      10990: { tier: "master", material: true },
    };
    if (byAmount[cents]) return byAmount[cents];
  }
  return null;
}

// Acha a conta do pedido: primeiro pelo callback (id do usuário, enviado
// no link do checkout), depois pelo e-mail do comprador no webhook.
async function caktoUserOf(data) {
  const callback = Number(caktoField(data, "callback"));
  if (Number.isInteger(callback) && callback > 0) {
    const byCallback = await get("SELECT * FROM users WHERE id = ?", [callback]);
    if (byCallback) return byCallback;
  }
  const email = caktoField(data, "customer.email", "email").toLowerCase();
  if (email) {
    const byEmail = await get("SELECT * FROM users WHERE lower(email) = ?", [email]);
    if (byEmail) return byEmail;
  }
  return null;
}

// Libera o kit (material) para o usuário do pedido principal. O pedido do
// bump (offer_type "orderbump") traz parent_order com o refId do principal;
// sem o principal, não dá para saber de qual plano o kit é — o pedido
// fica "pendente-principal" e é retomado quando o principal chegar (ou o
// admin libera manualmente).
async function grantCaktoKit(data, orderId, settings, now) {
  const parentRef = caktoField(data, "parent_order");
  const main = parentRef
    ? await get("SELECT * FROM cakto_orders WHERE ref_id = ? AND event_type = 'purchase_approved'", [parentRef])
    : null;
  if (!main) return "pendente-principal";
  if (!main.user_id) return "sem-conta";
  const user = await get("SELECT * FROM users WHERE id = ?", [main.user_id]);
  if (!user) return "sem-conta";
  const tier = main.tier || (PLAN_TIERS.includes(user.plan_tier) ? user.plan_tier : null);
  if (!tier) return "sem-plano";
  // Já aplicado numa tentativa anterior: não registra de novo.
  const prior = await get("SELECT * FROM cakto_orders WHERE order_id = ? AND event_type = 'purchase_approved'", [orderId]);
  if (prior?.payment_request_id) return "processado";
  const totalCents = MATERIAL_CENTS;
  const recent = await get(
    "SELECT * FROM payment_requests WHERE user_id = ? AND tier = ? AND material = 1 AND total_cents = ? AND status = 'confirmado' AND source = 'cakto' AND created_at >= ? ORDER BY id DESC",
    [user.id, tier, totalCents, now - 30 * 60 * 1000],
  );
  let paymentRequestId = recent?.id ?? null;
  // O material é marcado sempre. Se uma tentativa anterior caiu no meio do
  // caminho, a venda do kit já está registrada (recent) e não é registrada
  // de novo.
  await run("UPDATE users SET plan_material = 1 WHERE id = ?", [user.id]);
  if (!recent) {
    const payerName = caktoField(data, "customer.name") || user.name;
    const payerPhone = caktoField(data, "customer.phone");
    const info = await run(
      "INSERT INTO payment_requests (user_id, payer_name, payer_phone, tier, material, total_cents, status, source, decided_at, decided_by, created_at) VALUES (?, ?, ?, ?, 1, ?, 'confirmado', 'cakto', ?, NULL, ?)",
      [user.id, payerName, payerPhone, tier, totalCents, now, now],
      { returningId: true },
    );
    paymentRequestId = Number(info.lastInsertRowid) || null;
  }
  await run(
    "UPDATE cakto_orders SET user_id = ?, payment_request_id = ?, tier = ?, material = 1, total_cents = ? WHERE order_id = ? AND event_type = ?",
    [user.id, paymentRequestId, tier, totalCents, orderId, "purchase_approved"],
  );
  return "processado";
}

// Retoma os bumps que chegaram antes do pedido principal: quando o
// principal é processado, os kits pendentes dele são liberados agora.
async function processPendingCaktoBumps(refId, settings, now) {
  if (!refId) return;
  const pending = await all(
    "SELECT * FROM cakto_orders WHERE parent_order = ? AND event_type = 'purchase_approved' AND status = 'pendente-principal' ORDER BY created_at ASC",
    [refId],
  );
  for (const row of pending) {
    try {
      const data = JSON.parse(row.payload || "{}").data ?? {};
      const outcome = await grantCaktoKit(data, row.order_id, settings, now);
      await run("UPDATE cakto_orders SET status = ? WHERE order_id = ? AND event_type = ?", [outcome, row.order_id, "purchase_approved"]);
    } catch (e) {
      console.error("Cakto webhook: falha ao retomar bump pendente", row.order_id, e);
    }
  }
}

async function processCaktoEvent(data, orderId, eventType, settings, now) {
  const status = caktoField(data, "status");
  const offerType = caktoField(data, "offer_type");
  if (eventType === "purchase_approved" && status === "paid") {
    if (offerType === "orderbump") {
      return grantCaktoKit(data, orderId, settings, now);
    }
    const plan = caktoPlanOf(data, settings);
    if (!plan) return "sem-produto";
    const user = await caktoUserOf(data);
    if (!user) return "sem-conta";
    // Já aplicado numa tentativa anterior (reenvio depois de uma queda no
    // meio do caminho): não libera nem registra de novo.
    const prior = await get("SELECT * FROM cakto_orders WHERE order_id = ? AND event_type = 'purchase_approved'", [orderId]);
    if (prior?.payment_request_id) return "processado";
    const totalCents = PLAN_TOTAL_CENTS[plan.tier] + (plan.material ? MATERIAL_CENTS : 0);
    const recent = await get(
      "SELECT * FROM payment_requests WHERE user_id = ? AND tier = ? AND material = ? AND total_cents = ? AND status = 'confirmado' AND source = 'cakto' AND created_at >= ? ORDER BY id DESC",
      [user.id, plan.tier, plan.material ? 1 : 0, totalCents, now - 30 * 60 * 1000],
    );
    let paymentRequestId = recent?.id ?? null;
    // O plano é ativado (ou renovado) sempre: um pedido novo vale 30 dias
    // a partir de agora. Se uma tentativa anterior caiu no meio do
    // caminho, a venda já está registrada (recent) e não é registrada de
    // novo — só a ativação é repetida.
    await activatePlanForUser(user.id, plan.tier, plan.material);
    // Indique e ganhe: se quem pagou chegou por um link de indicação, o
    // indicador ganha 100 leads extras. Só aqui, no pagamento confirmado
    // pelo webhook: a ativação manual do admin não concede recompensa.
    await grantReferralReward(user.id, now);
    if (!recent) {
      const payerName = caktoField(data, "customer.name") || user.name;
      const payerPhone = caktoField(data, "customer.phone");
      const info = await run(
        "INSERT INTO payment_requests (user_id, payer_name, payer_phone, tier, material, total_cents, status, source, decided_at, decided_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'confirmado', 'cakto', ?, NULL, ?)",
        [user.id, payerName, payerPhone, plan.tier, plan.material ? 1 : 0, totalCents, now, now],
        { returningId: true },
      );
      paymentRequestId = Number(info.lastInsertRowid) || null;
    }
    await run(
      "UPDATE cakto_orders SET user_id = ?, payment_request_id = ?, tier = ?, material = ?, total_cents = ? WHERE order_id = ? AND event_type = ?",
      [user.id, paymentRequestId, plan.tier, plan.material ? 1 : 0, totalCents, orderId, eventType],
    );
    // O bump do kit pode ter chegado antes do principal: libera agora.
    await processPendingCaktoBumps(caktoField(data, "refId"), settings, now);
    return "processado";
  }
  if (eventType === "refund" || eventType === "chargeback") {
    // Reembolso (o comprador tem 7 dias) ou chargeback: revoga o que este
    // pedido tinha liberado e tira a venda da receita confirmada.
    const approved = await get("SELECT * FROM cakto_orders WHERE order_id = ? AND event_type = 'purchase_approved'", [orderId]);
    if (!approved || !approved.user_id) return "sem-pedido";
    if (offerType === "orderbump") {
      // Reembolso só do kit: tira o material e mantém o plano.
      await run("UPDATE users SET plan_material = 0 WHERE id = ?", [approved.user_id]);
    } else {
      await run(
        "UPDATE users SET plan = 'trial', plan_tier = NULL, plan_material = 0, plan_activated_at = NULL, plan_expires_at = NULL WHERE id = ?",
        [approved.user_id],
      );
      // Se o pedido principal tinha kit (bump), a venda do kit também sai
      // da receita.
      const bumps = await all(
        "SELECT * FROM cakto_orders WHERE parent_order = ? AND event_type = 'purchase_approved' AND payment_request_id IS NOT NULL",
        [approved.ref_id],
      );
      for (const bump of bumps) {
        await run("UPDATE payment_requests SET status = 'reembolsado' WHERE id = ?", [bump.payment_request_id]);
      }
    }
    if (approved.payment_request_id) {
      await run("UPDATE payment_requests SET status = 'reembolsado' WHERE id = ?", [approved.payment_request_id]);
    }
    await run(
      "UPDATE cakto_orders SET user_id = ?, tier = ?, material = ?, total_cents = ? WHERE order_id = ? AND event_type = ?",
      [approved.user_id, approved.tier, approved.material, approved.total_cents, orderId, eventType],
    );
    return "processado";
  }
  return "ignorado";
}

// Handler do webhook da Cakto, registrado nas duas rotas abaixo: a pública
// (/api/cakto/webhook) e a interna (/api/cakto/webhook-raw). A rota -raw
// existe porque o repassador Web-standard (api/cakto/webhook.js) precisa
// entregar os bytes exatos sem cair em loop nele mesmo; a verificação HMAC
// é a mesma nas duas rotas.
async function handleCaktoWebhook(req, res, body, _query) {
  await ensurePaymentRequestsSourceColumn();
  const settings = await loadCaktoSettings();
  const secret = settings.webhookSecret || "";
  const timestamp = String(req.headers["x-cakto-timestamp"] ?? "");
  const signature = String(req.headers["x-cakto-signature"] ?? "");
  const rawBody = typeof req.rawBody === "string" ? req.rawBody : "";
  // Sem segredo configurado, sem o corpo cru (a assinatura é calculada
  // sobre ele) ou sem os headers da Cakto, não dá para validar: recusa.
  // Falha fechada. A Cakto não retenta respostas não-2xx, então um 401
  // aqui é definitivo para aquela entrega.
  if (!secret || !rawBody || !timestamp || !signature) {
    return sendJson(res, 401, { error: "Webhook da Cakto sem validação." });
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
    return sendJson(res, 401, { error: "Webhook da Cakto fora da validade." });
  }
  if (!signature.startsWith("v1=")) {
    return sendJson(res, 401, { error: "Assinatura do webhook inválida." });
  }
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(signature.slice(3));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return sendJson(res, 401, { error: "Assinatura do webhook inválida." });
  }
  const eventType = typeof body?.event === "string" ? body.event : "";
  const rawData = body?.data;
  if (!eventType || rawData === undefined || rawData === null) {
    return sendJson(res, 200, { ok: true, ignored: true });
  }
  // Webhook V2: data é um array com todos os pedidos da cobrança
  // (principal + bump); V1: um único pedido.
  const items = Array.isArray(rawData) ? rawData : [rawData];
  const now = Date.now();
  for (const data of items) {
    if (!data || typeof data !== "object") continue;
    const orderId = typeof data.id === "string" ? data.id : "";
    if (!orderId) continue;
    const refId = typeof data.refId === "string" ? data.refId : "";
    const parentOrder = typeof data.parent_order === "string" ? data.parent_order : "";
    const inserted = await run(
      "INSERT INTO cakto_orders (order_id, event_type, ref_id, parent_order, status, payload, created_at) VALUES (?, ?, ?, ?, 'recebido', ?, ?) ON CONFLICT (order_id, event_type) DO NOTHING",
      [orderId, eventType, refId, parentOrder, JSON.stringify(body).slice(0, 20000), now],
    );
    if (inserted.changes === 0) {
      // Reenvio da Cakto: o evento já foi registrado. Se ainda estava só
      // "recebido" (a primeira tentativa caiu no meio), processa agora; se
      // já foi processado, não faz nada de novo.
      const existing = await get("SELECT * FROM cakto_orders WHERE order_id = ? AND event_type = ?", [orderId, eventType]);
      if (!existing || existing.status !== "recebido") continue;
    }
    try {
      const outcome = await processCaktoEvent(data, orderId, eventType, settings, now);
      await run("UPDATE cakto_orders SET status = ? WHERE order_id = ? AND event_type = ?", [outcome, orderId, eventType]);
    } catch (e) {
      // Erro ao processar: o pedido fica "recebido" e a resposta é 500. A
      // Cakto não retenta não-2xx sozinha; o reenvio é manual no painel
      // (ou pela API de event_resend) e aí o pedido é processado.
      console.error("Cakto webhook: falha ao processar", orderId, eventType, e);
      throw e;
    }
  }
  return sendJson(res, 200, { ok: true });
}

route("POST", "/api/cakto/webhook", handleCaktoWebhook);
route("POST", "/api/cakto/webhook-raw", handleCaktoWebhook);

route("GET", "/api/admin/cakto", async (req, res) => {
  await requireAdmin(req);
  await ensurePaymentRequestsSourceColumn();
  const settings = await loadCaktoSettings();
  const orders = await all("SELECT * FROM cakto_orders ORDER BY created_at DESC LIMIT 50");
  sendJson(res, 200, {
    webhookUrl: PUBLIC_URL ? `${PUBLIC_URL}/api/cakto/webhook` : "",
    configured: Boolean(settings.webhookSecret && settings.checkoutPro && settings.checkoutUltra),
    secretHint: settings.webhookSecret ? `••••${settings.webhookSecret.slice(-4)}` : "",
    checkoutPro: settings.checkoutPro,
    checkoutProKit: settings.checkoutProKit,
    checkoutUltra: settings.checkoutUltra,
    checkoutUltraKit: settings.checkoutUltraKit,
    productPro: settings.productPro,
    productProKit: settings.productProKit,
    productUltra: settings.productUltra,
    productUltraKit: settings.productUltraKit,
    orders: orders.map((o) => ({
      orderId: o.order_id,
      refId: o.ref_id,
      parentOrder: o.parent_order,
      eventType: o.event_type,
      userId: o.user_id,
      tier: o.tier,
      material: o.material === 1,
      totalCents: o.total_cents,
      status: o.status,
      createdAt: new Date(o.created_at).toISOString(),
    })),
  });
});

route("POST", "/api/admin/cakto/settings", async (req, res, body) => {
  const { user: admin } = await requireAdmin(req);
  const password = String(body.password ?? "");
  if (!verifyPassword(password, admin.password_hash)) {
    throw httpError(400, "Senha incorreta. A Cakto não foi alterada.");
  }
  const clean = (v) => String(v ?? "").trim().slice(0, 500);
  // O campo do segredo fica vazio no formulário (o servidor só devolve o
  // final mascarado e o cliente não preenche o campo com o segredo real):
  // campo vazio preserva o segredo guardado, campo preenchido troca ele.
  // Sem isso, um salvamento normal apagava o segredo e a Cakto ficava
  // "não configurada" (aconteceu em 2026-12-07).
  const existing = await loadCaktoSettings();
  const next = {
    webhookSecret: clean(body.webhookSecret) || existing.webhookSecret,
    checkoutPro: clean(body.checkoutPro),
    checkoutProKit: clean(body.checkoutProKit),
    checkoutUltra: clean(body.checkoutUltra),
    checkoutUltraKit: clean(body.checkoutUltraKit),
    productPro: clean(body.productPro),
    productProKit: clean(body.productProKit),
    productUltra: clean(body.productUltra),
    productUltraKit: clean(body.productUltraKit),
  };
  for (const key of ["checkoutPro", "checkoutProKit", "checkoutUltra", "checkoutUltraKit"]) {
    if (next[key] && !next[key].startsWith("https://pay.cakto.com.br/")) {
      throw httpError(400, "Os links de checkout precisam começar com https://pay.cakto.com.br/");
    }
  }
  await saveCaktoSettings(next);
  sendJson(res, 200, { ok: true });
});

route("GET", "/api/admin/mp", async (req, res) => {
  const { user: admin } = await requireAdmin(req);
  const accessToken = await loadMpToken();
  const settingsRow = await get("SELECT pix_key FROM account_settings WHERE user_id = ?", [admin.id]);
  const withdrawalRows = await all("SELECT * FROM mp_withdrawals ORDER BY id DESC LIMIT 50");
  let balance = null;
  let balanceError = null;
  let balanceStatus = "error";
  let balanceUpdatedAt = null;
  if (accessToken) {
    try {
      const resolved = await resolveMpBalance(accessToken);
      balance = resolved.balance;
      balanceStatus = resolved.status;
      balanceUpdatedAt = resolved.updatedAt ? new Date(resolved.updatedAt).toISOString() : null;
      balanceError = resolved.error;
    } catch (e) {
      balanceError = e instanceof Error ? e.message : "Não foi possível ler o saldo do Mercado Pago.";
      balanceStatus = "error";
    }
  }
  sendJson(res, 200, {
    connected: accessToken.trim().length > 0,
    tokenHint: mpTokenHint(accessToken),
    balanceCents: balance ? balance.totalCents : null,
    availableCents: balance ? balance.availableCents : null,
    unavailableCents: balance ? balance.unavailableCents : null,
    balanceError,
    balanceStatus,
    balanceUpdatedAt,
    pixKey: settingsRow?.pix_key ?? "",
    withdrawals: withdrawalRows.map(mergeMpWithdrawal),
  });
});

route("POST", "/api/admin/mp/token", async (req, res, body) => {
  const { user: admin } = await requireAdmin(req);
  const password = String(body.password ?? "");
  if (!verifyPassword(password, admin.password_hash)) {
    throw httpError(400, "Senha incorreta. O Mercado Pago não foi alterado.");
  }
  const newToken = String(body.accessToken ?? "").trim();
  if (newToken) {
    if (newToken.length < 20 || /\s/.test(newToken)) {
      throw httpError(400, "Esse Access Token não parece válido. Copie o token inteiro do painel do Mercado Pago.");
    }
    // Testa o token na API antes de guardar: token errado não conecta.
    const test = await mpRequest({ method: "GET", path: "/users/me", accessToken: newToken });
    const testJson = parseMpJson(test.bodyText);
    if (test.status !== 200 || !testJson || typeof testJson.id !== "number") {
      throw httpError(400, mpErrorMessage(test.status, testJson, "O Mercado Pago não aceitou esse Access Token."));
    }
  }
  await saveMpToken(newToken);
  sendJson(res, 200, { ok: true, connected: newToken.length > 0 });
});

route("POST", "/api/admin/mp/pix-key", async (req, res, body) => {
  const { user: admin } = await requireAdmin(req);
  const password = String(body.password ?? "");
  if (!verifyPassword(password, admin.password_hash)) {
    throw httpError(400, "Senha incorreta. A chave Pix não foi alterada.");
  }
  const pixKey = String(body.pixKey ?? "").trim().slice(0, 140);
  await run(
    `INSERT INTO account_settings (user_id, pix_key) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET pix_key = excluded.pix_key`,
    [admin.id, pixKey],
  );
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/admin/mp/withdraw", async (req, res, body) => {
  const { user: admin } = await requireAdmin(req);
  const password = String(body.password ?? "");
  if (!verifyPassword(password, admin.password_hash)) {
    throw httpError(400, "Senha incorreta. Nenhum saque foi feito.");
  }
  const amountCents = Number(body.amountCents);
  if (!Number.isInteger(amountCents) || amountCents < 100 || amountCents > 100_000_000) {
    throw httpError(400, "O saque mínimo é R$ 1,00.");
  }
  const accessToken = await loadMpToken();
  if (!accessToken) {
    throw httpError(400, "Mercado Pago não conectado. Conecte o Access Token antes de sacar.");
  }
  const settingsRow = await get("SELECT pix_key FROM account_settings WHERE user_id = ?", [admin.id]);
  const pixKey = (settingsRow?.pix_key ?? "").trim();
  if (!pixKey) {
    throw httpError(400, "Cadastre a sua chave Pix de destino antes de sacar.");
  }
  const resolved = await resolveMpBalance(accessToken);
  if (!resolved.balance) {
    throw httpError(
      400,
      resolved.error || "Não foi possível confirmar o saldo disponível agora. Tente de novo em instantes.",
    );
  }
  const balance = resolved.balance;
  if (balance.availableCents === null || balance.availableCents === undefined) {
    throw httpError(400, "Não foi possível confirmar o saldo disponível agora. Tente de novo em instantes.");
  }
  if (amountCents > balance.availableCents) {
    throw httpError(
      400,
      `Saldo disponível no Mercado Pago é ${brlFormat(balance.availableCents / 100)}. Diminua o valor do saque.`,
    );
  }
  const pixKeyType = detectPixKeyType(pixKey);
  const info = await run(
    "INSERT INTO mp_withdrawals (user_id, amount_cents, pix_key, pix_key_type, status, created_at) VALUES (?, ?, ?, ?, 'enviando', ?)",
    [admin.id, amountCents, pixKey, pixKeyType, Date.now()],
    { returningId: true },
  );
  const rowId = Number(info.lastInsertRowid);
  if (!rowId) throw httpError(400, "Não foi possível registrar o saque. Tente de novo.");
  const externalReference = `webhunter-saque-${rowId}`;
  await run("UPDATE mp_withdrawals SET external_reference = ? WHERE id = ?", [externalReference, rowId]);
  const idem = randomBytes(32).toString("hex");
  const mpRes = await mpRequest({
    method: "POST",
    path: "/v1/payouts",
    accessToken,
    idempotencyKey: idem,
    bodyJson: JSON.stringify({
      external_reference: externalReference,
      description: "Saque WebHunter",
      transactions: [
        {
          description: "Saque WebHunter",
          type: "pix",
          pix: { type: pixKeyType, chave: pixKey },
          amount: { currency: "BRL", value: amountCents / 100 },
          external_reference: externalReference,
        },
      ],
    }),
  });
  let status;
  let detail;
  if (mpRes.status === 202 || mpRes.status === 200 || mpRes.status === 201) {
    status = "enviado";
    detail = "O Mercado Pago aceitou o saque e está processando o Pix para a sua chave.";
  } else {
    const json = parseMpJson(mpRes.bodyText);
    status = "falhou";
    detail = mpErrorMessage(mpRes.status, json, "O Mercado Pago recusou o saque. Nenhum valor saiu da conta.");
  }
  await run("UPDATE mp_withdrawals SET status = ?, detail = ? WHERE id = ?", [status, detail, rowId]);
  const saved = await get("SELECT * FROM mp_withdrawals WHERE id = ?", [rowId]);
  if (!saved) throw httpError(400, "O saque foi enviado, mas não foi possível ler o registro.");
  sendJson(res, 200, mergeMpWithdrawal(saved));
});

// ---------- administrador ----------

route("GET", "/api/admin/overview", async (req, res) => {
  await requireAdmin(req);
  const allUsers = await all("SELECT * FROM users");
  const payments = await all("SELECT * FROM payment_requests");
  const confirmed = payments.filter((p) => p.status === "confirmado");
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const supportRow = await get("SELECT COUNT(*) AS n FROM support_messages");
  const feedbackRow = await get("SELECT COUNT(*) AS n FROM feedback_entries");
  sendJson(res, 200, {
    totalUsers: allUsers.length,
    trialUsers: allUsers.filter((u) => u.plan !== "active").length,
    activeUsers: allUsers.filter((u) => u.plan === "active").length,
    pendingPayments: payments.filter((p) => p.status === "pendente").length,
    confirmedPayments: confirmed.length,
    rejectedPayments: payments.filter((p) => p.status === "recusado").length,
    totalRevenueCents: confirmed.reduce((sum, p) => sum + p.total_cents, 0),
    startSales: confirmed.filter((p) => p.tier === "start").length,
    proSales: confirmed.filter((p) => p.tier === "pro").length,
    ultraSales: confirmed.filter((p) => p.tier === "ultra").length,
    megaSales: confirmed.filter((p) => p.tier === "mega").length,
    masterSales: confirmed.filter((p) => p.tier === "master").length,
    materialSales: confirmed.filter((p) => p.material === 1).length,
    newUsers7d: allUsers.filter((u) => u.created_at >= weekAgo).length,
    supportMessages: Number(supportRow?.n ?? 0),
    feedbackCount: Number(feedbackRow?.n ?? 0),
  });
});

route("GET", "/api/admin/users", async (req, res) => {
  await requireAdmin(req);
  const rows = await all("SELECT * FROM users ORDER BY id DESC");
  sendJson(res, 200, {
    users: rows.map((u) => {
      const info = planInfoOf(u);
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        plan: info.active ? "active" : "trial",
        planTier: u.plan_tier ?? null,
        planMaterial: u.plan_material === 1,
        planExpiresAt: info.expiresAt ? new Date(info.expiresAt).toISOString() : null,
        planExpired: info.expired,
        isAdmin: u.is_admin === 1,
        createdAt: new Date(u.created_at).toISOString(),
        planActivatedAt: u.plan_activated_at ? new Date(u.plan_activated_at).toISOString() : null,
      };
    }),
  });
});

route("GET", "/api/admin/payments", async (req, res) => {
  await requireAdmin(req);
  await ensurePaymentRequestsSourceColumn();
  const rows = await all(
    `SELECT p.*, u.name AS user_name, u.email AS user_email FROM payment_requests p
     JOIN users u ON u.id = p.user_id ORDER BY p.id DESC`,
  );
  sendJson(res, 200, {
    payments: rows.map((r) => mergePayment(r, { name: r.user_name, email: r.user_email })),
  });
});

route("POST", "/api/admin/payments/:id/confirm", async (req, res, _body, _query, params) => {
  const { user: admin } = await requireAdmin(req);
  const payment = await get("SELECT * FROM payment_requests WHERE id = ?", [Number(params.id)]);
  if (!payment) throw httpError(404, "Pedido não encontrado.");
  if (payment.status !== "pendente") throw httpError(400, "Este pedido já foi decidido. Atualize a lista.");
  const now = Date.now();
  await run(
    "UPDATE payment_requests SET status = 'confirmado', decided_at = ?, decided_by = ? WHERE id = ?",
    [now, admin.id, payment.id],
  );
  // Confirmar o pagamento libera o plano por 30 dias a partir de agora.
  await run(
    "UPDATE users SET plan = 'active', plan_tier = ?, plan_material = ?, plan_activated_at = ?, plan_expires_at = ? WHERE id = ?",
    [payment.tier, payment.material, now, now + PLAN_MS, payment.user_id],
  );
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/admin/payments/:id/reject", async (req, res, _body, _query, params) => {
  const { user: admin } = await requireAdmin(req);
  const payment = await get("SELECT * FROM payment_requests WHERE id = ?", [Number(params.id)]);
  if (!payment) throw httpError(404, "Pedido não encontrado.");
  if (payment.status !== "pendente") throw httpError(400, "Este pedido já foi decidido. Atualize a lista.");
  await run(
    "UPDATE payment_requests SET status = 'recusado', decided_at = ?, decided_by = ? WHERE id = ?",
    [Date.now(), admin.id, payment.id],
  );
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/admin/users/:id/activate", async (req, res, body, _query, params) => {
  await requireAdmin(req);
  const tier = String(body.tier ?? "");
  if (!PLAN_TIERS.includes(tier)) throw httpError(400, "Plano inválido.");
  const now = Date.now();
  // Liberação manual também vale 30 dias, igual à confirmação de pagamento.
  await run(
    "UPDATE users SET plan = 'active', plan_tier = ?, plan_activated_at = ?, plan_expires_at = ? WHERE id = ?",
    [tier, now, now + PLAN_MS, Number(params.id)],
  );
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/admin/users/:id/revoke", async (req, res, _body, _query, params) => {
  const { user: admin } = await requireAdmin(req);
  if (Number(params.id) === admin.id) {
    throw httpError(400, "Você não pode revogar a sua própria conta de administrador por aqui.");
  }
  await run(
    "UPDATE users SET plan = 'trial', plan_tier = NULL, plan_material = 0, plan_activated_at = NULL, plan_expires_at = NULL WHERE id = ?",
    [Number(params.id)],
  );
  sendJson(res, 200, { ok: true });
});

// ---------- login com Google (OAuth 2.0 de verdade) ----------
// O Google devolve o login para GET /auth/google/callback. Esse endereço
// precisa estar cadastrado no Google Cloud Console (veja o GUIA-PUBLICACAO.md).
//
// O "state" (proteção contra CSRF) vai assinado com HMAC e com validade de
// 10 minutos embutida: assim ele continua válido mesmo quando a tela de
// login e o retorno caem em funções diferentes da Vercel, sem depender de
// memória compartilhada entre elas.

function signGoogleState() {
  const payload = Buffer.from(
    JSON.stringify({ n: randomBytes(12).toString("hex"), exp: Date.now() + 10 * 60 * 1000 }),
  ).toString("base64url");
  const sig = createHmac("sha256", GOOGLE_CLIENT_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function checkGoogleState(state) {
  if (!state || typeof state !== "string") return false;
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return false;
  const expected = createHmac("sha256", GOOGLE_CLIENT_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof data.exp === "number" && data.exp > Date.now();
  } catch {
    return false;
  }
}

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = req.headers["x-forwarded-proto"] || "http";
  return `${proto}://${req.headers.host}`;
}

async function googleAuth(req, res) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    redirect(res, "/#google=nao-configurado");
    return;
  }
  const state = signGoogleState();
  const redirectUri = `${baseUrl(req)}/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  redirect(res, `https://accounts.google.com/o/oauth2/v2/auth?${params}`);
}

async function googleCallback(req, res, query) {
  try {
    const code = query.get("code");
    const state = query.get("state");
    if (!code || !checkGoogleState(state)) {
      redirect(res, "/#google=erro");
      return;
    }
    const redirectUri = `${baseUrl(req)}/auth/google/callback`;
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) {
      redirect(res, "/#google=erro");
      return;
    }
    const tokenData = await tokenRes.json();
    const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!infoRes.ok) {
      redirect(res, "/#google=erro");
      return;
    }
    const profile = await infoRes.json();
    const googleId = String(profile.sub ?? "");
    const email = String(profile.email ?? "").trim().toLowerCase();
    if (!googleId || !email || profile.email_verified === false) {
      redirect(res, "/#google=erro");
      return;
    }
    let user = await get("SELECT * FROM users WHERE google_id = ?", [googleId]);
    if (!user) {
      user = await get("SELECT * FROM users WHERE email = ?", [email]);
      if (user) {
        // Conta de e-mail já existente: vincula o Google a ela.
        await run("UPDATE users SET google_id = ? WHERE id = ?", [googleId, user.id]);
      } else {
        const name = String(profile.name ?? email.split("@")[0] ?? "Usuário").slice(0, 80);
        // Cadastro novo pelo Google também conta no limite por IP. O
        // login de quem já tem conta não passa por aqui, então não trava.
        await checkSignupRateLimit(req);
        user = await createAccount({ name, email, passwordHash: "", googleId });
      }
    }
    if (user.locked_until && user.locked_until > Date.now()) {
      redirect(res, "/#google=bloqueado");
      return;
    }
    const token = await createSession(user.id);
    const payload = encodeURIComponent(
      JSON.stringify({ token, user: publicUser(user) }),
    );
    redirect(res, `/#google=${payload}`);
  } catch {
    redirect(res, "/#google=erro");
  }
}

// ---------- servidor HTTP ----------

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Na Vercel o corpo pode já vir lido (req.body) em alguns tipos de
    // conteúdo; nesse caso não há fluxo para ler de novo.
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === "object") return resolve(req.body);
      if (typeof req.body === "string" && req.body.length > 0) {
        // Guarda o corpo cru: os webhooks da Kiwify (HMAC-SHA1) e da Cakto
        // (HMAC-SHA256) validam a assinatura sobre os bytes exatos
        // recebidos (ver rotas abaixo).
        req.rawBody = req.body;
        try {
          return resolve(JSON.parse(req.body));
        } catch {
          return reject(httpError(400, "Conteúdo inválido."));
        }
      }
      return resolve({});
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(httpError(413, "Conteúdo muito grande."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      // Guarda o corpo cru: os webhooks da Kiwify (HMAC-SHA1) e da Cakto
      // (HMAC-SHA256) validam a assinatura sobre os bytes exatos recebidos
      // (ver rotas abaixo).
      req.rawBody = raw;
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError(400, "Conteúdo inválido."));
      }
    });
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function serveStatic(req, res, pathname) {
  let rel = pathname === "/" ? "index.html" : pathname.slice(1);
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  let file = join(PUBLIC_DIR, rel);
  if (!existsSync(file) || !statSync(file).isFile()) {
    // SPA: qualquer caminho desconhecido devolve o app.
    file = join(PUBLIC_DIR, "index.html");
    rel = "index.html";
  }
  const body = readFileSync(file);
  res.writeHead(200, {
    "Content-Type": MIME[extname(rel)] ?? "application/octet-stream",
    "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff",
    // A tela de login/cadastro também é arquivo estático: sem o DENY aqui,
    // ela podia ser aberta dentro de um iframe de outro site (clickjacking).
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

// Ponto de entrada único: usado pelo servidor comum (server/index.mjs) e
// pela função da Vercel (api/index.js). O banco é preparado na primeira
// requisição (ensureDb), porque na Vercel não existe etapa de "ligar".
export async function handleRequest(req, res) {
  try {
    await ensureDb();
    // Limpeza do lote de contas falsas de 2026-12-11: um pedaço por
    // requisição até zerar. Se falhar, só registra e segue — a limpeza
    // nunca pode derrubar a requisição do usuário.
    try {
      await cleanupFakeAccounts();
    } catch (e) {
      console.error("[webhunter] limpeza de contas falsas falhou:", e && e.message ? e.message : e);
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    if (pathname === "/auth/google") return void (await googleAuth(req, res));
    if (pathname === "/auth/google/callback") return void (await googleCallback(req, res, url.searchParams));
    if (pathname.startsWith("/api/")) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.regex.exec(pathname);
        if (!m) continue;
        const params = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        const body = req.method === "POST" ? await readBody(req) : {};
        return void (await r.handler(req, res, body, url.searchParams, params));
      }
      return sendJson(res, 404, { error: "Rota não encontrada." });
    }
    if (req.method !== "GET") return sendJson(res, 405, { error: "Método não permitido." });
    serveStatic(req, res, pathname);
  } catch (e) {
    const status = e && typeof e === "object" && "status" in e ? e.status : 500;
    if (status === 500) console.error(e);
    try {
      // Erro 500 nunca devolve a mensagem crua: ela pode vir do banco
      // (ex.: "UNIQUE constraint failed: users.email") e revelar nomes de
      // tabelas e colunas. Erros com status próprio (400/401/403/404/429)
      // são mensagens feitas para o usuário e continuam iguais.
      sendJson(res, status, {
        error: status === 500 ? "Erro inesperado. Tente de novo." : (e instanceof Error ? e.message : "Erro inesperado. Tente de novo."),
        ...(e && typeof e === "object" && e.code ? { code: e.code } : {}),
      });
    } catch {
      // A resposta já tinha começado (ex.: arquivo estático): nada a fazer.
    }
  }
}

// Só para o log de abertura do servidor comum.
export function dbModeLabel() {
  return usingTurso ? "Turso (TURSO_DATABASE_URL)" : usingPostgres ? "Postgres (DATABASE_URL)" : "SQLite local";
}
