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
import { all, get, run, ensureDb, usingPostgres } from "./db.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, "..", "public");
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const TRIAL_LEADS = 10;
const TRIAL_MESSAGES = 10;
const PLAN_TOTAL_CENTS = { pro: 1990, ultra: 3490 };
const MATERIAL_CENTS = 1000;

// Planos pagos: valem 30 dias a partir da liberação. Dentro da validade,
// cada busca executada conta 1 no limite do dia (Pro 350, Ultra 700) e cada
// envio conta 1 no limite de 200 envios por dia, igual para os dois planos.
// Vencidos os 30 dias, a conta volta ao comportamento do teste grátis.
const PLAN_DAYS = 30;
const PLAN_MS = PLAN_DAYS * 24 * 60 * 60 * 1000;
const PLAN_SEARCHES_PER_DAY = { pro: 350, ultra: 700 };
const PLAN_SENDS_PER_DAY = 200;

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
  if (!user) throw httpError(401, "Sessão expirada. Entre de novo na sua conta.");
  return { user, token };
}

async function requireAdmin(req) {
  const ctx = await requireUser(req);
  if (ctx.user.is_admin !== 1) throw httpError(403, "Área restrita ao administrador do WebHunter.");
  return ctx;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- plano da conta (validade e limites do dia) ----------

function planInfoOf(user) {
  const tier = user.plan_tier === "ultra" ? "ultra" : user.plan_tier === "pro" ? "pro" : null;
  if (user.plan !== "active") {
    return { active: false, expired: false, tier, expiresAt: null, searchesPerDay: 0, sendsPerDay: 0 };
  }
  // Contas liberadas antes desta regra não têm plan_expires_at gravado: a
  // validade é calculada da data de liberação + 30 dias.
  const expiresAt =
    user.plan_expires_at ??
    (user.plan_activated_at ? user.plan_activated_at + PLAN_MS : null);
  const expired = expiresAt !== null && expiresAt <= Date.now();
  const effectiveTier = tier ?? "pro";
  return {
    active: !expired,
    expired,
    tier: effectiveTier,
    expiresAt,
    searchesPerDay: expired ? 0 : PLAN_SEARCHES_PER_DAY[effectiveTier],
    sendsPerDay: expired ? 0 : PLAN_SENDS_PER_DAY,
  };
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

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, isAdmin: u.is_admin === 1 };
}

async function visibleCompanies(userId) {
  return all(
    "SELECT * FROM companies WHERE owner_user_id IS NULL OR owner_user_id = ? ORDER BY city, name",
    [userId],
  );
}

async function leadsByUser(userId) {
  const rows = await all("SELECT * FROM user_leads WHERE user_id = ?", [userId]);
  return new Map(rows.map((l) => [l.company_id, l]));
}

function mergeCompany(c, lead) {
  const phone = lead?.phone_override ?? c.phone;
  return {
    id: c.id,
    name: c.name,
    segment: c.segment,
    address: c.address,
    phone,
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
  };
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
    createdAt: new Date(p.created_at).toISOString(),
    decidedAt: p.decided_at ? new Date(p.decided_at).toISOString() : null,
  };
}

async function createAccount({ name, email, passwordHash, googleId }) {
  const countRow = await get("SELECT COUNT(*) AS n FROM users");
  // A primeira conta criada no WebHunter é a do dono: ela nasce administradora.
  const isAdmin = Number(countRow?.n ?? 0) === 0 ? 1 : 0;
  const info = await run(
    "INSERT INTO users (name, email, password_hash, google_id, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [name, email, passwordHash ?? "", googleId ?? null, isAdmin, Date.now()],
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
//   endpoint antigo devolve 403 "forbidden" para tokens novos, então, quando
//   ele recusa, o saldo vem do relatório oficial de conta (Account money /
//   settlement report): POST /v1/account/settlement_report gera o relatório,
//   GET /v1/account/settlement_report/task/{id} acompanha o status e
//   GET /v1/account/settlement_report/{file_name} baixa o CSV, do qual o
//   saldo sai do último BALANCE_AMOUNT. O saldo fica em cache no banco
//   (tabela mp_balance_cache) por 15 minutos;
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

// ---------- saldo pelo relatório oficial (Account money report) ----------
//
// O endpoint antigo de saldo (GET /users/{id}/mercadopago_account/balance)
// devolve 403 "forbidden" para tokens novos, mesmo válidos. A documentação
// atual do Mercado Pago trata o saldo como relatório para baixar: gera-se o
// Account money report (settlement report) dos últimos 30 dias, acompanha-se
// a tarefa até ficar pronta e baixa-se o CSV. O saldo é o último
// BALANCE_AMOUNT do arquivo; o disponível sai das linhas RECORD_TYPE
// (initial_available_balance, release e available_balance).
// O servidor roda como função serverless, sem trabalho em segundo plano:
// o fluxo avança em etapas dentro das chamadas normais (uma chamada gera o
// relatório, as seguintes consultam o status e baixam quando pronto) e o
// resultado fica em cache por 15 minutos. Saldo nunca é inventado: sem
// saldo conhecido, a resposta diz isso com honestidade.

// Parser de CSV à mão (sem dependências novas): trata campos entre aspas
// (com "" escapado e quebras de linha dentro do campo) e detecta o
// separador pela primeira linha (";" é o padrão dos relatórios no Brasil;
// "," é o alternativo).
function parseCsvText(text, separator) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === separator) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// Número do relatório: aceita "1.234,56" (ponto de milhar + vírgula
// decimal), "1234,56" (vírgula decimal) e "1234.56" (ponto decimal).
function parseMpMoney(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim().replace(/[\s ]/g, "");
  if (!s) return null;
  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  const hasDot = s.includes(".");
  const hasComma = s.includes(",");
  if (hasDot && hasComma) {
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) s = s.replace(/\./g, "").replace(",", ".");
    else s = s.replace(/,/g, "");
  } else if (hasComma) {
    s = s.replace(",", ".");
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const v = Number(s);
  if (!Number.isFinite(v)) return null;
  return negative ? -v : v;
}

// Extrai o saldo do CSV do Account money report. Devolve centavos.
// Relatório sem nenhuma linha de movimento (só o cabeçalho) significa
// conta sem movimentos no período: saldo zero. Formato antigo do relatório
// (sem RECORD_TYPE/BALANCE_AMOUNT) não permite determinar o saldo absoluto:
// devolve erro honesto em vez de somar movimentos e fingir que é o saldo.
function balanceFromSettlementCsv(csvText) {
  const firstLine = String(csvText).split(/\r?\n/, 1)[0] ?? "";
  const semi = (firstLine.match(/;/g) || []).length;
  const comma = (firstLine.match(/,/g) || []).length;
  const separator = semi > 0 || comma === 0 ? ";" : ",";
  const rows = parseCsvText(String(csvText), separator).filter((r) =>
    r.some((c) => String(c).trim() !== ""),
  );
  if (rows.length === 0) throw new Error("O relatório do Mercado Pago veio vazio.");
  const header = rows[0].map((h) => String(h).trim().toUpperCase());
  const col = (name) => header.indexOf(name);
  const iRecord = col("RECORD_TYPE");
  const iBalance = col("BALANCE_AMOUNT");
  const iCredit = col("NET_CREDIT_AMOUNT");
  const iDebit = col("NET_DEBIT_AMOUNT");
  const data = rows.slice(1);
  if (data.length === 0) {
    return { totalCents: 0, availableCents: 0, unavailableCents: 0, empty: true };
  }
  if (iRecord < 0 || iBalance < 0) {
    throw new Error(
      "O relatório do Mercado Pago veio num formato sem o saldo (coluna BALANCE_AMOUNT ausente).",
    );
  }
  let total = null;
  let available = null;
  for (const r of data) {
    const rec = String(r[iRecord] ?? "").trim().toLowerCase();
    const bal = parseMpMoney(r[iBalance]);
    const credit = iCredit >= 0 ? parseMpMoney(r[iCredit]) : null;
    const debit = iDebit >= 0 ? parseMpMoney(r[iDebit]) : null;
    if (bal !== null) total = bal;
    if (rec === "initial_available_balance") {
      available = bal !== null ? bal : (credit !== null ? credit : available);
    } else if (rec === "release") {
      available = (available ?? 0) + (credit ?? 0) - (debit ?? 0);
    } else if (rec === "available_balance") {
      if (bal !== null) available = bal;
    }
  }
  if (total === null) {
    throw new Error("Não foi possível determinar o saldo a partir do relatório do Mercado Pago.");
  }
  // Sem nenhuma linha que informe o disponível: as vendas do WebHunter são
  // só Pix, com liberação imediata, então o disponível é o total. Se um dia
  // houver pagamento não-Pix, as linhas de release passam a corrigir o valor.
  if (available === null) available = total;
  if (available > total) available = total;
  const totalCents = Math.round(total * 100);
  const availableCents = Math.round(available * 100);
  return {
    totalCents,
    availableCents,
    unavailableCents: Math.max(0, totalCents - availableCents),
    empty: false,
  };
}

const MP_BALANCE_CACHE_MS = 15 * 60 * 1000;
const MP_REPORT_TASK_TIMEOUT_MS = 2 * 60 * 60 * 1000;
// Colunas que o relatório precisa ter para o saldo ser extraído. Se a
// configuração da conta não tiver alguma, ela é acrescentada (melhor
// esforço, sem apagar as colunas que já existem).
const MP_REPORT_COLUMNS = [
  "DATE",
  "SOURCE_ID",
  "RECORD_TYPE",
  "DESCRIPTION",
  "NET_CREDIT_AMOUNT",
  "NET_DEBIT_AMOUNT",
  "GROSS_AMOUNT",
  "MP_FEE_AMOUNT",
  "BALANCE_AMOUNT",
];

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

function mpReportPeriod() {
  const end = new Date();
  const begin = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  const iso = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");
  return { beginDate: iso(begin), endDate: iso(end) };
}

async function ensureSettlementReportColumns(accessToken) {
  try {
    const res = await mpRequest({
      method: "GET",
      path: "/v1/account/settlement_report/config",
      accessToken,
    });
    if (res.status !== 200) return;
    const cfg = parseMpJson(res.bodyText);
    if (!cfg || !Array.isArray(cfg.columns)) return;
    const have = new Set(cfg.columns.map((c) => String(c?.key ?? c ?? "").toUpperCase()));
    const missing = MP_REPORT_COLUMNS.filter((k) => !have.has(k));
    if (missing.length === 0) return;
    const columns = [
      ...cfg.columns.map((c) => ({ key: String(c?.key ?? c ?? "") })).filter((c) => c.key),
      ...missing.map((key) => ({ key })),
    ];
    const body = { columns };
    for (const k of [
      "file_name_prefix",
      "show_fee_prevision",
      "show_chargeback_cancel",
      "coupon_detailed",
      "include_withdraw",
      "shipping_detail",
      "refund_detailed",
      "display_timezone",
      "header_language",
      "frequency",
      "sftp_info",
      "separator",
    ]) {
      if (cfg[k] !== undefined) body[k] = cfg[k];
    }
    await mpRequest({
      method: "PUT",
      path: "/v1/account/settlement_report/config",
      accessToken,
      bodyJson: JSON.stringify(body),
    });
  } catch {
    // Melhor esforço: se não der para ajustar as colunas, o relatório é
    // gerado com a configuração atual e o parser diz se faltar o saldo.
  }
}

async function createSettlementReport(accessToken) {
  const { beginDate, endDate } = mpReportPeriod();
  const attempt = (begin, end) =>
    mpRequest({
      method: "POST",
      path: "/v1/account/settlement_report",
      accessToken,
      bodyJson: JSON.stringify({ begin_date: begin, end_date: end }),
    });
  let res = await attempt(beginDate, endDate);
  if (res.status === 400) {
    const j = parseMpJson(res.bodyText);
    const msg = String(j?.message ?? j?.error ?? "");
    if (/end_date/i.test(msg)) {
      // O Mercado Pago não aceita a data final de hoje: tenta até ontem.
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      yesterday.setUTCHours(23, 59, 59, 0);
      res = await attempt(beginDate, yesterday.toISOString().replace(/\.\d+Z$/, "Z"));
    }
  }
  const json = parseMpJson(res.bodyText);
  if ((res.status !== 202 && res.status !== 200 && res.status !== 201) || !json || typeof json.id !== "number") {
    throw new Error(
      mpErrorMessage(res.status, json, "Não foi possível gerar o relatório de saldo do Mercado Pago."),
    );
  }
  return { taskId: String(json.id) };
}

async function getSettlementTask(accessToken, taskId) {
  const res = await mpRequest({
    method: "GET",
    path: `/v1/account/settlement_report/task/${encodeURIComponent(taskId)}`,
    accessToken,
  });
  // 404 logo após a criação: a tarefa ainda não apareceu; trata como
  // pendente em vez de erro.
  if (res.status === 404) return { status: "pending" };
  const json = parseMpJson(res.bodyText);
  if (res.status !== 200 || !json) {
    throw new Error(
      mpErrorMessage(res.status, json, "Não foi possível consultar o relatório de saldo do Mercado Pago."),
    );
  }
  return json;
}

function settlementTaskFileName(taskJson) {
  if (!taskJson || typeof taskJson !== "object") return null;
  if (typeof taskJson.file_name === "string" && taskJson.file_name) return taskJson.file_name;
  if (typeof taskJson.fileName === "string" && taskJson.fileName) return taskJson.fileName;
  const files = Array.isArray(taskJson.files) ? taskJson.files : [];
  for (const f of files) {
    if (f && typeof f.file_name === "string" && f.file_name) return f.file_name;
    if (f && typeof f.url === "string" && f.url) {
      const m = f.url.match(/([^/?#]+\.csv)/i);
      if (m) return m[1];
    }
  }
  return null;
}

async function findSettlementFileName(accessToken, taskId) {
  const res = await mpRequest({
    method: "GET",
    path: `/v1/account/settlement_report/search?id=${encodeURIComponent(taskId)}`,
    accessToken,
  });
  if (res.status !== 200) return null;
  let data = null;
  try {
    data = JSON.parse(res.bodyText);
  } catch {
    return null;
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : [];
  for (const item of list) {
    if (item && typeof item.file_name === "string" && item.file_name) return item.file_name;
  }
  return null;
}

async function downloadSettlementReport(accessToken, fileName) {
  const res = await mpRequest({
    method: "GET",
    path: `/v1/account/settlement_report/${encodeURIComponent(fileName)}`,
    accessToken,
    maxChars: 1000000,
  });
  if (res.status !== 200 || !res.bodyText) {
    const json = parseMpJson(res.bodyText);
    throw new Error(
      mpErrorMessage(res.status, json, "Não foi possível baixar o relatório de saldo do Mercado Pago."),
    );
  }
  return res.bodyText;
}

// Resolve o saldo: caminho rápido (endpoint de saldo) primeiro; se ele
// recusar o token (403/401), usa o relatório oficial. Devolve sempre
// { balance, status, updatedAt, error } e nunca inventa saldo:
// - status "live": saldo lido no endpoint de saldo.
// - status "report": saldo lido do relatório (em cache ou agora).
// - status "updating": o relatório ainda está gerando; balance traz o
//   saldo em cache, se houver, ou null.
// - status "error": não foi possível saber o saldo; error explica o motivo.
async function resolveMpBalance(accessToken) {
  const cache = await loadMpBalanceCache();
  const now = Date.now();
  const cacheBalance =
    cache && cache.totalCents !== null && cache.availableCents !== null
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
      status: cache.source === "live" ? "live" : "report",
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
    // Só a recusa do endpoint de saldo (401/403) leva ao relatório. Token
    // inválido, rede fora do ar e outros erros voltam como erro honesto.
    if (!(e instanceof Error) || e.mpRefused !== true) throw e;
  }
  // Caminho do relatório (Account money / settlement report).
  const updating = {
    balance: cacheBalance,
    status: "updating",
    updatedAt: cache?.readAt ?? null,
    error: cacheBalance
      ? null
      : "O saldo está sendo atualizado pelo relatório do Mercado Pago. Volte em instantes.",
  };
  let taskId = cache?.reportTaskId ?? null;
  const taskCreatedAt = cache?.reportTaskCreatedAt ?? null;
  if (!taskId || !taskCreatedAt || now - taskCreatedAt > MP_REPORT_TASK_TIMEOUT_MS) {
    taskId = null;
  }
  if (!taskId) {
    await ensureSettlementReportColumns(accessToken);
    const created = await createSettlementReport(accessToken);
    await saveMpBalanceCache({
      reportTaskId: created.taskId,
      reportTaskCreatedAt: now,
      reportTaskStatus: "pending",
    });
    return updating;
  }
  const task = await getSettlementTask(accessToken, taskId);
  const taskStatus = String(task.status ?? "pending").toLowerCase();
  if (taskStatus === "processed") {
    let fileName = settlementTaskFileName(task);
    if (!fileName) fileName = await findSettlementFileName(accessToken, taskId);
    if (!fileName) {
      throw new Error(
        "O relatório de saldo do Mercado Pago ficou pronto, mas não foi possível encontrar o arquivo para baixar.",
      );
    }
    const csv = await downloadSettlementReport(accessToken, fileName);
    const parsed = balanceFromSettlementCsv(csv);
    await saveMpBalanceCache({
      totalCents: parsed.totalCents,
      availableCents: parsed.availableCents,
      unavailableCents: parsed.unavailableCents,
      source: "report",
      readAt: now,
      reportTaskId: null,
      reportTaskCreatedAt: null,
      reportTaskStatus: "processed",
    });
    return { balance: parsed, status: "report", updatedAt: now, error: null };
  }
  if (taskStatus === "failed" || taskStatus === "deleted") {
    await saveMpBalanceCache({
      reportTaskId: null,
      reportTaskCreatedAt: null,
      reportTaskStatus: taskStatus,
    });
    return {
      balance: cacheBalance,
      status: "error",
      updatedAt: cache?.readAt ?? null,
      error: "O Mercado Pago não conseguiu gerar o relatório de saldo. Tente atualizar de novo em instantes.",
    };
  }
  // pending / processing: continua atualizando.
  await saveMpBalanceCache({ reportTaskStatus: taskStatus });
  return updating;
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
  const user = await get("SELECT * FROM users WHERE email = ?", [email]);
  const now = Date.now();
  if (user?.locked_until && user.locked_until > now) {
    const minutes = Math.max(1, Math.ceil((user.locked_until - now) / 60000));
    throw httpError(400, `Conta bloqueada por muitas tentativas de login erradas. Tente de novo em ${minutes} min.`);
  }
  const valid = verifyPassword(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
  if (!user || !valid) {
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

route("POST", "/api/change-password", async (req, res, body) => {
  const { user, token } = await requireUser(req);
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
  const companies = await visibleCompanies(user.id);
  const leadMap = await leadsByUser(user.id);
  const merged = companies.map((c) => mergeCompany(c, leadMap.get(c.id)));
  const segMap = new Map();
  const cityMap = new Map();
  for (const c of merged) {
    segMap.set(c.segment, (segMap.get(c.segment) ?? 0) + 1);
    const key = `${c.city}|${c.state}`;
    const cur = cityMap.get(key) ?? { name: c.city, state: c.state, count: 0 };
    cur.count++;
    cityMap.set(key, cur);
  }
  const sends = await all("SELECT created_at FROM send_log WHERE user_id = ?", [user.id]);
  const today = new Date();
  const sentToday = sends.filter((s) => isSameLocalDay(s.created_at, today)).length;
  const leads = [...leadMap.values()];
  const discoveredLeads = leads.filter((l) => l.discovered_at);
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const info = planInfoOf(user);
  const isTrial = !info.active;
  const searchesToday = info.active ? await searchesTodayCount(user.id) : 0;
  sendJson(res, 200, {
    total: merged.length,
    realCount: merged.filter((c) => c.isReal).length,
    withPhone: merged.filter((c) => c.phone).length,
    noSite: merged.filter((c) => c.siteStatus === "sem site").length,
    weakSite: merged.filter((c) => c.siteStatus === "site fraco").length,
    notContacted: merged.filter((c) => c.status === "nao_contatado").length,
    contacted: merged.filter((c) => c.status === "contatado" || c.status === "respondeu").length,
    interested: merged.filter((c) => c.status === "interessado").length,
    closed: merged.filter((c) => c.status === "fechado").length,
    sentToday,
    sentTotal: sends.length,
    plan: info.active ? "active" : "trial",
    planTier: user.plan_tier ?? null,
    planMaterial: user.plan_material === 1,
    planExpiresAt: info.expiresAt ? new Date(info.expiresAt).toISOString() : null,
    planExpired: info.expired,
    searchesToday,
    searchesRemainingToday: info.active ? Math.max(0, info.searchesPerDay - searchesToday) : -1,
    sendsRemainingToday: info.active ? Math.max(0, info.sendsPerDay - sentToday) : -1,
    searchLimitPerDay: info.searchesPerDay,
    sendLimitPerDay: info.sendsPerDay,
    discoveredCount: discoveredLeads.length,
    newLeads7d: discoveredLeads.filter((l) => l.discovered_at >= weekAgo).length,
    leadsRemaining: isTrial ? Math.max(0, TRIAL_LEADS - discoveredLeads.length) : -1,
    messagesRemaining: isTrial ? Math.max(0, TRIAL_MESSAGES - sends.length) : -1,
    responded: merged.filter((c) => c.status === "respondeu" || c.status === "interessado" || c.status === "fechado").length,
    segments: [...segMap.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    cities: [...cityMap.values()].sort((a, b) => b.count - a.count),
  });
});

route("POST", "/api/search", async (req, res, body) => {
  const { user } = await requireUser(req);
  const city = String(body.city ?? "");
  const state = String(body.state ?? "");
  const segments = Array.isArray(body.segments) ? body.segments.map(String).slice(0, 12) : [];
  const limit = Math.min(10, Math.max(1, Number(body.limit ?? 10) || 10));
  const info = planInfoOf(user);
  const isTrial = !info.active;
  let searchesToday = 0;
  if (info.active) {
    searchesToday = await searchesTodayCount(user.id);
    if (searchesToday >= info.searchesPerDay) {
      throw httpError(
        400,
        `Você atingiu o limite de ${info.searchesPerDay} buscas de hoje do plano ${info.tier === "ultra" ? "Ultra" : "Pro"}. O limite renova amanhã. Para buscar mais hoje, fale com o suporte.`,
      );
    }
  }
  const companies = await visibleCompanies(user.id);
  const leadMap = await leadsByUser(user.id);
  const discoveredCount = [...leadMap.values()].filter((l) => l.discovered_at).length;
  let allowed = limit;
  let cappedByTrial = false;
  if (isTrial) {
    allowed = Math.min(allowed, Math.max(0, TRIAL_LEADS - discoveredCount));
    if (allowed < limit) cappedByTrial = true;
  }
  const candidates = companies
    .filter((c) => !leadMap.get(c.id)?.discovered_at)
    .filter((c) => !city || c.city === city)
    .filter((c) => !state || c.state === state)
    .filter((c) => segments.length === 0 || segments.includes(c.segment));
  const picked = candidates.slice(0, allowed);
  const now = Date.now();
  const found = [];
  for (const c of picked) {
    const existing = leadMap.get(c.id);
    if (existing) {
      await run("UPDATE user_leads SET discovered_at = ?, updated_at = ? WHERE id = ?", [now, now, existing.id]);
      found.push(mergeCompany(c, { ...existing, discovered_at: now }));
    } else {
      const insertInfo = await run(
        "INSERT INTO user_leads (user_id, company_id, discovered_at, updated_at) VALUES (?, ?, ?, ?)",
        [user.id, c.id, now, now],
        { returningId: true },
      );
      const row = await get("SELECT * FROM user_leads WHERE id = ?", [Number(insertInfo.lastInsertRowid)]);
      found.push(mergeCompany(c, row));
    }
  }
  // A busca executada conta 1 no limite do dia do plano, tenha ela
  // encontrado contatos novos ou não.
  if (info.active) {
    await run("INSERT INTO search_log (user_id, found_count, created_at) VALUES (?, ?, ?)", [user.id, found.length, now]);
    searchesToday += 1;
  }
  sendJson(res, 200, {
    found,
    totalDiscovered: discoveredCount + found.length,
    cappedByTrial,
    searchesRemainingToday: info.active ? Math.max(0, info.searchesPerDay - searchesToday) : -1,
    planExpired: info.expired,
  });
});

route("GET", "/api/companies", async (req, res, _body, query) => {
  const { user } = await requireUser(req);
  const companies = await visibleCompanies(user.id);
  const leadMap = await leadsByUser(user.id);
  let merged = companies.map((c) => mergeCompany(c, leadMap.get(c.id)));
  const q = (query.get("query") ?? "").trim().toLowerCase();
  if (q) {
    merged = merged.filter(
      (c) => c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q) || c.segment.toLowerCase().includes(q),
    );
  }
  const city = query.get("city") ?? "";
  const state = query.get("state") ?? "";
  const segment = query.get("segment") ?? "";
  const siteStatus = query.get("siteStatus") ?? "";
  const status = query.get("status") ?? "";
  if (city) merged = merged.filter((c) => c.city === city);
  if (state) merged = merged.filter((c) => c.state === state);
  if (segment) merged = merged.filter((c) => c.segment === segment);
  if (siteStatus) merged = merged.filter((c) => c.siteStatus === siteStatus);
  if (status) merged = merged.filter((c) => c.status === status);
  if (query.get("onlyWithPhone") === "1") merged = merged.filter((c) => c.phone);
  if (query.get("onlyFavorites") === "1") merged = merged.filter((c) => c.favorite);
  if (query.get("onlyMine") === "1") merged = merged.filter((c) => !c.isReal);
  sendJson(res, 200, { companies: merged });
});

route("POST", "/api/leads/:companyId", async (req, res, body, _query, params) => {
  const { user } = await requireUser(req);
  const companyId = Number(params.companyId);
  if (!Number.isInteger(companyId) || companyId <= 0) throw httpError(400, "Empresa inválida.");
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
  };
  const now = Date.now();
  if (current) {
    await run(
      "UPDATE user_leads SET status = ?, notes = ?, favorite = ?, phone_override = ?, updated_at = ? WHERE id = ?",
      [values.status, String(values.notes).slice(0, 1000), values.favorite, values.phoneOverride, now, current.id],
    );
  } else {
    await run(
      "INSERT INTO user_leads (user_id, company_id, status, notes, favorite, phone_override, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [user.id, companyId, values.status, String(values.notes).slice(0, 1000), values.favorite, values.phoneOverride, now],
    );
  }
  sendJson(res, 200, { ok: true });
});

route("GET", "/api/templates", async (req, res) => {
  const { user } = await requireUser(req);
  const rows = await all("SELECT id, title, body FROM templates WHERE user_id = ? ORDER BY id", [user.id]);
  sendJson(res, 200, { templates: rows });
});

route("POST", "/api/templates", async (req, res, body) => {
  const { user } = await requireUser(req);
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
  const lead = await get(
    "SELECT * FROM user_leads WHERE user_id = ? AND company_id = ?",
    [user.id, company.id],
  );
  const phone = lead?.phone_override ?? company.phone;
  if (!phone) throw httpError(400, "Esta empresa não tem telefone real cadastrado.");
  if (phoneKindOf(phone) === "landline") {
    throw httpError(400, "Este número é um telefone fixo e não tem WhatsApp. Ligue para a empresa pelo número exibido no cartão.");
  }
  const info = planInfoOf(user);
  if (info.active) {
    const sentToday = await sendsTodayCount(user.id);
    if (sentToday >= PLAN_SENDS_PER_DAY) {
      throw httpError(
        400,
        `Você atingiu o limite de ${PLAN_SENDS_PER_DAY} envios de hoje do plano ${info.tier === "ultra" ? "Ultra" : "Pro"}. O limite renova amanhã.`,
      );
    }
  } else {
    const sendsRow = await get("SELECT COUNT(*) AS n FROM send_log WHERE user_id = ?", [user.id]);
    if (Number(sendsRow?.n ?? 0) >= TRIAL_MESSAGES) {
      throw httpError(400, "Suas 10 mensagens grátis do teste acabaram. Libere o acesso completo com Pix para continuar enviando.");
    }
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
  sendJson(res, 200, {
    entries: rows.map((r) => ({
      id: r.id,
      companyId: r.company_id,
      companyName: r.company_name,
      phone: r.phone,
      message: r.message,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  });
});

route("POST", "/api/import", async (req, res, body) => {
  const { user } = await requireUser(req);
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : [];
  if (rows.length === 0) throw httpError(400, "Nenhuma linha para importar.");
  let imported = 0;
  let skipped = 0;
  const now = Date.now();
  for (const r of rows) {
    const name = String(r.name ?? "").trim().slice(0, 160);
    if (!name) { skipped++; continue; }
    let phone = null;
    if (String(r.phone ?? "").trim()) {
      const normalized = normalizePhone(String(r.phone));
      if (!normalized) { skipped++; continue; }
      phone = `+${normalized}`;
    }
    const status =
      r.siteStatus === "site fraco" || r.siteStatus === "site próprio" ? r.siteStatus : "sem site";
    await run(
      `INSERT INTO companies (owner_user_id, name, segment, address, phone, website, site_status, city, state, place_id, phone_source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'Importado pelo usuário', ?)`,
      [
        user.id, name, String(r.segment ?? "").slice(0, 80), String(r.address ?? "").slice(0, 240),
        phone, String(r.website ?? "").trim() ? String(r.website).slice(0, 240) : null,
        status, String(r.city ?? "").slice(0, 80), String(r.state ?? "").slice(0, 2).toUpperCase(), now,
      ],
    );
    imported++;
  }
  sendJson(res, 200, { imported, skipped });
});

route("GET", "/api/team", async (req, res) => {
  const { user } = await requireUser(req);
  const members = await all("SELECT id, name, email, role FROM team_members WHERE user_id = ? ORDER BY id", [user.id]);
  sendJson(res, 200, { members });
});

route("POST", "/api/team", async (req, res, body) => {
  const { user } = await requireUser(req);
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

route("POST", "/api/support", async (req, res, body) => {
  const { user } = await requireUser(req);
  const subject = String(body.subject ?? "").trim().slice(0, 120);
  const text = String(body.body ?? "").trim().slice(0, 2000);
  if (subject.length < 2 || text.length < 5) throw httpError(400, "Escreva o assunto e a mensagem.");
  await run(
    "INSERT INTO support_messages (user_id, subject, body, created_at) VALUES (?, ?, ?, ?)",
    [user.id, subject, text, Date.now()],
  );
  sendJson(res, 200, { ok: true });
});

route("POST", "/api/feedback", async (req, res, body) => {
  const { user } = await requireUser(req);
  const text = String(body.body ?? "").trim().slice(0, 2000);
  if (text.length < 3) throw httpError(400, "Escreva seu feedback.");
  await run(
    "INSERT INTO feedback_entries (user_id, body, created_at) VALUES (?, ?, ?)",
    [user.id, text, Date.now()],
  );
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
  const tier = body.tier === "ultra" ? "ultra" : "pro";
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
  if (planInfoOf(user).active) {
    throw httpError(400, "Seu plano já está ativo e dentro da validade. Se quiser renovar, fale com o suporte.");
  }
  const accessToken = await loadMpToken();
  if (!accessToken) {
    throw httpError(400, "O Mercado Pago ainda não está conectado. Use a chave Pix direta nesta tela.");
  }
  const tier = body.tier === "ultra" ? "ultra" : "pro";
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
      description: `WebHunter plano ${tier === "ultra" ? "Ultra" : "Pro"} 30 dias${material ? " + material Como vender sites com IA" : ""}`,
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
    await run("UPDATE mp_payments SET status = 'aprovado', confirmed_at = ? WHERE id = ?", [now, payment.id]);
    await activatePlanForUser(user.id, payment.tier, payment.material === 1);
    // Entra no histórico de vendas do administrador como pedido confirmado,
    // para a receita e a aba Pagamentos contarem também o que veio do
    // Mercado Pago.
    await run(
      "INSERT INTO payment_requests (user_id, payer_name, payer_phone, tier, material, total_cents, status, decided_at, decided_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'confirmado', ?, NULL, ?)",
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
    proSales: confirmed.filter((p) => p.tier === "pro").length,
    ultraSales: confirmed.filter((p) => p.tier === "ultra").length,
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
  const tier = body.tier === "ultra" ? "ultra" : "pro";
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
      sendJson(res, status, { error: e instanceof Error ? e.message : "Erro inesperado. Tente de novo." });
    } catch {
      // A resposta já tinha começado (ex.: arquivo estático): nada a fazer.
    }
  }
}

// Só para o log de abertura do servidor comum.
export function dbModeLabel() {
  return usingPostgres ? "Postgres (DATABASE_URL)" : "SQLite local";
}
