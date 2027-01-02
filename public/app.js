"use strict";
/* WebHunter — aplicativo (versão site de verdade). Fala com a API em /api. */

const TOKEN_KEY = "webhunter-token";
const USER_KEY = "webhunter-user";

let token = localStorage.getItem(TOKEN_KEY) || null;
let user = null;
try { user = JSON.parse(localStorage.getItem(USER_KEY) || "null"); } catch { user = null; }
// Último /api/dashboard carregado (Início ou Buscar): alimenta o cartão do
// plano no menu lateral sem uma chamada nova a cada navegação.
let dashCache = null;
let screen = "inicio";
let segmentParam = "";
// Aviso de uma busca que terminou sem empresa nova: aparece no topo de
// Meus leads (um toast de 3 s some rápido demais e o usuário não vê).
let leadsNotice = null;
// CRM: visão atual (pipeline em kanban ou lista) e busca por texto.
let crmView = "pipeline";
let crmQuery = "";
// Período escolhido na tela Minhas vendas (Hoje / 7 / 30 / 90 / custom).
let vendasPeriod = "hoje";
let vendasFrom = "";
let vendasTo = "";

const $ = (sel) => document.querySelector(sel);
const root = () => $("#screen-root");

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function brl(v) { return Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }); }

// Planos pagos (5): Start R$ 10,00 = 50 empresas/mês, Pro R$ 19,00 = 150,
// Ultra R$ 34,90 = 400, Mega R$ 59,90 = 800, Master R$ 99,90 = 1.200.
// Todos valem 30 dias, com 200 envios/dia.
const PLAN_NAMES = { start: "Start", pro: "Pro", ultra: "Ultra", mega: "Mega", master: "Master" };
const PLAN_LIMITS = { start: 50, pro: 150, ultra: 400, mega: 800, master: 1200 };
const PLAN_NEXT = { start: "Pro", pro: "Ultra", ultra: "Mega", mega: "Master", master: null };
const planName = (t) => PLAN_NAMES[t] ?? "Pro";
function fmtPhone(phone) {
  if (!phone) return "";
  const d = String(phone).replace(/\D/g, "");
  const local = d.startsWith("55") ? d.slice(2) : d;
  if (local.length === 11) return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  if (local.length === 10) return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  return String(phone);
}
function fmtDate(iso) {
  try { return new Date(iso).toLocaleString("pt-BR"); } catch { return ""; }
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.hidden = true; }, 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* resposta vazia */ }
  if (!res.ok) {
    // Só desloga quando o servidor diz que a sessão expirou de verdade
    // (code "session_expired"). Um 401 de outro motivo (ou uma requisição
    // antiga, com um token já trocado) nunca derruba a sessão daqui.
    if (res.status === 401 && token && data.code === "session_expired") { logout(false); }
    const err = new Error(data.error || "Algo deu errado. Tente de novo.");
    err.status = res.status;
    err.code = data.code || null;
    throw err;
  }
  return data;
}
const post = (path, body) => api(path, { method: "POST", body: body ?? {} });

// ---------- sessão ----------

function setSession(newToken, newUser) {
  token = newToken;
  user = newUser;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  // Conta nova ainda não fez a configuração inicial: mostra a tela de
  // onboarding antes de entrar no app. Conta que já concluiu (ou pulou)
  // entra direto, como antes.
  if (newUser.onboardingDone === false) showOnboarding(); else showApp();
  // Login ou cadastro novo: se a pessoa chegou por um link de indicação,
  // resgata a indicação agora.
  claimPendingReferral();
}

// Indique e ganhe: guarda o código do link (?ref=CODIGO) e registra o
// clique, sem travar a página. O resgate acontece depois do login, em
// claimPendingReferral().
function captureReferralLink() {
  let code = "";
  try { code = new URLSearchParams(location.search).get("ref") || ""; } catch { code = ""; }
  code = code.trim();
  if (!code) return;
  try { localStorage.setItem("wh_ref", code); } catch { /* sem localStorage, sem resgate */ }
  fetch("/api/ref-click", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  }).catch(() => {});
}

// Resgata o link de indicação guardado (se houver). Em caso de sucesso,
// limpa a chave; em caso de erro, mantém para tentar de novo depois.
async function claimPendingReferral() {
  let code = null;
  try { code = localStorage.getItem("wh_ref"); } catch { code = null; }
  if (!code) return;
  try {
    await post("/api/referral/claim", { code });
    try { localStorage.removeItem("wh_ref"); } catch { /* ignora */ }
  } catch { /* mantém a chave para tentar de novo depois */ }
}
function logout(callApi = true) {
  if (callApi && token) { post("/api/logout").catch(() => {}); }
  token = null;
  user = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  // Ao sair, volta para a página inicial (landing), não para o cadastro.
  showLanding();
}

// Retorno do login com Google: o servidor redireciona para /#google=<json>
// (ou =erro / =bloqueado / =nao-configurado).
function handleGoogleReturn() {
  if (!location.hash.startsWith("#google=")) return false;
  const value = decodeURIComponent(location.hash.slice("#google=".length));
  history.replaceState(null, "", location.pathname);
  if (value === "erro") { showAuth("Não foi possível entrar com o Google. Tente de novo ou entre com e-mail e senha."); return true; }
  if (value === "bloqueado") { showAuth("Conta bloqueada por muitas tentativas. Tente de novo em alguns minutos."); return true; }
  if (value === "nao-configurado") { showAuth("O login com Google ainda não foi configurado neste site."); return true; }
  try {
    const data = JSON.parse(value);
    if (data.token && data.user) { setSession(data.token, data.user); return true; }
  } catch { /* cai para a tela de login */ }
  showAuth("Não foi possível entrar com o Google. Tente de novo.");
  return true;
}

// ---------- tela de entrar / criar conta ----------

let authMode = "register";

function showAuth(errorMsg) {
  $("#app-screen").hidden = true;
  $("#landing-screen").hidden = true;
  $("#onboarding-screen").hidden = true;
  $("#auth-screen").hidden = false;
  const err = $("#auth-error");
  if (errorMsg) { err.textContent = errorMsg; err.hidden = false; } else { err.hidden = true; }
  applyAuthMode();
  api("/api/config").then((cfg) => {
    const note = $("#google-note");
    if (!cfg.googleEnabled) {
      note.hidden = false;
      note.textContent = "O login com Google ainda não está ligado neste site. Crie sua conta com e-mail, que funciona normalmente.";
    } else {
      note.hidden = true;
    }
  }).catch(() => {});
}

function applyAuthMode() {
  const reg = authMode === "register";
  $("#auth-title").textContent = reg ? "Criar conta e testar grátis" : "Entrar no WebHunter";
  $("#auth-tagline").hidden = !reg;
  $("#google-btn-label").textContent = reg ? "Criar conta com Google" : "Entrar com Google";
  $("#name-field").hidden = !reg;
  $("#password2-field").hidden = !reg;
  $("#terms-field").hidden = !reg;
  $("#password-hint").textContent = reg ? "Pelo menos 8 caracteres, com letras e números." : "";
  $("#auth-password").setAttribute("autocomplete", reg ? "new-password" : "current-password");
  $("#auth-submit").textContent = reg ? "Criar conta" : "Entrar";
  $("#auth-switch-text").textContent = reg ? "Já tem conta?" : "Ainda não tem conta?";
  $("#auth-switch-btn").textContent = reg ? "Entrar" : "Criar conta";
}

$("#auth-switch-btn").addEventListener("click", () => {
  authMode = authMode === "register" ? "login" : "register";
  $("#auth-error").hidden = true;
  applyAuthMode();
});

// ---------- tela de configuração inicial (onboarding) ----------
// Uma vez só, logo depois de criar a conta. "Salvar e continuar" grava as
// respostas; "Pular por enquanto" só marca como concluído, sem gravar nada.

function showOnboarding() {
  $("#app-screen").hidden = true;
  $("#landing-screen").hidden = true;
  $("#auth-screen").hidden = true;
  $("#onboarding-screen").hidden = false;
  const err = $("#onb-error");
  err.hidden = true;
  // "Como devemos te chamar?" já vem com o nome da conta — o usuário só
  // ajusta se quiser ser chamado de outro jeito.
  if (user?.name) $("#onb-name").value = user.name;
  window.scrollTo({ top: 0 });
}

async function finishOnboarding(skipped) {
  const err = $("#onb-error");
  const fail = (msg) => { err.textContent = msg; err.hidden = false; };
  err.hidden = true;
  try {
    const body = skipped ? { skipped: true } : {
      displayName: $("#onb-name").value.trim(),
      phone: $("#onb-phone").value.trim(),
      role: $("#onb-role").value,
      mainService: $("#onb-service").value,
      mainGoal: $("#onb-goal").value,
    };
    const data = await post("/api/onboarding", body);
    user = { ...user, ...data.user };
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    showApp();
  } catch (e2) {
    fail(e2.message);
  }
}

$("#onboarding-form").addEventListener("submit", (e) => {
  e.preventDefault();
  finishOnboarding(false);
});
$("#onb-skip").addEventListener("click", () => finishOnboarding(true));

// ---------- página inicial (landing) ----------
// Quem abre deslogado vê a landing primeiro; os botões dela levam para a
// tela de entrar (Google ou e-mail e senha). Quem já está logado cai direto
// no app, como antes.
function showLanding() {
  $("#app-screen").hidden = true;
  $("#auth-screen").hidden = true;
  $("#onboarding-screen").hidden = true;
  $("#landing-screen").hidden = false;
  window.scrollTo({ top: 0 });
}
document.querySelectorAll("[data-go-auth]").forEach((b) => {
  b.addEventListener("click", () => {
    authMode = "login";
    showAuth();
    window.scrollTo({ top: 0 });
  });
});

// Abas da demonstração da landing: trocam sozinhas a cada 5 segundos
// (Buscar → Revisar → Enviar → Conversas, em loop). Clicar numa aba
// escolhe ela na hora e reinicia a contagem dos 5 segundos.
const LP_TABS = ["buscar", "revisar", "enviar", "conversas"];
let lpTabTimer = null;
function selectLpTab(name) {
  document.querySelectorAll(".lp-tab").forEach((x) => {
    const on = x.dataset.tab === name;
    x.classList.toggle("on", on);
    x.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.querySelectorAll(".lp-panel").forEach((p) => {
    p.hidden = p.id !== "lp-panel-" + name;
  });
}
function restartLpTabTimer() {
  if (lpTabTimer) clearInterval(lpTabTimer);
  lpTabTimer = setInterval(() => {
    if (document.getElementById("landing-screen").hidden) return;
    const tabs = document.querySelectorAll(".lp-tab");
    const cur = [...tabs].findIndex((x) => x.classList.contains("on"));
    selectLpTab(LP_TABS[(cur + 1) % LP_TABS.length]);
  }, 5000);
}
document.querySelectorAll(".lp-tab").forEach((t) => {
  t.addEventListener("click", () => {
    selectLpTab(t.dataset.tab);
    restartLpTabTimer();
  });
});
restartLpTabTimer();

// Botão da demonstração que abre outra aba (ex.: "Revisar 13 sem site").
document.querySelectorAll("[data-open-tab]").forEach((b) => {
  b.addEventListener("click", () => {
    const t = document.querySelector(`.lp-tab[data-tab="${b.dataset.openTab}"]`);
    if (t) t.click();
  });
});

$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#auth-error");
  const fail = (msg) => { err.textContent = msg; err.hidden = false; };
  err.hidden = true;
  const email = $("#auth-email").value.trim();
  const password = $("#auth-password").value;
  try {
    if (authMode === "register") {
      const name = $("#auth-name").value.trim();
      if (name.length < 2) return fail("Escreva seu nome.");
      if (password.length < 8) return fail("A senha precisa ter pelo menos 8 caracteres, com letras e números.");
      if (password !== $("#auth-password2").value) return fail("As senhas não conferem. Digite a mesma senha nos dois campos.");
      if (!$("#auth-terms").checked) return fail("Para criar a conta, marque que leu e aceita os termos de uso e a política de privacidade.");
      const data = await post("/api/register", { name, email, password });
      setSession(data.token, data.user);
    } else {
      const data = await post("/api/login", { email, password });
      setSession(data.token, data.user);
    }
  } catch (e2) {
    fail(e2.message);
  }
});

const LEGAL = {
  termos: {
    title: "Termos de uso",
    body: "O WebHunter é uma ferramenta de prospecção comercial: ele reúne empresas reais com telefone público e ajuda você a entrar em contato oferecendo seus serviços. Você é responsável pelas mensagens que envia e pelo respeito às regras do WhatsApp e à legislação (incluindo a LGPD e as regras contra spam). O teste grátis dá direito a 1 lead e 1 mensagem no WhatsApp. Para mandar mais mensagens e continuar usando sem limite, é preciso assinar um plano. Os planos pagos duram 30 dias, são pagos uma única vez via Pix e não renovam sozinhos. O pagamento é feito no checkout da Cakto e o plano é liberado sozinho quando o pagamento é aprovado. Se a liberação demorar, o administrador pode confirmar o pagamento manualmente.",
  },
  privacidade: {
    title: "Política de privacidade",
    body: "Guardamos apenas o necessário para o WebHunter funcionar: seu nome, e-mail, senha com hash reforçado (nunca a senha pura), seus leads, modelos de mensagem, histórico de envios e configurações da conta. Os telefones das empresas são dados públicos divulgados por elas. Não vendemos seus dados. Você pode pedir a exclusão da sua conta e dos seus dados pelo suporte a qualquer momento.",
  },
};
document.querySelectorAll("[data-legal]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const item = LEGAL[btn.getAttribute("data-legal")];
    if (item) openModal(`<h2 class="font-display" style="margin-top:0">${esc(item.title)}</h2><p>${esc(item.body)}</p><button class="btn btn-navy" data-close>Fechar</button>`);
  });
});

// ---------- modal ----------

function openModal(html, cls) {
  $("#modal-root").innerHTML = `<div class="modal-back"><div class="modal${cls ? ` ${cls}` : ""}" role="dialog" aria-modal="true">${html}</div></div>`;
  $("#modal-root").querySelectorAll("[data-close]").forEach((b) =>
    b.addEventListener("click", closeModal),
  );
  const back = $("#modal-root .modal-back");
  back.addEventListener("click", (e) => { if (e.target === back) closeModal(); });
}
function closeModal() { $("#modal-root").innerHTML = ""; }

// ---------- ícones de linha (estilo sério, sem emoji e sem cor) ----------
// Traço fino em currentColor: herda a cor do item (texto escuro, verde no ativo).
const svgIcon = (inner, fill) => `<svg width="22" height="22" viewBox="0 0 24 24" fill="${fill ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const IC = {
  home: svgIcon('<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline>'),
  search: svgIcon('<circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>'),
  users: svgIcon('<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>'),
  book: svgIcon('<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path>'),
  mail: svgIcon('<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path><polyline points="22,6 12,13 2,6"></polyline>'),
  chat: svgIcon('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>'),
  history: svgIcon('<polyline points="1 4 1 10 7 10"></polyline><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>'),
  layout: svgIcon('<rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="3" y1="9" x2="21" y2="9"></line><line x1="9" y1="21" x2="9" y2="9"></line>'),
  upload: svgIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line>'),
  user: svgIcon('<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>'),
  gear: svgIcon('<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>'),
  help: svgIcon('<circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line>'),
  edit: svgIcon('<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>'),
  shield: svgIcon('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>'),
  card: svgIcon('<rect x="1" y="4" width="22" height="16" rx="2" ry="2"></rect><line x1="1" y1="10" x2="23" y2="10"></line>'),
  more: svgIcon('<circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle>', true),
  x: svgIcon('<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>'),
  lock: svgIcon('<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>'),
  pin: svgIcon('<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle>'),
  building: svgIcon('<path d="M4 21V5.5A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5V21"></path><path d="M15 10h3.5A1.5 1.5 0 0 1 20 11.5V21"></path><path d="M2.5 21h19"></path><path d="M7.5 8h1.6M11 8h1.6M7.5 12h1.6M11 12h1.6M7.5 16h1.6M11 16h1.6"></path>'),
  chevrons: svgIcon('<polyline points="7 9 12 4 17 9"></polyline><polyline points="7 15 12 20 17 15"></polyline>'),
  check: svgIcon('<polyline points="20 6 9 17 4 12"></polyline>'),
  gift: svgIcon('<polyline points="20 12 20 22 4 22 4 12"></polyline><rect x="2" y="7" width="20" height="5"></rect><line x1="12" y1="22" x2="12" y2="7"></line><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"></path><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"></path>'),
};

// ---------- navegação ----------

const MENU = [
  { section: "Principal", items: [
    { id: "inicio", label: "Início", icon: IC.home },
    { id: "buscar", label: "Buscar leads", icon: IC.search },
    { id: "leads", label: "Meus leads", icon: IC.users },
    { id: "crm", label: "CRM", icon: IC.layout },
    { id: "vendas", label: "Minhas vendas", icon: IC.card },
    { id: "indicacoes", label: "Indique e ganhe", icon: IC.gift },
    { id: "comousar", label: "Como usar", icon: IC.book },
    { id: "planos", label: "Planos", icon: IC.card },
  ]},
  { section: "Comunicação", items: [
    { id: "mensagens", label: "Mensagens", icon: IC.mail },
    { id: "conversas", label: "Conversas", icon: IC.chat },
    { id: "historico", label: "Histórico de envios", icon: IC.history },
  ]},
  { section: "Ferramentas", items: [
    { id: "prompts", label: "Prompts de sites", icon: IC.layout, badge: "PRO" },
    { id: "importar", label: "Importar planilha", icon: IC.upload },
    { id: "time", label: "Time", icon: IC.user },
  ]},
  { section: "Preferências", items: [
    { id: "conta", label: "Sua conta", icon: IC.gear },
    { id: "suporte", label: "Suporte", icon: IC.help },
    { id: "feedback", label: "Feedback", icon: IC.edit },
  ]},
];
const ADMIN_MENU = { section: "Administrador", items: [
  { id: "admin", label: "Administrador", icon: IC.shield },
  { id: "pagamentos", label: "Confirmar pagamentos", icon: IC.card },
]};
const TITLES = {};
for (const g of [...MENU, ADMIN_MENU]) for (const i of g.items) TITLES[i.id] = i.label;
const BOTTOM = [
  { id: "inicio", label: "Início", icon: IC.home },
  { id: "buscar", label: "Buscar", icon: IC.search },
  { id: "leads", label: "Leads", icon: IC.users },
  { id: "planos", label: "Planos", icon: IC.card },
  { id: "conversas", label: "Conversas", icon: IC.chat },
];

function go(target) {
  // "Planos" não é uma tela: abre o modal de planos/pagamento que já
  // existe (o mesmo do botão "Liberar acesso completo com Pix").
  if (target === "planos") {
    $("#drawer-wrap").hidden = true;
    openPix();
    return;
  }
  if (target.startsWith("buscar:")) {
    segmentParam = target.slice("buscar:".length);
    screen = "buscar";
  } else {
    if (target === "buscar") segmentParam = "";
    screen = target;
  }
  $("#drawer-wrap").hidden = true;
  window.scrollTo({ top: 0 });
  renderShell();
  renderScreen();
}

function renderShell() {
  const displayName = user?.displayName || user?.name || "?";
  $("#avatar").textContent = displayName.slice(0, 1).toUpperCase();
  const groups = user?.isAdmin ? [...MENU, ADMIN_MENU] : MENU;
  $("#drawer").innerHTML = `
    <div class="drawer-head"><div class="logo"><span class="logo-badge sm">W<span class="logo-h">H</span></span><span class="logo-name">Web<b>Hunter</b></span></div><button type="button" class="drawer-close" id="drawer-close" aria-label="Fechar menu">${IC.x}</button></div>
    ${groups.map((g) => `
      <p class="group-title">${esc(g.section)}</p>
      ${g.items.map((i) => `<button type="button" class="item ${screen === i.id ? "active" : ""}" data-go="${i.id}"><span style="width:24px;text-align:center" aria-hidden="true">${i.icon}</span>${esc(i.label)}${i.badge ? `<span class="menu-badge">${esc(i.badge)}</span>` : ""}</button>`).join("")}
    `).join("")}
    <div id="sidebar-plan" class="side-plan" hidden></div>
    <div class="who">
      <div class="avatar" aria-hidden="true">${esc(displayName.slice(0, 1).toUpperCase())}</div>
      <div style="flex:1;min-width:0">
        <div style="font-weight:800;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(displayName)}</div>
        <div class="muted small" style="word-break:break-all;line-height:1.35">${esc(user?.email || "")}</div>
      </div>
      <button type="button" class="logout" id="logout-btn">Sair</button>
    </div>`;
  $("#drawer").querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => go(b.getAttribute("data-go"))));
  $("#drawer-close").addEventListener("click", () => { $("#drawer-wrap").hidden = true; });
  $("#logout-btn").addEventListener("click", () => logout(true));
  $("#bottombar").innerHTML = `
    ${BOTTOM.map((b) => `<button type="button" data-go="${b.id}" class="${screen === b.id ? "active" : ""}"><span class="ic" aria-hidden="true">${b.icon}</span>${b.label}</button>`).join("")}
    <button type="button" id="more-btn" aria-label="Abrir menu completo"><span class="ic" aria-hidden="true">${IC.more}</span>Mais</button>`;
  $("#bottombar").querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => go(b.getAttribute("data-go"))));
  $("#more-btn").addEventListener("click", () => { $("#drawer-wrap").hidden = false; });
  $("#screen-title").textContent = TITLES[screen] || "WebHunter";
  $("#screen-title").style.display = "";
  renderSidebarPlan();
}

// Cartão do plano no menu lateral (estilo DevLeads): nome do plano, uso
// com barra de progresso e o que resta — tudo com números reais do último
// /api/dashboard (dashCache). Sem dados ainda, o cartão fica escondido.
function renderSidebarPlan() {
  const el = $("#sidebar-plan");
  if (!el) return;
  const d = dashCache;
  if (!d) { el.hidden = true; return; }
  el.hidden = false;
  if (d.plan === "active") {
    const pct = Math.min(100, Math.round((d.companiesUsed / d.companiesLimit) * 100));
    el.innerHTML = `<p class="side-plan-kicker">Plano ${esc(planName(d.planTier))}</p><p class="side-plan-value">${d.companiesUsed}/${d.companiesLimit} empresas</p><div class="dv-bar"><span style="width:${pct}%"></span></div><p class="side-plan-sub">Restam ${Math.max(0, d.companiesRemaining)} no mês · ${d.sendsRemainingToday} envios hoje</p>`;
  } else {
    const pct = Math.min(100, Math.round((d.leadsUsed / d.leadsLimit) * 100));
    el.innerHTML = `<p class="side-plan-kicker">Teste grátis</p><p class="side-plan-value">${d.leadsUsed}/${d.leadsLimit} leads</p><div class="dv-bar"><span style="width:${pct}%"></span></div><p class="side-plan-sub">${user?.isAdmin ? `${d.sendsRemainingToday} envios hoje` : (d.messagesRemaining ?? 0) > 0 ? `Restam ${d.messagesRemaining} mensagens grátis` : "Mensagens do teste grátis usadas"}</p>`;
  }
}

$("#drawer-btn").addEventListener("click", () => { $("#drawer-wrap").hidden = false; });
$("#drawer-wrap").addEventListener("click", (e) => { if (e.target === e.currentTarget) e.currentTarget.hidden = true; });

function showApp() {
  $("#auth-screen").hidden = true;
  $("#landing-screen").hidden = true;
  $("#onboarding-screen").hidden = true;
  $("#app-screen").hidden = false;
  renderShell();
  renderScreen();
}

// ---------- cartões de empresa / WhatsApp ----------

const STATUS_LABELS = {
  nao_contatado: "Não contatado",
  qualificado: "Qualificado",
  contatado: "Contatado",
  respondeu: "Respondeu",
  interessado: "Interessado",
  fechado: "Fechado",
  perdido: "Perdido",
  descartado: "Descartado",
};

function fillTemplate(text, c) {
  let body = String(text);
  // Trechos dos modelos padrão que afirmam que a empresa não tem site. Para
  // lead com site fraco (ou com site próprio, lead antigo), a mensagem não
  // pode afirmar isso: o texto muda conforme a situação do site do lead.
  // "sem site" mantém o texto atual. Modelos personalizados do usuário não
  // são tocados: só os trechos exatos dos modelos padrão são substituídos.
  if (c.siteStatus === "site fraco" || c.siteStatus === "site próprio") {
    const key = c.siteStatus === "site fraco" ? "weak" : "own";
    for (const s of SITE_CLAIM_SWAPS) body = body.replaceAll(s.from, s[key]);
  }
  return body
    .replaceAll("{empresa}", c.name)
    .replaceAll("{ramo}", c.segment || "seu ramo")
    .replaceAll("{cidade}", c.city)
    .replaceAll("[Nome da empresa]", c.name)
    .replace(/\[Ramo[^\]]*\]/g, c.segment || "seu ramo");
}

// [trecho que afirma "não tem site", versão para site fraco, versão para site próprio]
const SITE_CLAIM_SWAPS = [
  {
    from: "Encontrei a {empresa} no Google Maps procurando por {ramo} em {cidade} e reparei que vocês ainda não têm um site.",
    weak: "Encontrei a {empresa} no Google Maps procurando por {ramo} em {cidade} e reparei que o site de vocês está bem desatualizado.",
    own: "Encontrei a {empresa} no Google Maps procurando por {ramo} em {cidade} e vi que o site de vocês pode ficar bem melhor.",
  },
  {
    from: "Hoje muita gente procura no Google antes de chamar, e quem não tem site acaba perdendo cliente para a concorrência.",
    weak: "Hoje muita gente procura no Google antes de chamar, e um site fraco acaba perdendo cliente para a concorrência.",
    own: "Hoje muita gente procura no Google antes de chamar, e quem tem o melhor site acaba levando o cliente.",
  },
  {
    from: "Eu crio sites para {ramo}. Vi a {empresa} no Google Maps e notei que vocês ainda não têm site. Quer que eu te mostre rapidinho como ficaria um site de vocês?",
    weak: "Eu crio sites para {ramo}. Vi a {empresa} no Google Maps e notei que o site de vocês está fraco e desatualizado. Quer que eu te mostre rapidinho como ele ficaria bem melhor?",
    own: "Eu crio sites para {ramo}. Vi a {empresa} no Google Maps e achei que o site de vocês pode ficar bem melhor. Quer que eu te mostre rapidinho como ele ficaria?",
  },
  {
    from: "Quando alguém procura {ramo} em {cidade} no Google, a {empresa} não aparece porque ainda não tem site. Quem aparece é a concorrência, e é para ela que o cliente liga.",
    weak: "Quando alguém procura {ramo} em {cidade} no Google, a {empresa} aparece, mas o site está fraco e passa pouca confiança. Quem aparece bem é a concorrência, e é para ela que o cliente liga.",
    own: "Quando alguém procura {ramo} em {cidade} no Google, a {empresa} aparece, mas um site mais moderno faria vocês se destacarem da concorrência.",
  },
];

// ---------- gerador de abordagem (playbook, estilo DevLeads) ----------
// O texto é montado com os modelos de mensagem que o usuário já tem: a
// "dor principal" escolhe o modelo base (pelo título) e os benefícios
// entram como frases no meio do texto. O fillTemplate já ajusta as frases
// que afirmam "não tem site" conforme a situação do site do lead. Nenhuma
// frase promete resultado, preço ou dado que não existe, e nenhum trecho
// usa o travessão "—".
const APPROACH_PAINS = [
  { id: "sem-site", label: "Sem site", titles: ["Primeiro contato (recomendado)", "Primeiro contato (cliente indo para a concorrência)"] },
  { id: "site-fraco", label: "Site desatualizado ou fraco", titles: ["Primeiro contato (recomendado)", "Primeiro contato (cliente indo para a concorrência)"] },
  { id: "sem-whatsapp", label: "Sem WhatsApp", titles: ["Proposta completa (com o argumento do nicho)"] },
  { id: "sem-google", label: "Sem presença no Google", titles: ["Primeiro contato (cliente indo para a concorrência)", "Proposta completa (com o argumento do nicho)"] },
];
const APPROACH_BENEFITS = [
  { id: "site-profissional", label: "Site profissional", line: "Um site profissional passa mais confiança para quem procura vocês no Google." },
  { id: "pagina-vendas", label: "Página de vendas", line: "Uma página de vendas mostra os serviços de vocês e deixa o cliente pronto para chamar." },
  { id: "orcamento-whatsapp", label: "Orçamento pelo WhatsApp", line: "Com o botão de WhatsApp no site, o cliente pede orçamento direto por ali, sem precisar ligar." },
  { id: "aparecer-google", label: "Aparecer no Google", line: "Com o site certo, vocês aparecem no Google quando alguém procura {ramo} em {cidade}." },
];

function approachParagraphs(body) {
  return String(body).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

// Monta o texto da abordagem. variant muda a variação: outro modelo base
// da mesma dor (quando há dois) e, nas ímpares, a ordem dos benefícios e a
// saudação ("Olá" vira "Oi", como no modelo "Retorno rápido").
function buildApproachText(templates, company, painId, benefitIds, variant) {
  const pain = APPROACH_PAINS.find((p) => p.id === painId) || APPROACH_PAINS[0];
  const baseTitle = pain.titles[variant % pain.titles.length];
  const base = templates.find((t) => t.title === baseTitle) || templates[0];
  if (!base) return "";
  const paras = approachParagraphs(fillTemplate(base.body, company));
  const benefits = (benefitIds || []).slice(0, 2)
    .map((id) => APPROACH_BENEFITS.find((b) => b.id === id))
    .filter(Boolean)
    .map((b) => fillTemplate(b.line, company));
  if (benefits.length > 1 && variant % 2 === 1) benefits.reverse();
  let text;
  if (paras.length >= 3) {
    // Saudação + dor + fechamento: os benefícios entram no meio.
    const mid = benefits.length ? `\n\n${benefits.join(" ")}` : "";
    text = `${paras[0]}\n\n${paras.slice(1, -1).join("\n\n")}${mid}\n\n${paras[paras.length - 1]}`;
  } else if (paras.length === 2) {
    text = benefits.length ? `${paras[0]}\n\n${benefits.join(" ")}\n\n${paras[1]}` : paras.join("\n\n");
  } else if (paras.length === 1) {
    text = benefits.length ? `${paras[0]}\n\n${benefits.join(" ")}` : paras[0];
  } else {
    text = benefits.join(" ");
  }
  if (variant % 2 === 1) text = text.replace(/^Olá, tudo bem\?/, "Oi, tudo bem?");
  return text;
}

async function openApproach(company) {
  if (!company) return;
  let templates = [];
  try { templates = (await api("/api/templates")).templates; } catch { /* sem modelos */ }
  if (!templates.length) { toast("Crie um modelo de mensagem na tela Mensagens para gerar a abordagem."); return; }
  // A dor já vem sugerida pela situação real do lead: sem site, site
  // fraco ou, quando ele já tem site, a falta de WhatsApp.
  const defaultPain = company.siteStatus === "sem site" ? "sem-site"
    : company.siteStatus === "site fraco" ? "site-fraco" : "sem-whatsapp";
  let variant = 0;
  let painId = defaultPain;
  let benefitIds = [];
  const isLandline = company.phoneKind === "landline";
  openModal(`
    <h2 class="font-display" style="margin-top:0">Construir abordagem</h2>
    <p class="small muted">${esc(company.name)} · ${esc(company.segment)} · ${esc(company.city)}/${esc(company.state)}</p>
    <label class="ab-label" for="ab-pain">Dor principal</label>
    <select id="ab-pain">
      ${APPROACH_PAINS.map((p) => `<option value="${p.id}" ${p.id === painId ? "selected" : ""}>${esc(p.label)}</option>`).join("")}
    </select>
    <p class="ab-label">Benefícios (escolha até 2)</p>
    <div class="ab-chips">
      ${APPROACH_BENEFITS.map((b) => `<button type="button" class="chip-btn" data-benefit="${b.id}" aria-pressed="false">${esc(b.label)}</button>`).join("")}
    </div>
    <div class="row" style="margin-top:14px">
      <button type="button" class="btn btn-ghost" data-close>Cancelar</button>
      <button type="button" class="btn btn-wa" id="ab-generate">Gerar abordagem</button>
    </div>
    <div id="ab-result" hidden>
      <label class="ab-label" for="ab-text">Sua abordagem</label>
      <textarea id="ab-text" rows="9" maxlength="2000" readonly></textarea>
      <p id="ab-error" class="error" role="alert" hidden></p>
      ${isLandline ? `<p class="hint">Telefone fixo — sem WhatsApp. Copie o texto para usar na ligação.</p>` : ""}
      <div class="row">
        <button type="button" class="btn btn-ghost" id="ab-copy">Copiar</button>
        ${isLandline ? "" : `<button type="button" class="btn btn-wa" id="ab-send">Abrir WhatsApp</button>`}
        <button type="button" class="btn btn-ghost" id="ab-regen">Gerar outra</button>
      </div>
    </div>
  `, "ab-modal");
  const painSel = $("#ab-pain");
  painSel.addEventListener("change", () => { painId = painSel.value; });
  const result = $("#ab-result");
  const area = $("#ab-text");
  const errEl = $("#ab-error");
  const renderText = () => {
    area.value = buildApproachText(templates, company, painId, benefitIds, variant);
    result.hidden = false;
    errEl.hidden = true;
  };
  $("#modal-root").querySelectorAll("[data-benefit]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.getAttribute("data-benefit");
      if (benefitIds.includes(id)) {
        benefitIds = benefitIds.filter((x) => x !== id);
        b.classList.remove("on"); b.setAttribute("aria-pressed", "false");
      } else if (benefitIds.length < 2) {
        benefitIds.push(id);
        b.classList.add("on"); b.setAttribute("aria-pressed", "true");
      } else {
        toast("Escolha no máximo 2 benefícios.");
      }
    }),
  );
  $("#ab-generate").addEventListener("click", () => { variant = 0; renderText(); });
  $("#ab-regen").addEventListener("click", () => { variant += 1; renderText(); });
  $("#ab-copy").addEventListener("click", async () => {
    const text = area.value;
    try { await navigator.clipboard.writeText(text); toast("Abordagem copiada."); }
    catch {
      area.select();
      try { document.execCommand("copy"); toast("Abordagem copiada."); }
      catch { toast("Não consegui copiar. Selecione o texto manualmente."); }
    }
  });
  const sendBtn = $("#ab-send");
  if (sendBtn) sendBtn.addEventListener("click", async () => {
    // Mesmo fluxo do modal de envio: o bloqueio aparece antes de qualquer
    // coisa quando a mensagem do teste acabaram (canSend false), e o
    // servidor barra com trial_messages_used quando a cota estourou.
    let canSend = true;
    try { canSend = (await api("/api/dashboard")).canSend !== false; } catch { /* o servidor barra na hora do envio */ }
    if (!canSend) { openSendBlockedModal("trial_used"); return; }
    try {
      const data = await post("/api/send", { companyId: company.id, message: area.value });
      closeModal();
      window.open(data.waUrl, "_blank");
      toast("Envio registrado. O lead virou Contatado.");
      renderScreen();
    } catch (e) {
      if (e.code === "plan_required" || e.code === "trial_messages_used") { openSendBlockedModal("trial_used"); return; }
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

// Pontuação de prioridade do lead (0–100), calculada só com dados reais
// que já existem no catálogo — nada inventado, nenhuma avaliação externa:
//   situação do site: sem site +55, site fraco +40, site próprio +20
//   telefone: celular +35, fixo +15, sem telefone 0
//   cadastro completo (segmento e endereço preenchidos): +10
// Um lead "perfeito" (sem site, com celular e cadastro completo) vale 100;
// um lead com site próprio e só telefone fixo vale 35.
function leadPriority(c) {
  const site = c.siteStatus === "sem site" ? 55 : c.siteStatus === "site fraco" ? 40 : 20;
  const phone = c.phoneKind === "mobile" ? 35 : c.phoneKind === "landline" ? 15 : 0;
  const complete = (c.segment && String(c.segment).trim() && c.address && String(c.address).trim()) ? 10 : 0;
  return Math.min(100, site + phone + complete);
}

function companyCard(c) {
  // REVERSÃO TEMPORÁRIA (2026-12-12): o servidor devolve o telefone também
  // no teste grátis, então o botão "Chamar no WhatsApp" aparece direto; o
  // cadeado só aparece quando a empresa não tem telefone de verdade.
  const numberHidden = (c.phoneKind === "mobile" || c.phoneKind === "landline") && !c.phone;
  const wa = c.phoneKind === "mobile"
    ? c.phone
      ? `<button type="button" class="btn btn-wa" data-wa="${c.id}">Chamar no WhatsApp</button>`
      : `<button type="button" class="btn btn-ghost" data-lock-phone="${c.id}">Ver número — só no plano pago</button>`
    : c.phoneKind === "landline"
      ? c.phone
        ? `<a class="btn btn-ghost" href="tel:+${esc(String(c.phone).replace(/\D/g, ""))}">Telefone fixo — sem WhatsApp · Ligar ${esc(fmtPhone(c.phone))}</a>`
        : `<p class="small" style="margin:0">Telefone fixo — sem WhatsApp.</p>`
      : `<button type="button" class="btn btn-ghost" disabled>Sem telefone cadastrado</button>`;
  return `
  <article class="card lead-card" data-card="${c.id}">
    <div class="lead-head">
      <p class="lead-name">${esc(c.name)}</p>
      ${c.isReal ? '<span class="chip green">Empresa real</span>' : '<span class="chip">Importada</span>'}
    </div>
    <p class="small muted" style="margin:4px 0">${esc(c.segment)} · ${esc(c.city)}/${esc(c.state)}</p>
    <p class="small" style="margin:2px 0">${esc(c.address)}</p>
    <p class="small" style="margin:6px 0">
      <span class="chip lead-priority"><b>${leadPriority(c)}</b> Prioridade</span>
      ${c.phoneKind === "mobile" ? '<span class="chip green">WhatsApp</span>' : ""}
      ${c.isLastSearch ? '<span class="chip green">Última busca</span>' : ""}
      <span class="chip ${c.siteStatus === "sem site" ? "amber" : ""}">${esc(c.siteStatus)}</span>
      <span class="chip">${esc(STATUS_LABELS[c.status] || c.status)}</span>
      ${c.favorite ? '<span class="chip green">★ Favorito</span>' : ""}
    </p>
    ${c.phone ? `<p class="small" style="margin:2px 0">Telefone: <b>${esc(fmtPhone(c.phone))}</b>${c.phoneKind === "mobile" ? ' · <span class="muted">celular (provável WhatsApp)</span>' : ' · <span class="muted">telefone fixo</span>'}</p>` : ""}
    ${(() => {
      // Só vira link quando o site é um endereço de verdade (http...).
      // O catálogo antigo gravava o texto "sem site" no campo do site:
      // nesses casos, e quando não há site, mostra "sem site" como texto
      // simples, sem link (um link com href "sem site" levava a um 404).
      const w = typeof c.website === "string" ? c.website.trim() : "";
      if (/^https?:\/\//i.test(w)) return `<p class="small" style="margin:2px 0">Site atual: <a href="${esc(w)}" target="_blank" rel="noopener">${esc(w)}</a></p>`;
      if (c.siteStatus === "sem site") return `<p class="small" style="margin:2px 0">Site atual: sem site</p>`;
      return "";
    })()}
    <div style="margin-top:10px">${wa}</div>
    <div style="margin-top:8px"><button type="button" class="btn btn-wa" data-approach="${c.id}">Gerar abordagem</button></div>
    <div class="row" style="margin-top:8px">
      <select data-status="${c.id}" aria-label="Status do lead ${esc(c.name)}">
        ${Object.entries(STATUS_LABELS).map(([v, l]) => `<option value="${v}" ${c.status === v ? "selected" : ""}>${l}</option>`).join("")}
      </select>
    </div>
    <details style="margin-top:8px">
      <summary class="small">Notas e telefone</summary>
      <label>Nota sobre este lead</label>
      <textarea data-notes="${c.id}" rows="2" maxlength="1000" placeholder="Ex.: pediu retorno na sexta">${esc(c.notes)}</textarea>
      <button type="button" class="btn btn-navy small" data-save-notes="${c.id}">Salvar nota</button>
      ${numberHidden ? "" : `
      <label>WhatsApp real (se o número do cartão estiver errado)</label>
      <input type="tel" data-phone="${c.id}" placeholder="31 99999-9999" value="">
      <div class="row">
        <button type="button" class="btn btn-navy small" data-save-phone="${c.id}">Salvar número</button>
      </div>`}
      <div class="row">
        <button type="button" class="btn btn-ghost small" data-fav="${c.id}">${c.favorite ? "Tirar dos favoritos" : "Marcar favorito"}</button>
      </div>
      <div class="row" style="margin-top:8px">
        <button type="button" class="btn btn-danger small" data-del-lead="${c.id}">Excluir lead</button>
      </div>
    </details>
  </article>`;
}

function bindCompanyCards(companies, refresh) {
  const byId = new Map(companies.map((c) => [c.id, c]));
  root().querySelectorAll("[data-wa]").forEach((b) =>
    b.addEventListener("click", () => openWhats(byId.get(Number(b.getAttribute("data-wa"))))),
  );
  root().querySelectorAll("[data-lock-phone]").forEach((b) =>
    b.addEventListener("click", () => openSendBlockedModal("phone")),
  );
  root().querySelectorAll("[data-approach]").forEach((b) =>
    b.addEventListener("click", () => openApproach(byId.get(Number(b.getAttribute("data-approach"))))),
  );
  root().querySelectorAll("[data-status]").forEach((sel) =>
    sel.addEventListener("change", async () => {
      try {
        await post(`/api/leads/${sel.getAttribute("data-status")}`, { status: sel.value });
        toast("Status atualizado.");
        if (refresh) refresh();
      } catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-save-notes]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-save-notes");
      const ta = root().querySelector(`[data-notes="${id}"]`);
      try { await post(`/api/leads/${id}`, { notes: ta.value }); toast("Nota salva."); } catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-save-phone]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-save-phone");
      const input = root().querySelector(`[data-phone="${id}"]`);
      try {
        await post(`/api/leads/${id}`, { phone: input.value.trim() === "" ? null : input.value });
        toast("Número salvo.");
        if (refresh) refresh();
      } catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-fav]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = Number(b.getAttribute("data-fav"));
      const c = byId.get(id);
      try {
        await post(`/api/leads/${id}`, { favorite: !(c && c.favorite) });
        if (refresh) refresh();
      } catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-del-lead]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-del-lead");
      if (b.dataset.confirm2 !== "1") { b.dataset.confirm2 = "1"; b.textContent = "Tem certeza? Toque de novo para excluir"; return; }
      try {
        await api(`/api/leads/${id}`, { method: "DELETE" });
        toast("Lead excluído.");
        if (refresh) refresh();
      } catch (e) { toast(e.message); }
    }),
  );
}

// Bloqueio de envio: aparece quando a mensagem do teste grátis
// acabaram (kind "trial_used"). Mostra o motivo e o botão para os Planos
// (que abre a tela de pagamento). kind "phone": bloqueio antigo, por ver o
// número — o número não é mais bloqueado no teste (reversão temporária
// 2026-12-12), o ramo fica guardado para a volta da regra antiga.
function openSendBlockedModal(kind) {
  const phone = kind === "phone";
  const trialUsed = kind === "trial_used";
  openModal(`
    <h2 class="font-display" style="margin-top:0">${trialUsed ? "Você usou a mensagem do teste grátis" : phone ? "Pra ver o número e mandar mensagem, assine um plano" : "Pra mandar mensagem, assine um plano"}</h2>
    <p>${trialUsed ? "O teste grátis tem 1 mensagem no WhatsApp. Para continuar mandando, assine um plano a partir de R$ 10." : phone ? "No teste grátis você vê as empresas, mas o número do WhatsApp e o envio de mensagens são só para quem tem plano pago." : "No teste grátis você busca e acha as empresas, mas mandar mensagem no WhatsApp é só para quem tem plano pago."}</p>
    <div class="row">
      <button type="button" class="btn btn-ghost" data-close>Cancelar</button>
      <button type="button" class="btn btn-green" id="wa-plans">Ver planos</button>
    </div>
  `);
  $("#wa-plans").addEventListener("click", () => { closeModal(); openPix(); });
}

async function openWhats(company) {
  if (!company) return;
  let templates = [];
  try { templates = (await api("/api/templates")).templates; } catch { /* sem modelos */ }
  // Quem não pode mandar nem vê o formulário: o bloqueio aparece antes
  // (só quando a mensagem do teste acabaram).
  let canSend = true;
  try { canSend = (await api("/api/dashboard")).canSend !== false; } catch { /* o servidor barra na hora do envio */ }
  if (!canSend) { openSendBlockedModal("trial_used"); return; }
  const first = templates[0];
  openModal(`
    <h2 class="font-display" style="margin-top:0">Chamar ${esc(company.name)}</h2>
    <p class="small muted">${esc(company.segment)} · ${esc(company.city)}/${esc(company.state)} · ${esc(fmtPhone(company.phone))}</p>
    <label for="wa-template">Modelo de mensagem</label>
    <select id="wa-template">
      ${templates.map((t) => `<option value="${t.id}">${esc(t.title)}</option>`).join("")}
      <option value="">Escrever a minha</option>
    </select>
    <label for="wa-message">Mensagem</label>
    <textarea id="wa-message" rows="7" maxlength="2000">${esc(first ? fillTemplate(first.body, company) : "")}</textarea>
    <p id="wa-error" class="error" role="alert" hidden></p>
    <div class="row">
      <button type="button" class="btn btn-ghost" data-close>Cancelar</button>
      <button type="button" class="btn btn-wa" id="wa-approach">Gerar abordagem</button>
      <button type="button" class="btn btn-wa" id="wa-send">Abrir o WhatsApp</button>
    </div>
    <p class="hint" style="margin-top:10px">Abre o WhatsApp da empresa com a mensagem pronta. Nada é enviado sozinho: você confere e aperta enviar lá.</p>
  `);
  const select = $("#wa-template");
  const area = $("#wa-message");
  select.addEventListener("change", () => {
    const t = templates.find((x) => String(x.id) === select.value);
    area.value = t ? fillTemplate(t.body, company) : "";
  });
  $("#wa-approach").addEventListener("click", () => { closeModal(); openApproach(company); });
  $("#wa-send").addEventListener("click", async () => {
    const errEl = $("#wa-error");
    try {
      const data = await post("/api/send", { companyId: company.id, message: area.value });
      closeModal();
      window.open(data.waUrl, "_blank");
      toast("Envio registrado. O lead virou Contatado.");
      renderScreen();
    } catch (e) {
      // Se a mensagem do teste acabaram (ou o plano venceu) entre abrir
      // o modal e apertar enviar, o servidor barra com trial_messages_used:
      // mostra o bloqueio com o botão para os Planos, em vez de só um erro.
      if (e.code === "plan_required" || e.code === "trial_messages_used") { openSendBlockedModal("trial_used"); return; }
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

// ---------- Minhas vendas ----------

// Valor digitado em reais no formato brasileiro ("1.234,56" ou "250,00").
function parseBrlInput(s) {
  const t = String(s ?? "").trim().replace(/\s/g, "").replace(/\./g, "").replace(",", ".");
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}
function todayInputValue() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fmtDayBR(isoDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay ?? ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
}
function fmtSoldAt(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

// Modal de registro de venda, reutilizável: a tela Minhas vendas abre sem
// prefill e o detalhe do lead no CRM vai abrir com { companyId, companyName }.
// A lista de leads é só das empresas já reveladas (com lead criado); venda
// sem lead também vale (o campo fica vazio). Não depende da tela de vendas.
async function openSaleModal(prefill) {
  prefill = prefill || {};
  let companies = [];
  try { companies = ((await api("/api/companies?onlyDiscovered=1&limit=500")).companies || []).filter((c) => c.discovered); } catch { /* sem lista de leads */ }
  if (prefill.companyId && !companies.some((c) => c.id === prefill.companyId)) {
    companies = [{ id: prefill.companyId, name: prefill.companyName || "Empresa vinculada" }, ...companies];
  }
  openModal(`
    <h2 class="font-display" style="margin-top:0">Registrar venda</h2>
    <p class="small muted">Só o que você vendeu de verdade: nada é preenchido sozinho.</p>
    <label for="sale-desc">Descrição</label>
    <input type="text" id="sale-desc" maxlength="200" placeholder="Ex.: Site institucional para a padaria">
    <label for="sale-value">Valor (R$)</label>
    <input type="text" id="sale-value" inputmode="decimal" placeholder="Ex.: 1.500,00">
    <label for="sale-date">Data da venda</label>
    <input type="date" id="sale-date" value="${todayInputValue()}" max="${todayInputValue()}">
    <label for="sale-company">Lead vinculado (opcional)</label>
    <select id="sale-company">
      <option value="">Nenhum (venda sem lead)</option>
      ${companies.map((c) => `<option value="${c.id}" ${prefill.companyId === c.id ? "selected" : ""}>${esc(c.name)}${c.city ? ` · ${esc(c.city)}/${esc(c.state || "")}` : ""}</option>`).join("")}
    </select>
    <p id="sale-error" class="error" role="alert" hidden></p>
    <div class="row">
      <button type="button" class="btn btn-ghost" data-close>Cancelar</button>
      <button type="button" class="btn btn-green" id="sale-save">Salvar venda</button>
    </div>
  `);
  $("#sale-save").addEventListener("click", async () => {
    const errEl = $("#sale-error");
    const description = $("#sale-desc").value.trim();
    const value = parseBrlInput($("#sale-value").value);
    const dateStr = $("#sale-date").value;
    const companyId = $("#sale-company").value ? Number($("#sale-company").value) : null;
    if (!description) { errEl.textContent = "Escreva a descrição da venda."; errEl.hidden = false; return; }
    if (!Number.isFinite(value) || value <= 0) { errEl.textContent = "Informe um valor maior que zero."; errEl.hidden = false; return; }
    if (!dateStr) { errEl.textContent = "Informe a data da venda."; errEl.hidden = false; return; }
    // Meio-dia local: evita a data virar o dia anterior por fuso horário.
    const soldAt = new Date(`${dateStr}T12:00:00`).getTime();
    if (!Number.isFinite(soldAt) || soldAt > Date.now()) { errEl.textContent = "A data da venda não pode ser no futuro."; errEl.hidden = false; return; }
    try {
      await post("/api/sales", { description, value, soldAt, companyId });
      closeModal();
      toast("Venda registrada.");
      if (screen === "vendas") renderScreen();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

const VENDAS_PERIODS = [
  { id: "hoje", label: "Hoje" },
  { id: "7", label: "7 dias" },
  { id: "30", label: "30 dias" },
  { id: "90", label: "90 dias" },
  { id: "custom", label: "Personalizado" },
];
function vendasPeriodLabel() {
  if (vendasPeriod === "hoje") return "Hoje";
  if (vendasPeriod === "custom") return vendasFrom && vendasTo ? `${fmtDayBR(vendasFrom)} a ${fmtDayBR(vendasTo)}` : "Personalizado";
  return `Últimos ${vendasPeriod} dias`;
}

async function screenVendas() {
  const params = new URLSearchParams({ period: vendasPeriod });
  if (vendasPeriod === "custom") { params.set("from", vendasFrom); params.set("to", vendasTo); }
  const data = await api(`/api/sales?${params.toString()}`);
  const maxDay = data.byDay.reduce((m, b) => Math.max(m, b.totalCents), 0);
  const showLabels = data.byDay.length <= 31;
  root().innerHTML = `
  <section class="card">
    <p class="kicker">Minhas vendas</p>
    <h2 class="font-display">Vendas de sites · ${esc(vendasPeriodLabel())}</h2>
    <div class="chips" id="vendas-periods" style="margin-top:12px">
      ${VENDAS_PERIODS.map((p) => `<button type="button" class="chip-btn ${vendasPeriod === p.id ? "on" : ""}" data-period="${p.id}" aria-pressed="${vendasPeriod === p.id}">${esc(p.label)}</button>`).join("")}
    </div>
    ${vendasPeriod === "custom" ? `
    <div class="row" style="margin-top:12px;flex-wrap:wrap">
      <label for="vendas-from" style="margin:0">De</label>
      <input type="date" id="vendas-from" value="${esc(vendasFrom)}" style="width:auto">
      <label for="vendas-to" style="margin:0">Até</label>
      <input type="date" id="vendas-to" value="${esc(vendasTo)}" style="width:auto">
      <button type="button" class="btn btn-green" id="vendas-apply" style="width:auto">Aplicar</button>
    </div>
    <p id="vendas-error" class="error" role="alert" hidden></p>` : ""}
    <p class="muted small" style="margin:14px 0 2px">Total recebido</p>
    <p class="font-display" style="font-size:34px;font-weight:700;margin:0">${brl(data.totalCents / 100)}</p>
    <p class="muted small" style="margin:4px 0 0">${esc(vendasPeriodLabel())}</p>
  </section>
  <section class="card">
    <p class="kicker">Por dia</p>
    ${data.byDay.length && maxDay > 0 ? `
    <div style="display:flex;align-items:flex-end;gap:3px;height:110px;margin-top:10px">
      ${data.byDay.map((b, i) => `
        <div style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;min-width:0;height:100%" title="${esc(fmtDayBR(b.day))}: ${brl(b.totalCents / 100)}">
          <div style="width:100%;max-width:26px;height:${Math.max(b.totalCents > 0 ? 4 : 0, Math.round((b.totalCents / maxDay) * 84))}px;background:#F5B301;border-radius:3px 3px 0 0"></div>
        </div>`).join("")}
    </div>
    <div style="display:flex;gap:3px;margin-top:6px">
      ${data.byDay.map((b, i) => `<span class="muted" style="flex:1;text-align:center;font-size:10px;white-space:nowrap;overflow:hidden">${(showLabels || i % 7 === 0 || i === data.byDay.length - 1) ? esc(fmtDayBR(b.day).slice(0, 5)) : ""}</span>`).join("")}
    </div>` : `<p class="muted" style="margin:8px 0 0">Sem vendas neste período para desenhar o gráfico.</p>`}
  </section>
  <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px">
    <section class="card"><p class="muted small" style="margin:0">Total no período</p><p class="font-display" style="font-size:22px;font-weight:700;margin:6px 0 0">${brl(data.totalCents / 100)}</p></section>
    <section class="card"><p class="muted small" style="margin:0">Vendas no período</p><p class="font-display" style="font-size:22px;font-weight:700;margin:6px 0 0">${data.count}</p></section>
    <section class="card"><p class="muted small" style="margin:0">Ticket médio</p><p class="font-display" style="font-size:22px;font-weight:700;margin:6px 0 0">${brl(data.avgCents / 100)}</p></section>
  </div>
  <div class="row" style="margin:4px 0 12px">
    <button type="button" class="btn btn-green" id="vendas-new">Registrar venda</button>
    <button type="button" class="btn btn-ghost" id="vendas-csv">Exportar CSV</button>
  </div>
  <p class="kicker">Suas vendas</p>
  ${data.sales.length ? data.sales.map((s) => `
    <article class="card">
      <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
        <div style="min-width:0">
          <p class="lead-name">${esc(s.description)}</p>
          <p class="small muted" style="margin:4px 0">${esc(fmtSoldAt(s.soldAt))}${s.companyName ? ` · ${esc(s.companyName)}` : ""}</p>
        </div>
        <p class="font-display" style="font-weight:700;white-space:nowrap;margin:0">${brl(s.valueCents / 100)}</p>
      </div>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn btn-danger small" data-del-sale="${s.id}">Excluir</button>
      </div>
    </article>`).join("") : `<section class="card"><p style="margin:0">Nenhuma venda registrada neste período.</p></section>`}
  `;
  root().querySelectorAll("[data-period]").forEach((b) =>
    b.addEventListener("click", () => {
      vendasPeriod = b.getAttribute("data-period");
      if (vendasPeriod === "custom" && !vendasFrom) {
        const today = todayInputValue();
        const d = new Date();
        d.setDate(d.getDate() - 6);
        const p = (n) => String(n).padStart(2, "0");
        vendasFrom = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        vendasTo = today;
      }
      renderScreen();
    }),
  );
  const applyBtn = $("#vendas-apply");
  if (applyBtn) applyBtn.addEventListener("click", () => {
    const errEl = $("#vendas-error");
    const from = $("#vendas-from").value;
    const to = $("#vendas-to").value;
    if (!from || !to) { errEl.textContent = "Escolha as duas datas do período."; errEl.hidden = false; return; }
    if (from > to) { errEl.textContent = "A data inicial precisa ser anterior à data final."; errEl.hidden = false; return; }
    vendasFrom = from;
    vendasTo = to;
    renderScreen();
  });
  $("#vendas-new").addEventListener("click", () => openSaleModal());
  $("#vendas-csv").addEventListener("click", () => {
    const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = ["Data;Descrição;Empresa;Valor (R$)"];
    for (const s of data.sales) {
      lines.push([fmtSoldAt(s.soldAt), escCsv(s.description), escCsv(s.companyName || ""), (s.valueCents / 100).toFixed(2).replace(".", ",")].join(";"));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `minhas-vendas-${todayInputValue()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
  root().querySelectorAll("[data-del-sale]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Excluir esta venda?")) return;
      try { await api(`/api/sales/${b.getAttribute("data-del-sale")}`, { method: "DELETE" }); renderScreen(); }
      catch (e) { toast(e.message); }
    }),
  );
}

// ---------- telas ----------

function renderScreen() {
  const el = root();
  el.innerHTML = '<p class="muted">Carregando...</p>';
  const screens = {
    inicio: screenHome, buscar: screenSearch, leads: screenLeads, crm: screenCrm, conversas: screenConversations,
    vendas: screenVendas, indicacoes: screenIndicacoes,
    historico: screenHistory, mensagens: screenTemplates, prompts: screenPrompts,
    comousar: screenGuide, importar: screenImport, time: screenTeam, conta: screenAccount,
    suporte: screenSupport, feedback: screenFeedback, admin: () => screenAdmin("visao"),
    pagamentos: () => screenAdmin("pagamentos"),
  };
  (screens[screen] || screenHome)().catch((e) => {
    el.innerHTML = `<p class="error" role="alert">${esc(e.message)}</p>`;
  });
}

async function screenHome() {
  const [d, mine, compData, evo] = await Promise.all([api("/api/dashboard"), api("/api/my-payment-requests"), api("/api/companies?onlyDiscovered=1&limit=1&sort=recentes&pin=1").catch(() => null), api("/api/evolution").catch(() => null)]);
  dashCache = d;
  renderSidebarPlan();
  // Primeiro lead da lista (mesma ordem da tela Meus leads: cidade da
  // busca mais recente em primeiro, depois o mais novo). Só leads já
  // revelados contam — o servidor já devolve só o primeiro, ordenado.
  const firstLead = compData && Array.isArray(compData.companies) ? compData.companies[0] || null : null;
  const pending = mine.requests.find((r) => r.status === "pendente");
  const rejected = mine.requests.find((r) => r.status === "recusado");
  // Saudação com selo do plano (estilo DevLeads): vira o cabeçalho do
  // Início, no lugar do título genérico "Início".
  // Saudação fixa, por pedido do João: sempre "Seja bem-vindo, {nome}".
  const greetWord = "Seja bem-vindo";
  const firstName = (user?.displayName || user?.name || "").split(" ")[0];
  const greetSeal = d.plan === "active" ? `Plano ${planName(d.planTier)}` : "Teste grátis";
  const greetBlock = `
    <div class="dv-greet">
      <div><p class="kicker">Central de prospecção</p><h2 class="font-display">${esc(greetWord)}${firstName ? `, ${esc(firstName)}` : ""}</h2></div>
      <span class="dv-seal">${esc(greetSeal)}</span>
    </div>`;
  // Banner de novidade: os 13 prompts (nossos, de verdade) — abre a aba
  // Prompts, que já aplica a regra "ver, mas não usar" no teste grátis.
  const betaBanner = `
    <section class="card dv-card dv-beta">
      <p class="dv-kicker">Novidade · Em beta</p>
      <h2 class="font-display dv-title">Seus projetos começam com um prompt melhor.</h2>
      <p class="dv-progress">São 13 prompts prontos para criar sites com IA: escolha o modelo, copie e adapte para o cliente.</p>
      <button type="button" class="btn btn-green" id="home-prompts" style="width:auto">Ver os 13 prompts</button>
    </section>`;
  const extraLeadsTxt = (d.extraLeads ?? 0) > 0 ? ` Mais <b>+${d.extraLeads}</b> ${d.extraLeads === 1 ? "lead extra" : "leads extras"} do Motor de Evolução.` : "";
  const trialMessagesTxt = (d.messagesRemaining ?? -1) >= 0
    ? `e <b>${Math.max(0, d.messagesRemaining)}</b> mensagens no teste grátis.${extraLeadsTxt} Para mandar sem limite, assine um plano.`
    : `Como administrador, você pode mandar mensagens.${extraLeadsTxt}`;
  const planCard = d.plan === "active"
    ? `<section class="card"><p class="kicker">Seu plano</p><h2 class="font-display">Plano ${planName(d.planTier)} ativo</h2>
       <p>Seu acesso completo está liberado${d.planMaterial ? ", incluindo o material Como vender sites com IA" : ""}${d.planExpiresAt ? `, válido até <b>${new Date(d.planExpiresAt).toLocaleDateString("pt-BR")}</b>` : ""}.</p>
       <div class="dv-bar"><span style="width:${Math.min(100, Math.round((d.companiesUsed / d.companiesLimit) * 100))}%"></span></div>
       <p class="dv-usage-sub" style="margin-top:8px">Restam <b>${Math.max(0, d.companiesRemaining)}</b> empresas no seu plano (${d.companiesUsed}/${d.companiesLimit} no mês) e <b>${Math.max(0, d.sendsRemainingToday)}</b> envios hoje.${extraLeadsTxt}</p></section>`
    : `<section class="card"><p class="kicker">Seu plano</p><h2 class="font-display">Teste grátis</h2>
       <p>Restam <b>${Math.max(0, d.leadsRemaining)}</b> leads com WhatsApp ${trialMessagesTxt}</p>
       <div class="dv-bar"><span style="width:${Math.min(100, Math.round((d.leadsUsed / d.leadsLimit) * 100))}%"></span></div>
       <button type="button" class="btn btn-green" id="home-pix" style="margin-top:14px">Liberar acesso completo com Pix</button></section>`;
  const paymentCard = pending
    ? `<section class="card" style="border-color:var(--warn)"><h3 class="font-display" style="margin-bottom:4px">Pagamento aguardando confirmação</h3>
       <p class="small">Seu pedido do plano ${planName(pending.tier)} (${brl(pending.totalCents / 100)}) foi enviado. O administrador confere o Pix no extrato do banco e libera seu acesso. Nada é liberado antes dessa confirmação.</p></section>`
    : rejected
      ? `<section class="card" style="border-color:var(--red)"><h3 class="font-display" style="margin-bottom:4px">Pagamento não confirmado</h3>
       <p class="small">O administrador não encontrou o Pix do seu último pedido no extrato. Confira o pagamento e, se estiver tudo certo, envie um novo pedido na área do Pix.</p></section>`
      : "";
  // Checklist "Configure sua máquina de vendas" (estilo DevLeads): cada
  // passo ganha ✓ quando a ação já aconteceu de verdade, com dados do
  // servidor — passo 1: já descobriu lead; passo 2: personalizou um modelo
  // de mensagem ou já enviou (a abordagem estava pronta); passo 3: enviou.
  const step1Done = d.discoveredCount > 0;
  const step2Done = d.approachReady === true;
  const step3Done = d.sentTotal > 0;
  const stepsDone = [step1Done, step2Done, step3Done].filter(Boolean).length;
  const checklistCard = `
    <section class="card dv-card">
      <p class="dv-kicker">Comece por aqui</p>
      <h2 class="font-display dv-title">Configure sua máquina de vendas</h2>
      <p class="dv-progress">${stepsDone} de 3 concluídos</p>
      <div class="dv-steps">
        <div class="dv-step">
          <span class="dv-check${step1Done ? " done" : ""}">${step1Done ? "✓" : "1"}</span>
          <span class="dv-step-text"><span class="dv-step-title">Encontre empresas sem site</span><span class="dv-step-hint">${step1Done ? `${d.discoveredCount} ${d.discoveredCount === 1 ? "lead encontrado" : "leads encontrados"}` : "Busque por segmento e cidade"}</span></span>
          <button type="button" class="dv-step-link" id="dv-step-1-link">Fazer 1ª Busca →</button>
        </div>
        <div class="dv-step">
          <span class="dv-check${step2Done ? " done" : ""}">${step2Done ? "✓" : "2"}</span>
          <span class="dv-step-text"><span class="dv-step-title">Gere uma abordagem</span><span class="dv-step-hint">${step2Done ? "Sua abordagem está pronta" : "Monte ou personalize seu modelo de mensagem"}</span></span>
          <button type="button" class="dv-step-link" id="dv-step-2-link">Ver Meus Leads →</button>
        </div>
        <div class="dv-step">
          <span class="dv-check${step3Done ? " done" : ""}">${step3Done ? "✓" : "3"}</span>
          <span class="dv-step-text"><span class="dv-step-title">Envie no WhatsApp e feche o contrato</span><span class="dv-step-hint">${step3Done ? `${d.sentTotal} ${d.sentTotal === 1 ? "mensagem enviada" : "mensagens enviadas"}` : "Abra um lead e chame no WhatsApp"}</span></span>
          <button type="button" class="dv-step-link" id="dv-step-3-link">Enviar agora →</button>
        </div>
      </div>
    </section>`;
  // Motor de Evolução (começa expandido): missões do dia que devolvem
  // capacidade — cada 3 créditos viram 1 lead extra, somando à cota.
  // No teste grátis a seção aparece travada (o teste é 1 lead cravado,
  // decisão 2026-12-13): sem missões nem promessa de extra, só o convite
  // para ver os planos.
  const evolutionCard = !evo ? "" : evo.locked ? `
    <section class="card dv-card">
      <span><span class="dv-kicker">Motor de Evolução · só no plano pago</span><span class="font-display dv-title" style="display:block">Prospecção que devolve capacidade</span></span>
      <p class="dv-progress">No teste grátis o limite é 1 lead, sem extras. Quem assina um plano completa missões do dia e ganha leads extras: cada 3 créditos viram 1 lead a mais na cota.</p>
      <button type="button" class="btn btn-green" id="evo-plans" style="width:auto">Ver planos →</button>
    </section>` : `
    <section class="card dv-card">
      <button type="button" class="dv-evo-toggle" id="evo-toggle" aria-expanded="true">
        <span><span class="dv-kicker">Motor de Evolução</span><span class="font-display dv-title" style="display:block">Prospecção que devolve capacidade</span></span>
        <span id="evo-chev" aria-hidden="true">▾</span>
      </button>
      <div id="evo-body">
        <p class="dv-progress">Você tem <b style="color:#F5F5F0">${evo.credits} ${evo.credits === 1 ? "crédito" : "créditos"}</b> e <b style="color:#F5F5F0">${evo.extraLeads} ${evo.extraLeads === 1 ? "lead extra" : "leads extras"}</b>. Cada 3 créditos viram 1 lead extra.</p>
        ${evo.missions.map((m) => `
        <div class="dv-usage-row">
          <div class="dv-usage-head"><span class="dv-usage-label">${esc(m.title)}</span><span class="dv-usage-value">${m.progress}/${m.target} · +${m.reward} créditos</span></div>
          <div class="dv-bar"><span style="width:${Math.min(100, Math.round((m.progress / m.target) * 100))}%"></span></div>
          <p class="dv-usage-sub">${esc(m.hint)}${m.done ? " · Concluída hoje" : ""}${m.done && m.blocked === "month" ? " · Limite mensal atingido, sem créditos desta vez" : ""}${m.done && m.blocked === "day" ? " · Limite do dia atingido, sem créditos desta vez" : ""}</p>
        </div>`).join("")}
        <p class="dv-usage-sub" style="margin-top:10px">Limites: ${evo.creditsToday}/${evo.creditsTodayLimit} créditos hoje · ${evo.creditsMonth}/${evo.creditsMonthLimit} créditos no mês.</p>
        <p class="dv-usage-sub">${evo.feedbackBonusGranted ? "Bônus de feedback liberado: +10 leads extras." : "Bônus de feedback: mande um feedback com 20 ou mais caracteres e ganhe +10 leads extras, uma única vez."}</p>
      </div>
    </section>`;
  // Faixa "Sua abordagem está pronta": só quando há lead E a abordagem
  // já está pronta (passo 2). O botão abre o modal de abordagem dele de
  // verdade — o modal respeita o bloqueio do teste (sem número, sem envio).
  const approachStrip = (firstLead && step2Done) ? `
    <div class="dv-strip">
      <p>Sua abordagem está pronta. Enviar agora para <b>${esc(firstLead.name)}</b>?</p>
      <button type="button" class="btn btn-green" id="home-approach-now" style="width:auto">Enviar agora</button>
    </div>` : "";
  // Banner "Pipeline em movimento" (estilo DevLeads): grade fina ao fundo
  // (remete à malha de mapa — é isso que dá a sensação de "mundo" no
  // painel deles) + coluna "O que muda agora". O botão abre o CRM.
  const pipelineCard = `
    <section class="card dv-card dv-pipeline">
      <div class="dv-pipe-grid">
        <div>
          <p class="dv-kicker">Pipeline em movimento</p>
          <h2 class="font-display dv-title">Seus leads não somem quando a aba fecha.</h2>
          <p class="dv-progress">Todo lead que você revela fica salvo em Meus leads, com status e anotações, até você fechar ou perder.</p>
          <button type="button" class="btn btn-green" id="home-pipeline" style="width:auto">Continuar no CRM →</button>
        </div>
        <div>
          <p class="dv-kicker">O que muda agora</p>
          <ul class="dv-pipe-list">
            <li><span class="ok">✓</span> A abordagem sai pronta para cada lead</li>
            <li><span class="ok">✓</span> Você vê quem respondeu e quem fechou</li>
            <li><span class="ok">✓</span> Nenhum lead se perde no caminho</li>
          </ul>
        </div>
      </div>
    </section>`;
  // "Sua próxima ação": o primeiro lead, com botão para gerar a abordagem.
  // Quando a abordagem já está pronta, a faixa acima ocupa esse lugar —
  // nunca os dois ao mesmo tempo, para não repetir o mesmo botão.
  const nextActionCard = (firstLead && !step2Done) ? `
    <section class="card dv-card">
      <p class="dv-kicker">Sua próxima ação</p>
      <h3 class="font-display" style="margin:0 0 4px;font-size:19px">Gere a abordagem do primeiro lead</h3>
      <p class="dv-progress">Primeiro da lista: <b style="color:#F5F5F0">${esc(firstLead.name)}</b> · ${esc(firstLead.segment)} — ${esc(firstLead.city)}/${esc(firstLead.state)}</p>
      <button type="button" class="btn btn-green" id="home-next-approach" style="width:auto">Gerar abordagem</button>
    </section>` : "";
  // "Continue de onde parou": progresso real do teste/plano em %, com o
  // próximo passo de verdade (só dados do /api/dashboard).
  const usedPct = Math.min(100, Math.round((d.leadsUsed / Math.max(1, d.leadsLimit)) * 100));
  const resume = d.discoveredCount === 0
    ? { text: "Você ainda não revelou nenhum lead. Faça sua primeira busca.", cta: "Buscar leads", target: "buscar" }
    : d.sentTotal === 0
      ? { text: `Você já tem ${d.discoveredCount} ${d.discoveredCount === 1 ? "lead" : "leads"}. Gere a abordagem e chame no WhatsApp.`, cta: "Ver Meus leads", target: "leads" }
      : { text: `Você já enviou ${d.sentTotal} ${d.sentTotal === 1 ? "mensagem" : "mensagens"}. Acompanhe quem respondeu.`, cta: "Ver conversas", target: "conversas" };
  const resumeCard = `
    <section class="card dv-card">
      <p class="dv-kicker">Continue de onde parou</p>
      <div style="display:flex;align-items:baseline;gap:10px"><span class="dv-resume-num">${usedPct}%</span><span class="dv-progress" style="margin:0">${d.plan === "active" ? "do plano usado" : "do teste grátis usado"}</span></div>
      <div class="dv-bar"><span style="width:${usedPct}%"></span></div>
      <p class="dv-progress" style="margin-top:10px">${esc(resume.text)} ${d.plan === "active" ? `Restam <b style="color:#F5F5F0">${Math.max(0, d.companiesRemaining)}</b> empresas no plano.` : `Restam <b style="color:#F5F5F0">${Math.max(0, d.leadsRemaining)}</b> leads no teste.`}</p>
      <button type="button" class="btn btn-green" id="home-resume" style="width:auto">${esc(resume.cta)}</button>
    </section>`;
  // Contadores de uso ("Limite do plano atual", estilo DevLeads), todos com
  // números reais do servidor: teste grátis mostra leads X/1 e mensagens
  // enviadas X/10 (ou o aviso quando as 10 acabaram); plano pago mostra
  // empresas reveladas no mês (X/150, X/400, X/800 ou X/1.200), envios de
  // hoje e o total de leads encontrados.
  const usageRows = d.plan === "active"
    ? `
      <div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Empresas no plano</span><span class="dv-usage-value">${d.companiesUsed}/${d.companiesLimit}</span></div><div class="dv-bar"><span style="width:${Math.min(100, Math.round((d.companiesUsed / d.companiesLimit) * 100))}%"></span></div></div>
      <div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Envios hoje</span><span class="dv-usage-value">${d.sentToday}/${d.sendLimitPerDay}</span></div><div class="dv-bar"><span style="width:${Math.min(100, Math.round((d.sentToday / d.sendLimitPerDay) * 100))}%"></span></div></div>
      <div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Leads encontrados no total</span><span class="dv-usage-value">${d.discoveredCount}</span></div></div>`
    : `
      <div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Leads com WhatsApp</span><span class="dv-usage-value">${d.leadsUsed}/${d.leadsLimit}</span></div><div class="dv-bar"><span style="width:${Math.min(100, Math.round((d.leadsUsed / d.leadsLimit) * 100))}%"></span></div></div>
      ${d.canSend
        ? user?.isAdmin
          ? `<div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Envios hoje</span><span class="dv-usage-value">${d.sentToday}/${d.sendLimitPerDay}</span></div><div class="dv-bar"><span style="width:${Math.min(100, Math.round((d.sentToday / d.sendLimitPerDay) * 100))}%"></span></div></div>`
          : `<div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Mensagens do teste grátis</span><span class="dv-usage-value">${Math.min(d.sentTotal,1)}/1</span></div><div class="dv-bar"><span style="width:${Math.min(100, Math.round((Math.min(d.sentTotal,1) / 1) * 100))}%"></span></div></div>`
        : `<div class="dv-usage-row"><div class="dv-usage-head"><span class="dv-usage-label">Mensagens enviadas</span><span class="dv-usage-value">${d.sentTotal}</span></div><p class="dv-usage-sub">Você usou a mensagem do teste grátis. Assine um plano para continuar mandando.</p></div>`}`;
  const usageCard = `
    <section class="card dv-card">
      <p class="dv-kicker">Limite do plano atual</p>
      <div>${usageRows}</div>
    </section>`;
  // O título genérico "Início" some: a saudação vira o cabeçalho.
  $("#screen-title").style.display = "none";
  root().innerHTML = `
    ${greetBlock}
    ${betaBanner}
    <p class="kicker">Ações rápidas</p>
    <div class="dv-actions">
      <button type="button" class="btn btn-green" id="home-search">Buscar leads</button>
      <button type="button" class="btn btn-ghost" id="home-leads">Meus leads →</button>
    </div>
    ${planCard}
    ${paymentCard}
    ${checklistCard}
    ${evolutionCard}
    ${approachStrip}
    ${pipelineCard}
    ${nextActionCard}
    ${resumeCard}
    ${usageCard}
    <section class="card">
      <h2 class="font-display">Seus resultados</h2>
      <div class="stat-cards">
        <div class="stat-card"><div class="stat-label">${IC.users} Total de leads</div><div class="stat-num">${d.discoveredCount}</div><div class="stat-sub">encontrados por você</div></div>
        <div class="stat-card"><div class="stat-label">${IC.users} Novos leads</div><div class="stat-num">${d.newLeads7d >= 200 ? "200+" : d.newLeads7d}</div><div class="stat-sub">últimos 7 dias</div></div>
        <div class="stat-card"><div class="stat-label">${IC.mail} Mensagens enviadas</div><div class="stat-num">${d.sentTotal}</div><div class="stat-sub">${d.sentToday} hoje · ${d.plan === "active" || (d.messagesRemaining ?? -1) < 0 ? "limite 200" : (d.messagesRemaining ?? 0) > 0 ? `restam ${d.messagesRemaining} no teste grátis` : "teste grátis usado"}</div></div>
      </div>
      <p class="small muted" style="margin-bottom:0">Nenhuma mensagem saindo agora. Os envios são manuais, pelo seu WhatsApp.</p>
    </section>
    <section class="card">
      <h2 class="font-display">Desempenho dos envios</h2>
      <div class="stat-cards stat-cards-4">
        <div class="stat-card"><div class="stat-label">${IC.mail} Enviadas</div><div class="stat-num">${d.sentTotal}</div></div>
        <div class="stat-card"><div class="stat-label">${IC.chat} Responderam</div><div class="stat-num">${d.responded}</div></div>
        <div class="stat-card"><div class="stat-label">${IC.users} Interessados</div><div class="stat-num">${d.interested}</div></div>
        <div class="stat-card"><div class="stat-label">${IC.check} Fechados</div><div class="stat-num">${d.closed}</div></div>
      </div>
      <p class="small muted" style="margin:10px 0 0">Responderam, Interessados e Fechados mudam quando você marca o status do lead em Meus leads. O app não enxerga a resposta dentro do WhatsApp.</p>
    </section>`;
  const pixBtn = $("#home-pix");
  if (pixBtn) pixBtn.addEventListener("click", openPix);
  const homeSearch = $("#home-search");
  if (homeSearch) homeSearch.addEventListener("click", () => go("buscar"));
  const homeLeads = $("#home-leads");
  if (homeLeads) homeLeads.addEventListener("click", () => go("leads"));
  const homePrompts = $("#home-prompts");
  if (homePrompts) homePrompts.addEventListener("click", () => go("prompts"));
  const dvStep1Link = $("#dv-step-1-link");
  if (dvStep1Link) dvStep1Link.addEventListener("click", () => go("buscar"));
  const dvStep2Link = $("#dv-step-2-link");
  if (dvStep2Link) dvStep2Link.addEventListener("click", () => go("leads"));
  const dvStep3Link = $("#dv-step-3-link");
  if (dvStep3Link) dvStep3Link.addEventListener("click", () => go("leads"));
  const evoToggle = $("#evo-toggle");
  if (evoToggle) evoToggle.addEventListener("click", () => {
    const body = $("#evo-body");
    const chev = $("#evo-chev");
    if (!body) return;
    const open = body.hidden;
    body.hidden = !open;
    evoToggle.setAttribute("aria-expanded", String(open));
    if (chev) chev.textContent = open ? "▾" : "▸";
  });
  const evoPlans = $("#evo-plans");
  if (evoPlans) evoPlans.addEventListener("click", () => go("planos"));
  const homePipeline = $("#home-pipeline");
  if (homePipeline) homePipeline.addEventListener("click", () => go("crm"));
  const homeResume = $("#home-resume");
  if (homeResume) homeResume.addEventListener("click", () => go(resume.target));
  const homeApproachNow = $("#home-approach-now");
  if (homeApproachNow && firstLead) homeApproachNow.addEventListener("click", () => openApproach(firstLead));
  const homeNextApproach = $("#home-next-approach");
  if (homeNextApproach && firstLead) homeNextApproach.addEventListener("click", () => openApproach(firstLead));
}

// Os 27 estados na ordem das UFs, como aparecem na lista do seletor de Estado
// (igual à versão de teste). Os nomes não estão no catálogo (só a UF),
// por isso a lista vive aqui; as cidades vêm do servidor (/api/dashboard).
const BRAZIL_STATES = [
  { uf: "AC", name: "Acre" },
  { uf: "AL", name: "Alagoas" },
  { uf: "AM", name: "Amazonas" },
  { uf: "AP", name: "Amapá" },
  { uf: "BA", name: "Bahia" },
  { uf: "CE", name: "Ceará" },
  { uf: "DF", name: "Distrito Federal" },
  { uf: "ES", name: "Espírito Santo" },
  { uf: "GO", name: "Goiás" },
  { uf: "MA", name: "Maranhão" },
  { uf: "MG", name: "Minas Gerais" },
  { uf: "MS", name: "Mato Grosso do Sul" },
  { uf: "MT", name: "Mato Grosso" },
  { uf: "PA", name: "Pará" },
  { uf: "PB", name: "Paraíba" },
  { uf: "PE", name: "Pernambuco" },
  { uf: "PI", name: "Piauí" },
  { uf: "PR", name: "Paraná" },
  { uf: "RJ", name: "Rio de Janeiro" },
  { uf: "RN", name: "Rio Grande do Norte" },
  { uf: "RO", name: "Rondônia" },
  { uf: "RR", name: "Roraima" },
  { uf: "RS", name: "Rio Grande do Sul" },
  { uf: "SC", name: "Santa Catarina" },
  { uf: "SE", name: "Sergipe" },
  { uf: "SP", name: "São Paulo" },
  { uf: "TO", name: "Tocantins" },
];

async function screenSearch() {
  const d = await api("/api/dashboard");
  dashCache = d;
  renderSidebarPlan();
  // Cota zerada: o botão nem deixa buscar (antes, a busca rodava e voltava
  // 0). No teste grátis a cota é de leads com WhatsApp revelados; no plano
  // pago, de empresas reveladas no mês. O servidor continua barrando por segurança.
  const trialExhausted = d.plan === "trial" && d.leadsRemaining <= 0;
  const paidExhausted = d.plan === "active" && d.companiesRemaining <= 0;
  // Leads extras do Motor de Evolução também liberam a busca (o servidor
  // já aceita; antes a tela bloqueava o botão mesmo com extras sobrando).
  const searchDisabled = (trialExhausted || paidExhausted) && (d.extraLeads ?? 0) <= 0;
  const exhaustedHint = trialExhausted
    ? "Seu lead do teste grátis já foi revelado. Libere o acesso completo com Pix, plano a partir de R$ 10, para continuar buscando."
    : paidExhausted
      ? `Você usou as ${d.companiesLimit} empresas do seu plano ${planName(d.planTier)}. ${PLAN_NEXT[d.planTier] ? `Renove ou suba para o ${PLAN_NEXT[d.planTier]}.` : "Renove para continuar buscando."}`
      : "";
  const extraLeadsTxt = (d.extraLeads ?? 0) > 0 ? ` Mais <b>+${d.extraLeads}</b> ${d.extraLeads === 1 ? "lead extra" : "leads extras"} do Motor de Evolução.` : "";
  const remainingLine = d.plan === "active"
    ? `Restam <b>${Math.max(0, d.companiesRemaining)}</b> empresas no seu plano (${d.companiesUsed}/${d.companiesLimit} no mês).${extraLeadsTxt} A busca revela empresas reais do catálogo que você ainda não encontrou.`
    : `Restam <b>${Math.max(0, d.leadsRemaining)}</b> leads no teste grátis.${extraLeadsTxt} A busca revela empresas reais do catálogo que você ainda não encontrou.`;
  // Seletores de Estado e Cidade: "" no estado = Brasil todo; cidade nula =
  // todas as cidades (do estado escolhido ou do Brasil todo).
  let selState = "";
  let selCity = null;
  const stateName = (uf) => BRAZIL_STATES.find((s) => s.uf === uf)?.name ?? "";
  root().innerHTML = `
  <div id="search-form-wrap">
    <section class="card sr-form">
      <p class="kicker">Nova busca</p>
      <h2 class="font-display">Encontrar empresas</h2>
      <p style="font-weight:600;font-size:14px;margin:10px 0 6px">Estado</p>
      <button type="button" class="picker-btn" id="search-state" aria-haspopup="listbox" aria-label="Escolher estado da busca">
        <span class="picker-ic">${IC.pin}</span>
        <span class="picker-label" id="search-state-label">Todos os estados (Brasil todo)</span>
        <span class="picker-ic">${IC.chevrons}</span>
      </button>
      <p style="font-weight:600;font-size:14px;margin:10px 0 6px">Cidade</p>
      <button type="button" class="picker-btn" id="search-city" aria-haspopup="listbox" aria-label="Escolher cidade da busca">
        <span class="picker-ic">${IC.building}</span>
        <span class="picker-label" id="search-city-label">Todas as cidades</span>
        <span class="picker-ic">${IC.chevrons}</span>
      </button>
      <p style="font-weight:600;font-size:14px;margin:10px 0 6px">Segmentos</p>
      <button type="button" class="picker-btn" id="search-segments" aria-haspopup="listbox" aria-label="Escolher segmentos da busca">
        <span class="picker-ic">${IC.layout}</span>
        <span class="picker-label" id="search-segments-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Todos os segmentos</span>
        <span class="picker-ic">${IC.chevrons}</span>
      </button>
      <button type="button" class="sr-adv-toggle" id="search-adv-toggle" aria-expanded="false" aria-controls="search-adv">Aprimorar busca <span id="search-adv-chev" aria-hidden="true">▾</span></button>
      <div id="search-adv" hidden>
        <p class="sr-adv-label">Buscar empresas com site?</p>
        <div class="sr-seg-ctl" role="group" aria-label="Buscar empresas com site?">
          <button type="button" class="sr-seg-btn on" data-withsite="no" aria-pressed="true">Não</button>
          <button type="button" class="sr-seg-btn" data-withsite="yes" aria-pressed="false">Sim</button>
        </div>
        <p class="sr-adv-hint" id="search-withsite-hint">Não: só empresas sem site ou com site fraco.</p>
        <p class="sr-adv-label">Presença digital</p>
        <div class="chips">
          <button type="button" class="chip-btn" id="search-f-nosite" aria-pressed="false">Sem site</button>
          <button type="button" class="chip-btn" id="search-f-nowa" aria-pressed="false">Sem WhatsApp</button>
        </div>
        <p class="sr-adv-hint">Sem site: só empresas sem site. Sem WhatsApp: só empresas sem celular (telefone fixo), para ligar.</p>
        <p class="sr-adv-label">Quantidade de empresas</p>
        <div class="chips"><span class="chip-btn on" aria-hidden="true">10 empresas</span></div>
        <p class="sr-adv-hint">Cada busca traz até 10 contatos.</p>
      </div>
      <button type="button" class="btn btn-green" id="search-btn" style="margin-top:16px" ${searchDisabled ? "disabled" : ""}>Buscar 10 contatos</button>
      ${searchDisabled ? `<p class="error" style="margin-top:8px">${esc(exhaustedHint)}</p>` : ""}
      <p class="hint sr-remaining">${remainingLine}</p>
      <p id="search-error" class="error" role="alert" hidden></p>
    </section>
    <div id="search-results" style="margin-top:12px"></div>
  </div>
  <div id="search-progress" hidden>
    <section class="card sr-progress">
      <p class="sr-kicker">Busca em andamento</p>
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div style="min-width:0">
          <h2 class="font-display">Buscando clientes</h2>
          <p class="muted" style="margin:6px 0 0">Agora: <strong id="search-now"></strong></p>
        </div>
        <button type="button" class="btn btn-ghost" id="search-stop" style="width:auto"><span class="stop-square" aria-hidden="true"></span>Parar busca</button>
      </div>
      <p class="search-progress-line"><span id="search-progress-text">Procurando seus contatos: 0 de 10 contatos</span><b id="search-progress-pct">0%</b></p>
      <div class="search-segs" id="search-segs" aria-hidden="true">${Array.from({ length: 10 }, () => '<span class="search-seg"></span>').join("")}</div>
      <div class="search-boxes">
        <div class="search-box"><p class="search-box-label">Leads importados</p><p class="search-box-value" id="search-imported">0</p></div>
        <div class="search-box"><p class="search-box-label">Ignorados</p><p class="search-box-value" id="search-ignored">—</p><p class="search-box-detail" id="search-ignored-detail">calculando…</p></div>
        <div class="search-box"><p class="search-box-label">Local</p><p class="search-box-value search-box-value-sm" id="search-local">Brasil todo</p></div>
        <div class="search-box"><p class="search-box-label">Tempo restante</p><p class="search-box-value search-box-value-sm">alguns segundos</p><p class="search-box-detail">busca no catálogo local</p></div>
      </div>
      <button type="button" class="btn btn-ghost" id="search-see-leads" style="width:auto;margin-top:16px">${IC.users}Ver leads já encontrados</button>
    </section>
  </div>`;
  const chosen = new Set(segmentParam ? [segmentParam] : []);
  // Segmentos no mesmo seletor de Cidade/Estado: o botão mostra o resumo
  // da escolha e o modal lista os 85 segmentos do catálogo. Tocar num
  // segmento marca/desmarca sem fechar (multi-seleção); "Concluir", o
  // fundo ou Esc fecha mantendo a escolha. Limite de 12 por busca, como
  // o servidor já impõe.
  function renderSegmentsLabel() {
    const el = $("#search-segments-label");
    if (chosen.size === 0) el.textContent = "Todos os segmentos";
    else if (chosen.size === 1) el.textContent = [...chosen][0];
    else el.textContent = `${chosen.size} segmentos`;
  }
  function openSegmentsPicker() {
    const html = pickerOption("", chosen.size === 0, "Todos os segmentos") +
      d.segments.map((s) => pickerOption(s.name, chosen.has(s.name), s.name)).join("") +
      `<div style="position:sticky;bottom:0;background:var(--bg);padding:12px 0 0"><button type="button" class="btn btn-green" id="seg-picker-done" style="width:100%">Concluir</button></div>`;
    const closePicker = openPicker(html);
    const modal = $("#modal-root");
    modal.querySelectorAll("[data-pick]").forEach((b) =>
      b.addEventListener("click", () => {
        const v = b.getAttribute("data-pick");
        if (v === "") { chosen.clear(); }
        else if (chosen.has(v)) { chosen.delete(v); }
        else {
          if (chosen.size >= 12) { toast("Escolha no máximo 12 segmentos."); return; }
          chosen.add(v);
        }
        modal.querySelectorAll("[data-pick]").forEach((o) => {
          const ov = o.getAttribute("data-pick");
          const on = ov === "" ? chosen.size === 0 : chosen.has(ov);
          o.setAttribute("aria-selected", String(on));
          o.querySelector(".picker-check").innerHTML = on ? IC.check : "";
        });
        renderSegmentsLabel();
      }),
    );
    modal.querySelector("#seg-picker-done").addEventListener("click", () => { closePicker(); });
  }
  $("#search-segments").addEventListener("click", openSegmentsPicker);
  renderSegmentsLabel();

  // ---------- filtros "Aprimorar busca" (estilo DevLeads) ----------
  let withSite = false;
  let onlyNoSite = false;
  let noWhatsApp = false;
  const advPanel = $("#search-adv");
  const advToggle = $("#search-adv-toggle");
  advToggle.addEventListener("click", () => {
    const open = advPanel.hidden;
    advPanel.hidden = !open;
    advToggle.setAttribute("aria-expanded", String(open));
    $("#search-adv-chev").textContent = open ? "▴" : "▾";
  });
  function syncChip(sel, on) {
    const el = $(sel);
    el.classList.toggle("on", on);
    el.setAttribute("aria-pressed", String(on));
  }
  function renderWithSite() {
    root().querySelectorAll("[data-withsite]").forEach((b) => {
      const on = (b.getAttribute("data-withsite") === "yes") === withSite;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
    $("#search-withsite-hint").textContent = withSite
      ? "Sim: inclui empresas com site próprio (para vender a reforma do site)."
      : "Não: só empresas sem site ou com site fraco.";
  }
  root().querySelectorAll("[data-withsite]").forEach((b) =>
    b.addEventListener("click", () => {
      withSite = b.getAttribute("data-withsite") === "yes";
      // "Com site? Sim" e "Sem site" se excluem: marcar um desmarca o outro.
      if (withSite) { onlyNoSite = false; syncChip("#search-f-nosite", false); }
      renderWithSite();
    }),
  );
  $("#search-f-nosite").addEventListener("click", () => {
    onlyNoSite = !onlyNoSite;
    if (onlyNoSite) { withSite = false; renderWithSite(); }
    syncChip("#search-f-nosite", onlyNoSite);
  });
  $("#search-f-nowa").addEventListener("click", () => {
    noWhatsApp = !noWhatsApp;
    syncChip("#search-f-nowa", noWhatsApp);
  });

  // ---------- seletores de Estado e Cidade (igual à versão de teste) ----------
  function renderPickerLabels() {
    $("#search-state-label").textContent = selState ? `${stateName(selState)} (${selState})` : "Todos os estados (Brasil todo)";
    $("#search-city-label").textContent = selCity ? `${selCity.name} (${selCity.state})` : "Todas as cidades";
  }
  function chooseState(uf) {
    selState = uf;
    // Cidade escolhida de outro estado não vale mais com o estado novo.
    if (selCity && uf && selCity.state !== uf) selCity = null;
    renderPickerLabels();
  }
  function chooseCity(c) {
    selCity = c;
    renderPickerLabels();
  }
  // Cidades do popup agrupadas por UF (grupos na ordem das UFs; dentro do
  // grupo, a ordem do painel). Com um estado escolhido, só entram as cidades
  // daquele estado. Os dados vêm do catálogo real, via /api/dashboard.
  function cityGroups() {
    const filtered = selState ? d.cities.filter((c) => c.state === selState) : d.cities;
    const byState = new Map();
    for (const c of filtered) {
      const arr = byState.get(c.state) ?? [];
      arr.push(c);
      byState.set(c.state, arr);
    }
    return [...byState.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }
  const pickerOption = (value, selected, label) =>
    `<button type="button" role="option" aria-selected="${selected}" class="picker-opt" data-pick="${esc(value)}"><span class="picker-check">${selected ? IC.check : ""}</span><span>${esc(label)}</span></button>`;
  // Abre a lista por cima da tela. Tocar no fundo (ou Esc) fecha sem mudar
  // a escolha; só o toque numa opção muda.
  function openPicker(html) {
    const modalRoot = $("#modal-root");
    modalRoot.innerHTML = `<div class="modal-back"><div class="modal" role="listbox">${html}</div></div>`;
    const back = modalRoot.querySelector(".modal-back");
    function closePicker() {
      document.removeEventListener("keydown", onKey);
      modalRoot.innerHTML = "";
    }
    function onKey(e) { if (e.key === "Escape") closePicker(); }
    back.addEventListener("click", (e) => { if (e.target === back) closePicker(); });
    document.addEventListener("keydown", onKey);
    return closePicker;
  }
  function openStatePicker() {
    const closePicker = openPicker(
      pickerOption("", selState === "", "Todos os estados (Brasil todo)") +
      BRAZIL_STATES.map((s) => pickerOption(s.uf, selState === s.uf, `${s.name} (${s.uf})`)).join(""),
    );
    $("#modal-root").querySelectorAll("[data-pick]").forEach((b) =>
      b.addEventListener("click", () => { closePicker(); chooseState(b.getAttribute("data-pick")); }),
    );
  }
  function openCityPicker() {
    const groups = cityGroups();
    let html = pickerOption("", selCity === null, "Todas as cidades");
    if (groups.length === 0) {
      html += `<p class="muted" style="padding:10px 12px;margin:0">Nenhuma cidade disponível nesse estado por enquanto.</p>`;
    } else {
      for (const [uf, list] of groups) {
        html += `<div class="picker-group" aria-hidden="true">${esc(uf)}</div>`;
        html += list.map((c) => pickerOption(`${c.name}|${c.state}`, selCity?.name === c.name && selCity?.state === c.state, `${c.name} (${c.state})`)).join("");
      }
    }
    const closePicker = openPicker(html);
    $("#modal-root").querySelectorAll("[data-pick]").forEach((b) =>
      b.addEventListener("click", () => {
        closePicker();
        const v = b.getAttribute("data-pick");
        if (!v) { chooseCity(null); return; }
        const [name, state] = v.split("|");
        chooseCity({ name, state });
      }),
    );
  }
  $("#search-state").addEventListener("click", openStatePicker);
  $("#search-city").addEventListener("click", openCityPicker);

  $("#search-btn").addEventListener("click", async () => {
    const errEl = $("#search-error");
    errEl.hidden = true;
    // Cidade escolhida busca só nela; estado com "Todas as cidades" busca no
    // estado inteiro; "Brasil todo" busca no Brasil inteiro. O servidor já
    // aceita cidade e estado e filtra pelos dois.
    const city = selCity ? selCity.name : "";
    const state = selCity ? selCity.state : selState;
    const btn = $("#search-btn");
    const formWrap = $("#search-form-wrap");
    const progressBox = $("#search-progress");
    btn.disabled = true;
    // Tela própria de progresso: o formulário some e só o cartão de
    // progresso aparece, como na versão de teste.
    formWrap.hidden = true;
    progressBox.hidden = false;
    // Local da busca (cidade, UF; estado; ou Brasil todo).
    $("#search-local").textContent = selCity
      ? `${selCity.name}, ${selCity.state}`
      : selState
        ? `${stateName(selState)}, ${selState}`
        : "Brasil todo";
    // "Agora: <segmento> em <cidade>", como na versão de teste.
    $("#search-now").textContent = `${[...chosen][0] ?? "empresas"} em ${selCity ? selCity.name : selState ? stateName(selState) : "Brasil todo"}`;
    // Prévia sem gastar cota: os números reais do cartão de progresso
    // (quem a busca encontraria, quem já foi salvo e quem não tem celular).
    let preview;
    try {
      preview = await post("/api/search-preview", { city, state, segments: [...chosen], withSite, onlyNoSite, noWhatsApp });
    } catch (e) {
      progressBox.hidden = true;
      formWrap.hidden = false;
      errEl.textContent = e.message;
      errEl.hidden = false;
      btn.disabled = false;
      return;
    }
    $("#search-ignored").textContent = String(preview.alreadySaved + preview.noMobileNew);
    $("#search-ignored-detail").textContent = `${preview.noMobileNew} sem celular · ${preview.alreadySaved} já salvos`;
    let step = 0;
    let stopped = false;
    let done = false;
    let timer = null;
    const segs = [...progressBox.querySelectorAll(".search-seg")];
    const render = () => {
      $("#search-progress-text").textContent = `Procurando seus contatos: ${step} de 10 contatos`;
      $("#search-progress-pct").textContent = `${step * 10}%`;
      $("#search-imported").textContent = String(Math.min(step, preview.wouldFind));
      segs.forEach((s, i) => {
        s.classList.toggle("on", i < step);
        s.classList.toggle("now", i === step && step < 10);
      });
    };
    render();
    const finish = async () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      try {
        const data = await post("/api/search", { city, state, segments: [...chosen], limit: Math.max(1, step), withSite, onlyNoSite, noWhatsApp });
        // Terminou de buscar (ou parou no meio): vai direto para Meus leads,
        // com os leads já salvos na lista. Não para na tela de Buscar — nem
        // quando não achou empresa nova (nesse caso o motivo aparece no topo
        // de Meus leads, em vez de um toast que some em 3 s).
        // "cappedByTrial" do servidor só quer dizer que a cota do teste
        // limitou o tamanho desta busca (ex.: 5 restantes de 10), não que o
        // teste acabou — então a mensagem de "lead revelado" só vale
        // quando o total revelado chegou mesmo a 10.
        if (data.found.length === 0) {
          leadsNotice = data.cappedByTrial && data.totalDiscovered >= 10
            ? "Seu lead do teste grátis já foi revelado. Libere o acesso completo com Pix, plano a partir de R$ 10, para continuar buscando."
            : "Nenhuma empresa nova com esses filtros. Tente outra cidade ou segmento.";
        }
        go("leads");
      } catch (e) {
        progressBox.hidden = true;
        formWrap.hidden = false;
        errEl.textContent = e.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    };
    $("#search-stop").addEventListener("click", () => { stopped = true; }, { once: true });
    $("#search-see-leads").addEventListener("click", () => {
      // Abandona a busca em andamento e mostra os leads já encontrados.
      done = true;
      clearInterval(timer);
      btn.disabled = false;
      go("leads");
    }, { once: true });
    timer = setInterval(() => {
      if (stopped) { finish(); return; }
      if (step < 10) { step++; render(); }
      if (step >= 10) finish();
    }, 450);
  });
}

async function leadsScreen({ onlyDiscovered, title }) {
  // Lista paginada: a tela busca 50 leads por vez no servidor, com os
  // filtros e a ordenação aplicados lá (o catálogo inteiro não viaja mais
  // na resposta). A primeira página já vem com os filtros padrão (Mais
  // recentes + cidade da última busca em primeiro, pedido do João): o
  // banner "Sua próxima ação" usa o primeiro lead dela.
  const [first, d] = await Promise.all([
    api(`/api/companies?${new URLSearchParams({ ...(onlyDiscovered ? { onlyDiscovered: "1" } : {}), pin: "1", sort: "recentes", page: "1" }).toString()}`).catch(() => null),
    api("/api/dashboard").catch(() => null),
  ]);
  const firstPage = first?.companies ?? [];
  let lastSearchAt = first?.lastSearchAt ?? null;
  // O selo "Última busca" é outra coisa: só os leads descobertos na busca
  // mais recente carregam o selo (mesmo instante de descoberta,
  // lastSearchAt do servidor). Antes, todo lead da cidade ganhava o selo.
  const markLastSearch = (list) => {
    for (const c of list) {
      c.isLastSearch = !!(lastSearchAt && c.discoveredAt && new Date(c.discoveredAt).getTime() === lastSearchAt);
    }
  };
  markLastSearch(firstPage);
  // Filtros com a lista COMPLETA do catálogo, não só dos leads do usuário
  // (o filtro Segmento só mostrava os segmentos dos leads que a pessoa já
  // tinha — Pet Shop e dezenas de outros sumiam). O dashboard já devolve
  // todos os segmentos e cidades do catálogo; se ele falhar, cai para a
  // lista dos leads, como antes.
  const cities = (d && Array.isArray(d.cities) && d.cities.length)
    ? d.cities.map((c) => ({ city: c.name, state: c.state }))
    : [...new Map(firstPage.map((c) => [`${c.city}|${c.state}`, c])).values()];
  const segments = (d && Array.isArray(d.segments) && d.segments.length)
    ? d.segments.map((s) => s.name)
    : [...new Set(firstPage.map((c) => c.segment))].sort();
  const notice = leadsNotice; leadsNotice = null;
  // Próximo passo explícito (estilo DevLeads): banner "Sua próxima ação"
  // com o primeiro lead da lista e botão direto para gerar a abordagem.
  const firstLead = firstPage[0] || null;
  const nextAction = firstLead ? `
    <section class="card dv-card">
      <p class="dv-kicker">Sua próxima ação</p>
      <h3 class="font-display" style="margin:0 0 4px;font-size:19px">Gere a abordagem do primeiro lead</h3>
      <p class="dv-progress">Primeiro da lista: <b style="color:#F5F5F0">${esc(firstLead.name)}</b> · ${esc(firstLead.segment)} — ${esc(firstLead.city)}/${esc(firstLead.state)}</p>
      <button type="button" class="btn btn-green" id="lead-next-approach" style="width:auto">Gerar abordagem</button>
    </section>` : "";
  root().innerHTML = `
    ${notice ? `<section class="card" style="border-color:var(--warn)"><p style="margin:0">${esc(notice)}</p></section>` : ""}
    ${nextAction}
    <section class="card sr-leads-filter">
      <label for="lead-q">Buscar por nome, endereço ou segmento</label>
      <input type="text" id="lead-q" maxlength="120" placeholder="Ex.: desentupidora">
      <div class="grid2">
        <div><label for="lead-city">Cidade</label>
          <select id="lead-city"><option value="">Todas</option>${cities.map((c) => `<option value="${esc(c.city)}|${esc(c.state)}">${esc(c.city)} (${esc(c.state)})</option>`).join("")}</select></div>
        <div><label for="lead-seg">Segmento</label>
          <select id="lead-seg"><option value="">Todos</option>${segments.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("")}</select></div>
        <div><label for="lead-site">Situação do site</label>
          <select id="lead-site"><option value="">Todas</option><option>sem site</option><option>site fraco</option><option>site próprio</option></select></div>
        <div><label for="lead-status">Status</label>
          <select id="lead-status"><option value="">Todos</option>${Object.entries(STATUS_LABELS).map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></div>
        <div><label for="lead-order">Ordenar</label>
          <select id="lead-order"><option value="recentes">Mais recentes</option><option value="prioridade">Maior prioridade</option><option value="nome">Nome (A a Z)</option></select></div>
      </div>
      <label class="check-row"><input type="checkbox" id="lead-phone"> <span>Só com telefone</span></label>
      <label class="check-row"><input type="checkbox" id="lead-fav"> <span>Só favoritos</span></label>
      <label class="check-row"><input type="checkbox" id="lead-mine"> <span>Só as que eu importei</span></label>
    </section>
    <p id="lead-count" style="font-weight:700;margin:14px 0 2px"></p>
    <p id="lead-last" class="small muted" style="margin:0 0 10px"></p>
    <div id="lead-list"></div>
    <button type="button" class="btn btn-ghost" id="lead-more" style="width:100%;margin-top:12px" hidden>Carregar mais</button>`;
  // Empresas carregadas até agora (todas as páginas buscadas). O total e
  // a quantidade de páginas vêm do servidor, com os filtros aplicados.
  let loaded = firstPage;
  let total = first?.total ?? firstPage.length;
  let pages = first?.pages ?? 1;
  let page = 1;
  let lastSearchCount = first?.lastSearchCount ?? 0;
  let shownList = loaded;
  let fetchSeq = 0;
  // Se a primeira carga falhou, a tela mostra erro (não "nenhum lead"):
  // lista vazia de verdade e erro de rede não podem parecer a mesma coisa.
  let loadError = first === null;
  function renderList() {
    shownList = loaded;
    $("#lead-count").textContent = `${total} empresa(s)`;
    // Contador da última busca (no máximo 10 por busca): independe dos
    // filtros acima, é o total revelado na busca mais recente.
    $("#lead-last").textContent = lastSearchCount > 0 ? `Última busca: ${lastSearchCount} de 10 resultados` : "";
    $("#lead-list").innerHTML = loadError && loaded.length === 0
      ? `<section class="card"><p style="margin:0">Não foi possível carregar os leads. Tente de novo.</p></section>`
      : loaded.length
        ? loaded.map(companyCard).join("")
        : `<section class="card"><p style="margin:0">${onlyDiscovered ? "Você ainda não encontrou nenhum lead. Vá em Buscar leads e revele suas primeiras empresas." : "Nenhuma empresa com esses filtros."}</p></section>`;
    const more = $("#lead-more");
    if (more) more.hidden = page >= pages;
    bindCompanyCards(loaded, () => leadsScreen({ onlyDiscovered, title }));
  }
  async function apply(append = false) {
    if (!append) page = 1;
    const seq = ++fetchSeq;
    const params = new URLSearchParams();
    if (onlyDiscovered) params.set("onlyDiscovered", "1");
    // A cidade da busca mais recente fica em primeiro, qualquer que seja a
    // ordenação escolhida (pedido do João); a ordenação vale dentro disso.
    params.set("pin", "1");
    params.set("sort", $("#lead-order").value);
    params.set("page", String(page));
    const q = $("#lead-q").value.trim();
    const [city, state] = $("#lead-city").value ? $("#lead-city").value.split("|") : ["", ""];
    if (q) params.set("query", q);
    if (city) { params.set("city", city); params.set("state", state); }
    if ($("#lead-seg").value) params.set("segment", $("#lead-seg").value);
    if ($("#lead-site").value) params.set("siteStatus", $("#lead-site").value);
    if ($("#lead-status").value) params.set("status", $("#lead-status").value);
    if ($("#lead-phone").checked) params.set("onlyWithPhone", "1");
    if ($("#lead-fav").checked) params.set("onlyFavorites", "1");
    if ($("#lead-mine").checked) params.set("onlyMine", "1");
    const data = await api(`/api/companies?${params.toString()}`).catch(() => null);
    // Resposta velha (o usuário já mudou o filtro de novo): ignora. Erro
    // de rede com a lista vazia: mostra o erro, não "nenhum lead".
    if (seq !== fetchSeq) return;
    if (!data) {
      if (loaded.length === 0) { loadError = true; renderList(); }
      return;
    }
    loadError = false;
    lastSearchAt = data.lastSearchAt ?? lastSearchAt;
    markLastSearch(data.companies);
    loaded = append ? [...loaded, ...data.companies] : data.companies;
    total = data.total;
    pages = data.pages;
    lastSearchCount = data.lastSearchCount ?? 0;
    renderList();
  }
  // Busca por texto espera a pessoa parar de digitar (300 ms) para não
  // disparar uma requisição por letra; os outros filtros buscam na hora.
  let qTimer = null;
  $("#lead-q").addEventListener("input", () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => apply(false), 300);
  });
  ["lead-city", "lead-seg", "lead-site", "lead-status", "lead-order", "lead-phone", "lead-fav", "lead-mine"].forEach((id) => {
    $(`#${id}`).addEventListener("change", () => apply(false));
  });
  $("#lead-more").addEventListener("click", () => {
    page += 1;
    apply(true);
  });
  renderList();
  const nextBtn = $("#lead-next-approach");
  if (nextBtn) nextBtn.addEventListener("click", () => {
    const c = shownList[0] || loaded[0];
    if (c) openApproach(c);
  });
}

function screenLeads() { return leadsScreen({ onlyDiscovered: true, title: "Meus leads" }); }

// ---------- Meu CRM (pipeline em kanban) ----------
// 6 etapas fixas (sem "Configurar etapas" e sem vários CRMs): Novo lead,
// Qualificado, Primeiro contato, Respondeu, Fechado, Perdido. "Interessado"
// continua existindo como status e aparece na coluna Respondeu, com o selo
// exato preservado. A mudança de etapa é só pelo painel de detalhe: sem
// drag-and-drop nesta versão.
const CRM_STAGES = [
  { id: "novo", label: "Novo lead", statuses: ["nao_contatado"] },
  { id: "qualificado", label: "Qualificado", statuses: ["qualificado"] },
  { id: "contato", label: "Primeiro contato", statuses: ["contatado"] },
  { id: "respondeu", label: "Respondeu", statuses: ["respondeu", "interessado"] },
  { id: "fechado", label: "Fechado", statuses: ["fechado"] },
  { id: "perdido", label: "Perdido", statuses: ["perdido"] },
];
// Ordem dos 7 status no select do painel de detalhe.
const CRM_STATUS_ORDER = ["nao_contatado", "qualificado", "contatado", "respondeu", "interessado", "fechado", "perdido"];

function crmCard(c) {
  // O selo de status só aparece quando ele difere do nome da coluna: o
  // único caso é "Interessado" dentro da coluna Respondeu, e o selo fica
  // com o texto exato. Nas outras colunas o nome da coluna já diz a etapa.
  return `
  <button type="button" class="crm-card" data-crm-open="${c.id}">
    <span class="lead-name">${esc(c.name)}</span>
    <span class="small muted" style="display:block;margin-top:2px">${esc(c.segment)} · ${esc(c.city)}/${esc(c.state)}</span>
    <span style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
      <span class="chip lead-priority"><b>${leadPriority(c)}</b> Prioridade</span>
      ${c.status === "interessado" ? `<span class="chip">${esc(STATUS_LABELS[c.status])}</span>` : ""}
      ${c.favorite ? '<span class="chip green">★ Favorito</span>' : ""}
    </span>
    ${c.nextContact ? `<span class="small" style="display:block;margin-top:6px">Próximo contato: ${esc(new Date(c.nextContact).toLocaleDateString("pt-BR"))}</span>` : ""}
  </button>`;
}

async function screenCrm() {
  // O CRM trabalha com os leads do usuário (revelados ou importados), não
  // com o catálogo inteiro: o servidor devolve no máximo 500 — é o teto
  // do kanban, e o filtro continua instantâneo no cliente.
  const [data, d] = await Promise.all([api("/api/companies?onlyLeads=1&limit=500"), api("/api/dashboard").catch(() => null)]);
  // O CRM mostra os leads revelados e as empresas que o usuário importou:
  // o import não cria linha de lead, então a importada não é "discovered"
  // e não apareceria só com esse filtro — mas ela é lead dele.
  const allLeads = (data.companies || []).filter((c) => c.discovered || !c.isReal);
  // Filtros iguais aos de Meus leads: Cidade e Segmento com a lista
  // COMPLETA do dashboard (os 85 segmentos do catálogo), não só dos leads
  // do usuário; se o dashboard falhar, cai para a lista dos leads.
  const crmCities = (d && Array.isArray(d.cities) && d.cities.length)
    ? d.cities.map((c) => ({ city: c.name, state: c.state }))
    : [...new Map(allLeads.map((c) => [`${c.city}|${c.state}`, c])).values()];
  const crmSegments = (d && Array.isArray(d.segments) && d.segments.length)
    ? d.segments.map((s) => s.name)
    : [...new Set(allLeads.map((c) => c.segment))].sort();
  const sentTotal = d ? d.sentTotal : 0;
  const total = allLeads.length;
  const moved = allLeads.filter((c) => c.status !== "nao_contatado").length;
  const pct = total ? Math.round((moved / total) * 100) : 0;
  root().innerHTML = `
    <p class="muted small" style="margin-top:0">Pipeline comercial${(data.total ?? 0) > allLeads.length ? ` · mostrando ${allLeads.length} de ${data.total} leads (os 500 primeiros)` : ""}</p>
    <section class="card">
      <p class="kicker">Ritmo de vendas</p>
      <div class="stat-cards">
        <div class="stat-card"><div class="stat-label">${IC.users} Leads salvos</div><div class="stat-num">${total}</div></div>
        <div class="stat-card"><div class="stat-label">${IC.mail} Enviados</div><div class="stat-num">${sentTotal}</div></div>
        <div class="stat-card"><div class="stat-label">${IC.check} Saíram de Novo lead</div><div class="stat-num">${pct}%</div></div>
      </div>
      <div class="dv-bar"><span style="width:${pct}%"></span></div>
      <p class="dv-usage-sub" style="margin-top:8px">${moved} de ${total} ${total === 1 ? "lead já saiu" : "leads já saíram"} da etapa Novo lead.</p>
    </section>
    <section class="card">
      <div class="row" style="align-items:flex-end">
        <div style="flex:1;min-width:200px">
          <label for="crm-q">Buscar lead</label>
          <input type="text" id="crm-q" maxlength="120" placeholder="Nome, segmento ou cidade" value="${esc(crmQuery)}">
        </div>
        <button type="button" class="btn btn-green small" id="crm-add" style="flex:none">Adicionar lead</button>
      </div>
      <div class="grid2" style="margin-top:12px">
        <div><label for="crm-city">Cidade</label>
          <select id="crm-city"><option value="">Todas</option>${crmCities.map((c) => `<option value="${esc(c.city)}|${esc(c.state)}">${esc(c.city)} (${esc(c.state)})</option>`).join("")}</select></div>
        <div><label for="crm-seg">Segmento</label>
          <select id="crm-seg"><option value="">Todos</option>${crmSegments.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("")}</select></div>
        <div><label for="crm-site">Situação do site</label>
          <select id="crm-site"><option value="">Todas</option><option>sem site</option><option>site fraco</option><option>site próprio</option></select></div>
        <div><label for="crm-f-status">Status</label>
          <select id="crm-f-status"><option value="">Todos</option>${CRM_STATUS_ORDER.map((v) => `<option value="${v}">${esc(STATUS_LABELS[v])}</option>`).join("")}</select></div>
        <div><label for="crm-order">Ordenar</label>
          <select id="crm-order"><option value="recentes">Mais recentes</option><option value="prioridade">Maior prioridade</option><option value="nome">Nome (A a Z)</option></select></div>
      </div>
      <div class="chips" style="margin-top:12px">
        <button type="button" class="chip-btn ${crmView === "pipeline" ? "on" : ""}" data-crm-view="pipeline" aria-pressed="${crmView === "pipeline"}">Pipeline</button>
        <button type="button" class="chip-btn ${crmView === "list" ? "on" : ""}" data-crm-view="list" aria-pressed="${crmView === "list"}">Lista</button>
      </div>
    </section>
    <div id="crm-body"></div>`;
  function filtered() {
    const q = crmQuery.trim().toLowerCase();
    const [city, state] = $("#crm-city").value ? $("#crm-city").value.split("|") : ["", ""];
    const seg = $("#crm-seg").value;
    const site = $("#crm-site").value;
    const st = $("#crm-f-status").value;
    const order = $("#crm-order").value;
    let list = allLeads;
    if (q) list = list.filter((c) =>
      c.name.toLowerCase().includes(q) || (c.segment || "").toLowerCase().includes(q) || c.city.toLowerCase().includes(q));
    if (city) list = list.filter((c) => c.city === city && c.state === state);
    if (seg) list = list.filter((c) => c.segment === seg);
    if (site) list = list.filter((c) => c.siteStatus === site);
    if (st) list = list.filter((c) => c.status === st);
    // Ordenação igual à de Meus leads (a cidade da última busca não é
    // pinada aqui: no kanban cada coluna já separa por etapa).
    return [...list].sort((a, b) => {
      if (order === "nome") return a.name.localeCompare(b.name);
      if (order === "prioridade") {
        const byPriority = leadPriority(b) - leadPriority(a);
        if (byPriority !== 0) return byPriority;
      }
      const byDate = (b.updatedAt ?? b.discoveredAt ?? "").localeCompare(a.updatedAt ?? a.discoveredAt ?? "");
      if (byDate !== 0) return byDate;
      return a.name.localeCompare(b.name);
    });
  }
  function renderBoard() {
    const list = filtered();
    const body = $("#crm-body");
    if (!list.length) {
      body.innerHTML = `<section class="card"><p style="margin:0">${total === 0 ? "Você ainda não tem leads no CRM. Busque empresas ou adicione um lead." : "Nenhum lead com essa busca."}</p></section>`;
      return;
    }
    if (crmView === "list") {
      body.innerHTML = list.map((c) => `
        <button type="button" class="crm-row" data-crm-open="${c.id}">
          <span class="crm-row-main"><b>${esc(c.name)}</b><span class="small muted">${esc(c.segment)} · ${esc(c.city)}/${esc(c.state)}</span></span>
          <span class="chip">${esc(STATUS_LABELS[c.status] || c.status)}</span>
          ${c.nextContact ? `<span class="small">Próximo contato: ${esc(new Date(c.nextContact).toLocaleDateString("pt-BR"))}</span>` : ""}
        </button>`).join("");
    } else {
      body.innerHTML = `<div class="crm-board">${CRM_STAGES.map((st) => {
        const cards = list.filter((c) => st.statuses.includes(c.status));
        return `<section class="crm-col"><h3 class="font-display">${esc(st.label)}</h3><p class="small muted" style="margin:0 0 4px">${cards.length} ${cards.length === 1 ? "lead" : "leads"}</p>${cards.map(crmCard).join("")}</section>`;
      }).join("")}</div>`;
    }
    body.querySelectorAll("[data-crm-open]").forEach((b) =>
      b.addEventListener("click", () => openCrmDetail(allLeads.find((c) => c.id === Number(b.getAttribute("data-crm-open"))), () => screenCrm())));
  }
  $("#crm-q").addEventListener("input", (e) => { crmQuery = e.target.value; renderBoard(); });
  ["crm-city", "crm-seg", "crm-site", "crm-f-status", "crm-order"].forEach((id) => {
    $(`#${id}`).addEventListener("input", renderBoard);
    $(`#${id}`).addEventListener("change", renderBoard);
  });
  root().querySelectorAll("[data-crm-view]").forEach((b) =>
    b.addEventListener("click", () => {
      crmView = b.getAttribute("data-crm-view");
      root().querySelectorAll("[data-crm-view]").forEach((x) => {
        const on = x.getAttribute("data-crm-view") === crmView;
        x.classList.toggle("on", on);
        x.setAttribute("aria-pressed", String(on));
      });
      renderBoard();
    }));
  $("#crm-add").addEventListener("click", () => openCrmAddLead(() => screenCrm()));
  renderBoard();
}

// Modal "Adicionar lead": nome, segmento, cidade, estado e telefone
// opcional. Usa o POST /api/import no formato dele; a empresa importada
// fica só na conta do usuário e já aparece no CRM.
function openCrmAddLead(refresh) {
  openModal(`
    <h2 class="font-display" style="margin-top:0">Adicionar lead</h2>
    <p class="small muted">A empresa entra no seu CRM e fica só na sua conta.</p>
    <label for="crm-new-name">Nome da empresa</label>
    <input type="text" id="crm-new-name" maxlength="160" placeholder="Ex.: Padaria do Zé">
    <label for="crm-new-segment">Segmento</label>
    <input type="text" id="crm-new-segment" maxlength="80" placeholder="Ex.: Padaria">
    <div class="grid2">
      <div><label for="crm-new-city">Cidade</label><input type="text" id="crm-new-city" maxlength="80" placeholder="Ex.: Belo Horizonte"></div>
      <div><label for="crm-new-state">Estado (UF)</label><input type="text" id="crm-new-state" maxlength="2" placeholder="MG"></div>
    </div>
    <label for="crm-new-phone">Telefone (opcional)</label>
    <input type="tel" id="crm-new-phone" placeholder="31 99999-9999">
    <p id="crm-new-error" class="error" role="alert" hidden></p>
    <div class="row">
      <button type="button" class="btn btn-ghost" data-close>Cancelar</button>
      <button type="button" class="btn btn-green" id="crm-new-save">Adicionar</button>
    </div>
  `);
  $("#crm-new-save").addEventListener("click", async () => {
    const errEl = $("#crm-new-error");
    const name = $("#crm-new-name").value.trim();
    if (!name) { errEl.textContent = "Escreva o nome da empresa."; errEl.hidden = false; return; }
    try {
      await post("/api/import", { rows: [{
        name,
        segment: $("#crm-new-segment").value.trim(),
        city: $("#crm-new-city").value.trim(),
        state: $("#crm-new-state").value.trim().toUpperCase(),
        phone: $("#crm-new-phone").value.trim(),
      }] });
      closeModal();
      toast("Lead adicionado ao CRM.");
      if (refresh) refresh();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

// Painel de detalhe do lead: modal lateral no PC, modal comum no celular.
// REVERSÃO TEMPORÁRIA (2026-12-12): o servidor devolve o número também no
// teste grátis, então o painel mostra o telefone e o botão de chamar; o
// cadeado só aparece quando a empresa não tem telefone de verdade.
async function openCrmDetail(company, refresh) {
  if (!company) return;
  const phoneBlock = company.phoneKind === "mobile"
    ? company.phone
      ? `<p class="small" style="margin:6px 0">Telefone: <b>${esc(fmtPhone(company.phone))}</b> · <span class="muted">celular (provável WhatsApp)</span></p><button type="button" class="btn btn-wa" id="crm-wa">Chamar no WhatsApp</button>`
      : `<button type="button" class="btn btn-ghost" id="crm-lock-phone">Ver número — só no plano pago</button>`
    : company.phoneKind === "landline"
      ? company.phone
        ? `<p class="small" style="margin:6px 0">Telefone fixo — sem WhatsApp · <a href="tel:+${esc(String(company.phone).replace(/\D/g, ""))}">Ligar ${esc(fmtPhone(company.phone))}</a></p>`
        : `<p class="small" style="margin:6px 0">Telefone fixo — sem WhatsApp.</p>`
      : `<p class="small muted" style="margin:6px 0">Sem telefone cadastrado.</p>`;
  const siteBlock = (() => {
    const w = typeof company.website === "string" ? company.website.trim() : "";
    if (/^https?:\/\//i.test(w)) return `<p class="small" style="margin:2px 0">Site atual: <a href="${esc(w)}" target="_blank" rel="noopener">${esc(w)}</a></p>`;
    if (company.siteStatus === "sem site") return `<p class="small" style="margin:2px 0">Site atual: sem site</p>`;
    return "";
  })();
  openModal(`
    <h2 class="font-display" style="margin-top:0">${esc(company.name)}</h2>
    <p class="small muted" style="margin:4px 0">${esc(company.segment)} · ${esc(company.city)}/${esc(company.state)}</p>
    <p class="small" style="margin:2px 0">${esc(company.address)}</p>
    ${siteBlock}
    <div style="margin:8px 0">${phoneBlock}</div>
    <p style="margin:10px 0 4px"><span class="chip lead-priority"><b>${leadPriority(company)}</b> Prioridade</span> <span class="chip">${esc(STATUS_LABELS[company.status] || company.status)}</span>${company.favorite ? ' <span class="chip green">★ Favorito</span>' : ""}</p>
    <label for="crm-status">Etapa do pipeline</label>
    <select id="crm-status">
      ${CRM_STATUS_ORDER.map((v) => `<option value="${v}" ${company.status === v ? "selected" : ""}>${esc(STATUS_LABELS[v])}</option>`).join("")}
    </select>
    <label for="crm-notes">Observação</label>
    <textarea id="crm-notes" rows="3" maxlength="1000" placeholder="Ex.: pediu retorno na sexta">${esc(company.notes)}</textarea>
    <label for="crm-next">Próximo contato</label>
    <input type="date" id="crm-next" value="${company.nextContact ? esc(company.nextContact.slice(0, 10)) : ""}">
    <div class="row">
      <button type="button" class="btn btn-navy small" id="crm-save">Salvar</button>
      <button type="button" class="btn btn-ghost small" id="crm-fav">${company.favorite ? "Tirar dos favoritos" : "Marcar favorito"}</button>
    </div>
    <div class="row" style="margin-top:8px">
      <button type="button" class="btn btn-wa small" id="crm-approach">Gerar abordagem</button>
      <button type="button" class="btn btn-green small" id="crm-sale">Registrar venda</button>
    </div>
    <div class="row" style="margin-top:8px">
      <button type="button" class="btn btn-danger small" id="crm-del">Excluir lead</button>
    </div>
    <h3 class="font-display" style="margin:18px 0 8px;font-size:17px">Atividades</h3>
    <div id="crm-activities"><p class="small muted">Carregando...</p></div>
    <div class="row" style="margin-top:14px"><button type="button" class="btn btn-ghost" data-close>Fechar</button></div>
  `, "crm-side");
  $("#modal-root .modal-back").classList.add("crm-side-back");
  const waBtn = $("#crm-wa");
  if (waBtn) waBtn.addEventListener("click", () => openWhats(company));
  const lockBtn = $("#crm-lock-phone");
  if (lockBtn) lockBtn.addEventListener("click", () => openSendBlockedModal("phone"));
  // A etapa muda na hora: o select salva sozinho e o quadro atrás do
  // painel já se atualiza (o painel continua aberto).
  $("#crm-status").addEventListener("change", async (e) => {
    try {
      await post(`/api/leads/${company.id}`, { status: e.target.value });
      company.status = e.target.value;
      toast("Status atualizado.");
      if (refresh) refresh();
      loadActivities();
    } catch (err) { toast(err.message); e.target.value = company.status; }
  });
  // Observação e próximo contato salvam juntos. Meio-dia local: evita a
  // data virar o dia anterior por fuso horário (igual ao modal de venda).
  $("#crm-save").addEventListener("click", async () => {
    const dateStr = $("#crm-next").value;
    const nextContact = dateStr ? new Date(`${dateStr}T12:00:00`).getTime() : null;
    try {
      await post(`/api/leads/${company.id}`, { notes: $("#crm-notes").value, nextContact });
      company.notes = $("#crm-notes").value;
      company.nextContact = nextContact ? new Date(nextContact).toISOString() : null;
      toast("Lead atualizado.");
      if (refresh) refresh();
    } catch (err) { toast(err.message); }
  });
  $("#crm-fav").addEventListener("click", async () => {
    try {
      await post(`/api/leads/${company.id}`, { favorite: !company.favorite });
      company.favorite = !company.favorite;
      $("#crm-fav").textContent = company.favorite ? "Tirar dos favoritos" : "Marcar favorito";
      if (refresh) refresh();
    } catch (err) { toast(err.message); }
  });
  $("#crm-approach").addEventListener("click", () => { closeModal(); openApproach(company); });
  $("#crm-sale").addEventListener("click", () => { closeModal(); openSaleModal({ companyId: company.id, companyName: company.name }); });
  const delBtn = $("#crm-del");
  delBtn.addEventListener("click", async () => {
    if (delBtn.dataset.confirm2 !== "1") { delBtn.dataset.confirm2 = "1"; delBtn.textContent = "Tem certeza? Toque de novo para excluir"; return; }
    try {
      await api(`/api/leads/${company.id}`, { method: "DELETE" });
      closeModal();
      toast("Lead excluído.");
      if (refresh) refresh();
    } catch (err) { toast(err.message); }
  });
  async function loadActivities() {
    const box = $("#crm-activities");
    if (!box) return;
    try {
      const data = await api(`/api/leads/${company.id}/activity`);
      box.innerHTML = data.activities.length
        ? data.activities.map((a) => `<p class="small" style="margin:6px 0"><b>${esc(a.text)}</b> · <span class="muted">${esc(fmtDate(a.at))}</span></p>`).join("")
        : `<p class="small muted">Nenhuma atividade ainda.</p>`;
    } catch {
      box.innerHTML = `<p class="small muted">Não foi possível carregar as atividades.</p>`;
    }
  }
  loadActivities();
}

// Conversas de verdade: só os leads que o usuário encontrou e que já estão
// em andamento (contatado, respondeu, interessado ou fechado), com o último
// envio de cada um. Não é o catálogo inteiro: empresa sem contato não é
// conversa.
const CONVERSATION_STATUSES = ["contatado", "respondeu", "interessado", "fechado"];

async function screenConversations() {
  const [companiesData, historyData] = await Promise.all([api("/api/companies?onlyDiscovered=1&limit=500"), api("/api/history")]);
  const lastByCompany = new Map();
  for (const h of historyData.entries) {
    if (h.companyId && !lastByCompany.has(h.companyId)) lastByCompany.set(h.companyId, h);
  }
  // Só é conversa quem tem envio de verdade no Histórico: marcar
  // "Contatado" à mão, sem enviar nada, não cria conversa nem conta como
  // enviado (o Histórico já faz certo; o Início também conta só o send_log).
  const base = companiesData.companies.filter((c) => c.discovered && CONVERSATION_STATUSES.includes(c.status) && lastByCompany.has(c.id));
  root().innerHTML = `
    <p class="muted small" style="margin-top:0">O que foi enviado para cada lead e o que ele respondeu.</p>
    <section class="card">
      <label for="conv-q">Buscar conversa</label>
      <input type="text" id="conv-q" maxlength="120" placeholder="Buscar por nome, cidade ou segmento">
      <div class="grid2">
        <div><label for="conv-status">Status</label>
          <select id="conv-status"><option value="">Todos os status</option>${CONVERSATION_STATUSES.map((v) => `<option value="${v}">${esc(STATUS_LABELS[v])}</option>`).join("")}</select></div>
        <div><label for="conv-order">Ordenar</label>
          <select id="conv-order"><option value="recentes">Mais recentes</option><option value="antigas">Mais antigas</option><option value="nome">Nome (A a Z)</option></select></div>
      </div>
    </section>
    <p id="conv-count" style="font-weight:700;margin:14px 0 10px"></p>
    <div id="conv-list"></div>`;
  function apply() {
    const q = $("#conv-q").value.trim().toLowerCase();
    const st = $("#conv-status").value;
    const order = $("#conv-order").value;
    let list = base;
    if (q) list = list.filter((c) => c.name.toLowerCase().includes(q) || c.city.toLowerCase().includes(q) || c.segment.toLowerCase().includes(q));
    if (st) list = list.filter((c) => c.status === st);
    list = [...list].sort((a, b) => {
      if (order === "nome") return a.name.localeCompare(b.name);
      const da = lastByCompany.get(a.id)?.createdAt ?? "";
      const db = lastByCompany.get(b.id)?.createdAt ?? "";
      return order === "antigas" ? da.localeCompare(db) : db.localeCompare(da);
    });
    $("#conv-count").textContent = `${list.length} conversa${list.length === 1 ? "" : "s"}`;
    $("#conv-list").innerHTML = list.length ? list.map((c) => {
      const last = lastByCompany.get(c.id);
      const wa = c.phoneKind === "mobile"
        ? c.phone
          ? `<button type="button" class="btn btn-wa" data-wa="${c.id}" style="width:100%;margin-top:10px">Continuar no WhatsApp</button>`
          : `<button type="button" class="btn btn-ghost" data-lock-phone="${c.id}" style="width:100%;margin-top:10px">Ver número — só no plano pago</button>`
        : c.phoneKind === "landline"
          ? c.phone
            ? `<p class="small" style="margin:10px 0 0">Telefone fixo — sem WhatsApp. <a href="tel:+${esc(String(c.phone).replace(/\D/g, ""))}">Ligar ${esc(fmtPhone(c.phone))}</a></p>`
            : `<p class="small" style="margin:10px 0 0">Telefone fixo — sem WhatsApp.</p>`
          : "";
      return `
      <article class="card">
        <div class="lead-head">
          <p class="lead-name">${esc(c.name)}</p>
          <span class="chip green">${esc(STATUS_LABELS[c.status] || c.status)}</span>
        </div>
        <p class="small muted" style="margin:4px 0">${esc(c.city)}/${esc(c.state)}${c.phone ? ` · ${esc(fmtPhone(c.phone))}` : ""}${last ? ` · último envio ${esc(new Date(last.createdAt).toLocaleDateString("pt-BR"))}` : ""}</p>
        ${last ? `<p class="small" style="white-space:pre-wrap;margin:6px 0 0"><span style="font-weight:700">Você enviou: </span>${esc(last.message)}</p>` : ""}
        <p class="small muted" style="margin:8px 0 0">${c.status === "respondeu" || c.status === "interessado" || c.status === "fechado" ? "O lead respondeu. Continue a conversa no WhatsApp dele." : "Mensagem enviada, aguardando resposta do lead."}</p>
        ${wa}
      </article>`;
    }).join("") : `<section class="card"><p style="margin:0">Nenhuma conversa ainda. Quando você chamar um lead no WhatsApp, a conversa aparece aqui.</p></section>`;
    root().querySelectorAll("#conv-list [data-wa]").forEach((b) =>
      b.addEventListener("click", () => openWhats(base.find((c) => c.id === Number(b.getAttribute("data-wa"))))),
    );
    root().querySelectorAll("#conv-list [data-lock-phone]").forEach((b) =>
      b.addEventListener("click", () => openSendBlockedModal("phone")),
    );
  }
  ["conv-q", "conv-status", "conv-order"].forEach((id) => {
    $(`#${id}`).addEventListener("input", apply);
    $(`#${id}`).addEventListener("change", apply);
  });
  apply();
}

async function screenHistory() {
  const data = await api("/api/history");
  root().innerHTML = data.entries.length
    ? data.entries.map((e) => `
      <article class="card">
        <p class="lead-name">${esc(e.companyName)}</p>
        <p class="small muted" style="margin:4px 0">${e.phone ? `${esc(fmtPhone(e.phone))} · ` : ""}${esc(fmtDate(e.createdAt))}</p>
        <p class="small" style="white-space:pre-wrap;margin:6px 0 0">${esc(e.message)}</p>
      </article>`).join("")
    : `<section class="card"><p style="margin:0">Nenhum envio ainda. Quando você chamar uma empresa no WhatsApp, o envio aparece aqui.</p></section>`;
}

async function screenTemplates() {
  const data = await api("/api/templates");
  root().innerHTML = `
    <p class="muted small" style="margin-top:0">Use {empresa}, {ramo} e {cidade}: eles viram os dados reais do lead na hora de enviar. Textos escritos como pessoa de verdade, sem cara de robô.</p>
    <div id="tpl-list">
      ${data.templates.map((t) => `
        <article class="card">
          <h3 class="font-display" style="margin-bottom:6px">${esc(t.title)}</h3>
          <p class="small" style="white-space:pre-wrap;margin:0">${esc(t.body)}</p>
          <div class="row" style="margin-top:10px">
            <button type="button" class="btn btn-navy small" data-copy="${t.id}">Copiar</button>
            <button type="button" class="btn btn-ghost small" data-edit="${t.id}">Editar</button>
            <button type="button" class="btn btn-danger small" data-del="${t.id}">Apagar</button>
          </div>
        </article>`).join("")}
    </div>
    <section class="card">
      <h3 class="font-display">Novo modelo</h3>
      <form id="tpl-form">
        <label for="tpl-title">Título</label>
        <input type="text" id="tpl-title" maxlength="80" placeholder="Ex.: Primeiro contato">
        <label for="tpl-body">Texto da mensagem</label>
        <textarea id="tpl-body" rows="5" maxlength="2000" placeholder="Olá, tudo bem? Vi a {empresa}..."></textarea>
        <p id="tpl-error" class="error" role="alert" hidden></p>
        <button type="submit" class="btn btn-green">Salvar modelo</button>
      </form>
    </section>`;
  const byId = new Map(data.templates.map((t) => [t.id, t]));
  root().querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const t = byId.get(Number(b.getAttribute("data-copy")));
      try { await navigator.clipboard.writeText(t.body); toast("Modelo copiado."); }
      catch { toast("Não foi possível copiar automaticamente."); }
    }),
  );
  root().querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      const t = byId.get(Number(b.getAttribute("data-edit")));
      $("#tpl-title").value = t.title;
      $("#tpl-body").value = t.body;
      $("#tpl-form").dataset.editId = String(t.id);
      $("#tpl-title").focus();
    }),
  );
  root().querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/templates/${b.getAttribute("data-del")}/delete`); screenTemplates(); }
      catch (e) { toast(e.message); }
    }),
  );
  $("#tpl-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#tpl-error");
    try {
      const id = e.target.dataset.editId ? Number(e.target.dataset.editId) : undefined;
      await post("/api/templates", { id, title: $("#tpl-title").value, body: $("#tpl-body").value });
      toast("Modelo salvo.");
      screenTemplates();
    } catch (e2) { errEl.textContent = e2.message; errEl.hidden = false; }
  });
}


async function screenPrompts() {
  // Vitrine para todo mundo, uso só para quem pagou: o servidor devolve os
  // 13 prompts com o texto para plano pago ativo ou admin, e sem o texto
  // para o teste grátis. Quem não pagou vê os cartões e as prévias, mas os
  // botões de usar ficam bloqueados com cadeado.
  let d;
  try {
    d = await api("/api/prompts");
  } catch (e) {
    if (e.status === 403) {
      // Servidor antigo: tela de bloqueio de antes.
      root().innerHTML = `
        <section class="card" style="text-align:center;padding:28px 20px">
          <span class="menu-badge lock-badge">PRO</span>
          <h2 class="font-display" style="margin:14px 0 8px">Prompts de sites é só para quem tem um plano pago</h2>
          <p class="small muted" style="margin:0 0 16px">Os 13 prompts prontos para criar o site do cliente na IA, com a prévia de cada site, são um recurso do plano pago. Libere um plano e use todos eles.</p>
          <button type="button" class="btn btn-green" id="prompts-plans">Ver planos</button>
        </section>`;
      $("#prompts-plans").addEventListener("click", openPix);
      return;
    }
    throw e;
  }
  const prompts = d.prompts;
  const canUse = d.canUse === true;
  function lockedPrompt() {
    const errEl = $("#prompt-copy-error");
    errEl.textContent = "Esse prompt é só para quem tem um plano pago.";
    errEl.hidden = false;
    openPix();
  }
  root().innerHTML = `
    <p class="muted small" style="margin-top:0">Use estes prompts no ChatGPT, no Gemini ou no Copilot para criar sites profissionais para os seus clientes. Copie o prompt e cole na IA.</p>
    ${canUse ? "" : `
    <section class="card prompts-upgrade">
      <span class="menu-badge lock-badge">PRO</span>
      <p style="margin:12px 0"><b>Para usar os prompts, libere um plano</b><br><span class="small muted">Você pode ver os 13 prompts e as prévias, mas o texto completo e a cópia são só para quem tem o plano pago.</span></p>
      <button type="button" class="btn btn-green" id="prompts-plans">Ver planos</button>
    </section>`}
    <p class="small" id="prompt-copy-error" style="color:#b91c1c;font-weight:700" hidden></p>
    <div class="prompts-grid">
    ${prompts.map((p, i) => {
      const locked = !canUse || !p.body;
      return `
      <article class="card">
        <img src="${p.preview}" alt="Prévia da página criada pelo prompt ${esc(p.title)}" class="prompt-preview" data-preview="${i}" loading="lazy">
        <h3 class="font-display" style="margin:12px 0 6px">${esc(p.title)}</h3>
        <p class="small muted" style="margin:0">${esc(p.description)}</p>
        ${locked ? "" : `<pre class="prompt-body" data-body="${i}" hidden>${esc(p.body)}</pre>`}
        <div class="row" style="margin-top:10px">
          <button type="button" class="btn ${locked ? "btn-locked" : "btn-ghost"} small" data-view="${i}">${locked ? IC.lock : ""}Ver texto</button>
          <button type="button" class="btn ${locked ? "btn-locked" : "btn-green"} small" data-copy="${i}">${locked ? IC.lock : ""}Copiar prompt</button>
        </div>
      </article>`;
    }).join("")}
    </div>`;
  const plansBtn = $("#prompts-plans");
  if (plansBtn) plansBtn.addEventListener("click", openPix);
  root().querySelectorAll("[data-preview]").forEach((img) => img.addEventListener("error", () => {
    const fb = document.createElement("div");
    fb.className = "prompt-preview-fallback";
    fb.textContent = "A prévia deste prompt não carregou neste aparelho. O texto do prompt está logo abaixo.";
    img.replaceWith(fb);
  }));
  root().querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => {
    const i = Number(b.getAttribute("data-view"));
    if (!canUse || !prompts[i].body) { lockedPrompt(); return; }
    const pre = root().querySelector('[data-body="' + i + '"]');
    const open = pre.hidden;
    pre.hidden = !open;
    b.textContent = open ? "Ocultar texto" : "Ver texto";
  }));
  root().querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
    const i = Number(b.getAttribute("data-copy"));
    if (!canUse || !prompts[i].body) { lockedPrompt(); return; }
    const errEl = $("#prompt-copy-error");
    try {
      await navigator.clipboard.writeText(prompts[i].body);
      errEl.hidden = true;
      b.textContent = "Copiado!";
      setTimeout(() => { b.textContent = "Copiar prompt"; }, 2000);
      toast("Prompt copiado.");
    } catch {
      errEl.textContent = "Não foi possível copiar automaticamente. Abra o texto do prompt, selecione tudo e copie manualmente.";
      errEl.hidden = false;
    }
  }));
}
const GUIDE_STEPS = [
  { title: "Busque empresas", text: "Em Buscar, filtre por cidade, segmento e situação do site. Deixe Sem site e Site fraco para focar em quem precisa de um site novo." },
  { title: "Chame no WhatsApp", text: "Toque em Chamar no WhatsApp no cartão da empresa. Abre o WhatsApp real dela com sua mensagem pronta, escrita como pessoa de verdade." },
  { title: "Acompanhe o status", text: "Depois do envio o lead vira Contatado sozinho. Atualize para Respondeu, Interessado ou Fechado conforme a conversa andar, direto no cartão." },
  { title: "Feche e entregue", text: "Quando fechar, use os Prompts de sites para gerar o site do cliente e marque o lead como Fechado." },
];

async function screenGuide() {
  const key = `webhunter-guide-${user.id}`;
  let done = [];
  try { done = JSON.parse(localStorage.getItem(key) || "[]"); } catch { done = []; }
  root().innerHTML = `
    <p class="muted small" style="margin-top:0">O caminho do WebHunter em 4 passos. Marque os que você já fez.</p>
    ${GUIDE_STEPS.map((s, i) => `
      <section class="card">
        <label class="check-row" style="margin:0">
          <input type="checkbox" data-step="${i}" ${done.includes(i) ? "checked" : ""}>
          <span><b>${i + 1}. ${esc(s.title)}</b><br><span class="small">${esc(s.text)}</span></span>
        </label>
      </section>`).join("")}`;
  root().querySelectorAll("[data-step]").forEach((cb) =>
    cb.addEventListener("change", () => {
      const i = Number(cb.getAttribute("data-step"));
      const set = new Set(done);
      if (cb.checked) set.add(i); else set.delete(i);
      done = [...set];
      localStorage.setItem(key, JSON.stringify(done));
    }),
  );
}

async function screenImport() {
  root().innerHTML = `
    <section class="card">
      <h2 class="font-display">Importar planilha (CSV)</h2>
      <p class="small" style="overflow-wrap:anywhere">Colunas aceitas: nome;segmento;endereco;telefone;site;situacao;cidade;uf (a primeira linha pode ser o cabeçalho). As empresas importadas ficam só na sua conta.</p>
      <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
        <label class="btn btn-green small" for="csv-file">Escolher arquivo CSV</label>
        <input type="file" id="csv-file" accept=".csv,text/csv" hidden>
        <span id="csv-name" class="small">Nenhum arquivo escolhido</span>
      </div>
      <p id="import-msg" class="small" role="status"></p>
    </section>`;
  $("#csv-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    const msg = $("#import-msg");
    const nameEl = $("#csv-name");
    if (nameEl) nameEl.textContent = file ? file.name : "Nenhum arquivo escolhido";
    if (!file) return;
    try {
      const text = await file.text();
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      const rows = [];
      for (const [idx, line] of lines.entries()) {
        const parts = line.split(/[;,\t]/).map((p) => p.trim());
        if (idx === 0 && /nome/i.test(parts[0] || "")) continue;
        if (!parts[0]) continue;
        rows.push({
          name: parts[0] || "", segment: parts[1] || "", address: parts[2] || "",
          phone: parts[3] || "", website: parts[4] || "", siteStatus: parts[5] || "sem site",
          city: parts[6] || "", state: parts[7] || "",
        });
      }
      if (rows.length === 0) { msg.textContent = "Nenhuma linha válida no arquivo."; return; }
      const data = await post("/api/import", { rows });
      msg.textContent = `${data.imported} empresa(s) importada(s)${data.skipped ? `, ${data.skipped} ignorada(s) por telefone inválido ou nome vazio` : ""}. Veja em Conversas ou Meus leads.`;
    } catch (e2) {
      msg.textContent = e2.message;
    }
  });
}

async function screenTeam() {
  const data = await api("/api/team");
  root().innerHTML = `
    <div id="team-list">
      ${data.members.length ? data.members.map((m) => `
        <article class="card">
          <p class="lead-name">${esc(m.name)}</p>
          <p class="small muted" style="margin:4px 0">${esc(m.role)}${m.email ? ` · ${esc(m.email)}` : ""}</p>
          <button type="button" class="btn btn-danger small" data-remove="${m.id}">Remover</button>
        </article>`).join("") : `<section class="card"><p style="margin:0">Nenhum membro ainda. Adicione quem trabalha com você.</p></section>`}
    </div>
    <section class="card">
      <h3 class="font-display">Adicionar membro</h3>
      <form id="team-form">
        <label for="team-name">Nome</label>
        <input type="text" id="team-name" maxlength="80" placeholder="Nome da pessoa">
        <label for="team-email">E-mail (opcional)</label>
        <input type="email" id="team-email" maxlength="120" placeholder="pessoa@empresa.com.br">
        <label for="team-role">Função</label>
        <input type="text" id="team-role" maxlength="40" value="Vendedor">
        <p id="team-error" class="error" role="alert" hidden></p>
        <button type="submit" class="btn btn-green">Adicionar</button>
      </form>
    </section>`;
  root().querySelectorAll("[data-remove]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/team/${b.getAttribute("data-remove")}/delete`); screenTeam(); }
      catch (e) { toast(e.message); }
    }),
  );
  $("#team-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#team-error");
    try {
      await post("/api/team", { name: $("#team-name").value, email: $("#team-email").value, role: $("#team-role").value });
      screenTeam();
    } catch (e2) { errEl.textContent = e2.message; errEl.hidden = false; }
  });
}

function maskCpfCnpj(value) {
  const d = String(value).replace(/\D/g, "").slice(0, 14);
  if (d.length <= 11) {
    return d.replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
  }
  return d.replace(/^(\d{2})(\d)/, "$1.$2").replace(/^(\d{2})\.(\d{3})(\d)/, "$1.$2.$3").replace(/\.(\d{3})(\d)/, ".$1/$2").replace(/(\d{4})(\d{1,2})$/, "$1-$2");
}
function maskCelular(value) {
  const d = String(value).replace(/\D/g, "").slice(0, 11);
  if (d.length === 0) return "";
  if (d.length <= 2) return `(${d}`;
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}

const PLAN_PRICES = { start: 10.0, pro: 19.0, ultra: 34.9, mega: 59.9, master: 99.9 };
const MATERIAL_PRICE = 10;
// Taxa de serviço da Cakto no Pix (R$ 0,99 em todos os checkouts, conferida
// ao vivo em 2026-12-07). Só aparece no total exibido aqui: não entra no
// preço do plano no servidor nem na liberação pelo webhook.
const CAKTO_PIX_FEE = 0.99;

// Pagamento pela Cakto: o cliente escolhe o plano aqui e paga no checkout
// da Cakto (o Pix é recebido no nome da Cakto, não no nome pessoal do
// dono). Quando o pagamento é aprovado, a Cakto avisa o WebHunter por
// webhook e o plano libera sozinho em até alguns minutos. O código da
// Kiwify e do Mercado Pago continua no servidor como alternativa desativada
// e não aparece mais nesta tela.
async function openPix() {
  const dash = await api("/api/dashboard");
  let tier = "start";
  let material = false;
  let step = "planos";
  let ckError = "";
  let ckOpened = false;
  let ckKitViaBump = false;
  const benefits = () => [
    `${PLAN_LIMITS[tier]} empresas por mês`,
    "Até 200 envios de WhatsApp por dia",
    "Acompanhamento de quem foi contatado e respondeu",
    "Suporte dentro do app",
  ];
  const total = () => PLAN_PRICES[tier] + (material ? MATERIAL_PRICE : 0) + CAKTO_PIX_FEE;

  function render() {
    const planNameLabel = planName(tier);
    let inner = "";
    if (step === "planos") {
      inner = `
        <h2 class="font-display" style="margin-top:0">Escolha o plano · 30 dias</h2>
        <button type="button" class="plan ${tier === "start" ? "on" : ""}" data-tier="start">
          <b>Start</b> <span class="chip green">Mais barato</span><span class="price">${brl(PLAN_PRICES.start)}</span>
          <span class="small">50 empresas por mês · 200 envios por dia</span>
        </button>
        <button type="button" class="plan ${tier === "pro" ? "on" : ""}" data-tier="pro">
          <b>Pro</b><span class="price">${brl(PLAN_PRICES.pro)}</span>
          <span class="small">150 empresas por mês · 200 envios por dia</span>
        </button>
        <button type="button" class="plan ${tier === "ultra" ? "on" : ""}" data-tier="ultra">
          <b>Ultra</b> <span class="chip green">Recomendado</span><span class="price">${brl(PLAN_PRICES.ultra)}</span>
          <span class="small">400 empresas por mês · 200 envios por dia</span>
        </button>
        <button type="button" class="plan ${tier === "mega" ? "on" : ""}" data-tier="mega">
          <b>Mega</b><span class="price">${brl(PLAN_PRICES.mega)}</span>
          <span class="small">800 empresas por mês · 200 envios por dia</span>
        </button>
        <button type="button" class="plan ${tier === "master" ? "on" : ""}" data-tier="master">
          <b>Master</b><span class="price">${brl(PLAN_PRICES.master)}</span>
          <span class="small">1.200 empresas por mês · 200 envios por dia</span>
        </button>
        <p class="small muted">Todos os planos incluem a aba Prompts de sites, com todos os prompts liberados (na versão do navegador).</p>
        <p class="small muted">Pagamento único por Pix. Nada renova sozinho.</p>
        <div class="material-box">
          <label class="check-row" style="margin:0">
            <input type="checkbox" id="pix-material" ${material ? "checked" : ""}>
            <span><b>Quero também o material Como vender sites com IA por + ${brl(MATERIAL_PRICE)}</b><br>
            <span class="small">O que pedir para a IA, o que falar com o cliente e como colocar o site no ar.</span></span>
          </label>
        </div>
        <p style="font-weight:800;font-size:18px">Total no Pix: ${brl(total())}</p>
        <p class="small muted" style="margin:4px 0 0">Inclui a taxa de serviço de ${brl(CAKTO_PIX_FEE)} da Cakto no Pix.</p>
        <div class="row">
          <button type="button" class="btn btn-ghost" data-close>Fechar</button>
          <button type="button" class="btn btn-green" id="pix-continue">Continuar</button>
        </div>`;
    } else {
      inner = `
        <h2 class="font-display" style="margin-top:0">Pagamento</h2>
        ${dash.leadsRemaining >= 0 ? `<div class="card" style="border-color:#fbbf24"><h3 class="font-display" style="margin:0 0 4px">Teste grátis</h3><p class="small" style="margin:0">Restam ${dash.leadsRemaining} leads com WhatsApp e ${Math.max(0, dash.messagesRemaining ?? 0)} mensagens no teste grátis. Para mandar sem limite, assine um plano.</p></div>` : ""}
        <div class="card" style="margin-top:12px">
          <h3 class="font-display" style="margin:0 0 6px">Plano ${planNameLabel}</h3>
          <ul class="small" style="margin:0;padding-left:18px">${benefits().map((b) => `<li>${esc(b)}</li>`).join("")}</ul>
          <p style="font-weight:800;font-size:18px;margin:10px 0 0">Total no Pix: ${brl(total())}</p>
          <p class="small muted" style="margin:4px 0 0">Inclui a taxa de serviço de ${brl(CAKTO_PIX_FEE)} da Cakto no Pix.</p>
        </div>
        <div class="card" style="margin-top:12px">
          <h3 class="font-display" style="margin:0 0 6px">Pagar com a Cakto</h3>
          <p class="small" style="margin:0">Você paga no checkout seguro da Cakto, por Pix ou cartão. Quem recebe o Pix é a Cakto, e o checkout leva a marca WebHunter. Assim que o pagamento for aprovado, seu plano ${planNameLabel} é liberado sozinho aqui no app, em até alguns minutos, sem você precisar fazer mais nada.</p>
          ${material && ckKitViaBump ? `<p class="small" style="margin:8px 0 0">Na tela da Cakto, marque o material Como vender sites com IA (+ ${brl(MATERIAL_PRICE)}) para incluir na compra.</p>` : ""}
          ${ckError ? `<p class="error" role="alert">${esc(ckError)}</p>` : ""}
          ${ckOpened ? `<p class="ok-msg" role="status">O checkout da Cakto abriu em outra aba. Depois de pagar, volte aqui: seu plano libera sozinho. Se não liberar em alguns minutos, fale com o suporte na tela Ajuda.</p>` : ""}
          <button type="button" class="btn btn-green" id="ck-pay" style="width:100%;margin-top:10px">Pagar ${brl(total())} na Cakto</button>
        </div>
        <div class="card">
          <h3 class="font-display" style="margin:0 0 6px">Garantia de 7 dias</h3>
          <p class="small" style="margin:0">Se não for para você, peça o reembolso em até 7 dias após a compra.</p>
        </div>
        <div class="row" style="margin-top:12px">
          <button type="button" class="btn btn-ghost" id="pix-back">Voltar</button>
        </div>
        <p class="small" style="margin-top:10px">Dúvidas? Fale com o suporte na tela Ajuda, dentro do app.</p>`;
    }
    openModal(`<div>${inner}</div>`);
    bind();
  }

  function bind() {
    document.querySelectorAll("[data-tier]").forEach((b) =>
      b.addEventListener("click", () => {
        tier = b.getAttribute("data-tier");
        ckError = "";
        ckOpened = false;
        ckKitViaBump = false;
        render();
      }),
    );
    const mat = $("#pix-material");
    if (mat) mat.addEventListener("change", () => {
      material = mat.checked;
      ckError = "";
      ckOpened = false;
      ckKitViaBump = false;
      render();
    });
    const cont = $("#pix-continue");
    if (cont) cont.addEventListener("click", () => { step = "pagamento"; render(); });
    const back = $("#pix-back");
    if (back) back.addEventListener("click", () => { step = "planos"; render(); });
    const pay = $("#ck-pay");
    if (pay) pay.addEventListener("click", async () => {
      // Abre a aba em branco no clique (dentro do gesto do usuário, para o
      // navegador não bloquear o popup) e navega para o checkout quando o
      // servidor responder com o link.
      const win = window.open("about:blank", "_blank", "noopener");
      pay.disabled = true;
      try {
        const r = await api(`/api/cakto/checkout?tier=${tier}&material=${material ? "1" : "0"}`);
        ckOpened = true;
        ckError = "";
        ckKitViaBump = r.kitViaOrderBump === true;
        render();
        if (win) win.location.href = r.url;
        else window.location.href = r.url;
      } catch (e) {
        if (win) win.close();
        ckError = e.message;
        render();
      }
    });
  }

  render();
}

async function screenAccount() {
  const [me, settings] = await Promise.all([api("/api/me"), api("/api/settings")]);
  root().innerHTML = `
    <section class="card">
      <h2 class="font-display">Sua conta</h2>
      <p style="margin:4px 0"><b>${esc(me.user.name)}</b></p>
      <p class="small muted" style="margin:2px 0">${esc(me.user.email)}</p>
      <p class="small" style="margin:6px 0">
        <span class="chip ${me.user.plan === "active" ? "green" : "amber"}">${me.user.plan === "active" ? `Plano ${planName(me.user.planTier)} ativo` : "Teste grátis"}</span>
        ${me.user.isAdmin ? '<span class="chip green">Administrador</span>' : ""}
      </p>
      ${me.user.plan === "active" && me.user.planExpiresAt ? `<p class="small muted">Plano válido até ${esc(fmtDate(me.user.planExpiresAt))}. Vencido o prazo, a conta volta ao teste grátis até renovar.</p>` : ""}
      <p class="small muted">Conta criada em ${esc(fmtDate(me.user.createdAt))} · esta sessão vale até ${esc(fmtDate(me.sessionExpiresAt))}</p>
      ${me.user.plan !== "active" ? '<button type="button" class="btn btn-green" id="acc-pix">Liberar acesso completo com Pix</button>' : ""}
    </section>
    <section class="card">
      <h2 class="font-display">Configurações</h2>
      <form id="settings-form">
        <label for="set-business">Nome do seu negócio</label>
        <input type="text" id="set-business" maxlength="80" value="${esc(settings.businessName)}" placeholder="Ex.: Minha Agência">
        <label for="set-email">E-mail de suporte exibido no app</label>
        <input type="email" id="set-email" maxlength="120" value="${esc(settings.supportEmail)}" placeholder="suporte@suaempresa.com.br">
        <label for="set-wa">WhatsApp de suporte</label>
        <input type="tel" id="set-wa" maxlength="30" value="${esc(settings.supportWhatsapp ? fmtPhone(settings.supportWhatsapp) : "")}" placeholder="31 99999-9999">
        ${me.user.isAdmin ? `
        <label for="set-pix">Chave Pix do saque</label>
        <input type="text" id="set-pix" maxlength="140" value="${esc(settings.pixKey)}" placeholder="CPF, e-mail, celular ou chave aleatória" readonly>
        <p class="hint">É para esta chave que vão os saques do saldo (Administrador → Saldo → Sacar com Pix). Ela não aparece para os compradores. A troca só acontece lá, com a sua senha.</p>` : ""}
        <p id="set-msg" class="small" role="status"></p>
        <button type="submit" class="btn btn-green">Salvar configurações</button>
      </form>
    </section>
    <section class="card">
      <h2 class="font-display">Segurança da conta</h2>
      <form id="password-form">
        ${me.user.hasPassword ? `
        <label for="pw-current">Senha atual</label>
        <input type="password" id="pw-current" autocomplete="current-password" maxlength="72">
        <label for="pw-new">Nova senha</label>
        <input type="password" id="pw-new" autocomplete="new-password" maxlength="72">
        <p class="hint">Pelo menos 8 caracteres, com letras e números. Ao trocar, todos os outros aparelhos são desconectados.</p>`
        : `
        <p class="small">Sua conta entrou pelo Google e ainda não tem senha. Defina uma senha para confirmar as ações do administrador, como conectar o Mercado Pago, trocar a chave Pix e sacar.</p>
        <label for="pw-new">Definir senha</label>
        <input type="password" id="pw-new" autocomplete="new-password" maxlength="72">
        <p class="hint">Pelo menos 8 caracteres, com letras e números. Ao definir, todos os outros aparelhos são desconectados.</p>`}
        <p id="pw-msg" class="small" role="status"></p>
        <button type="submit" class="btn btn-navy">${me.user.hasPassword ? "Trocar senha" : "Definir senha"}</button>
      </form>
      <hr style="border:0;border-top:1px solid var(--border);margin:16px 0">
      <p class="small">Perdeu o celular ou desconfia que alguém entrou na sua conta? Encerre todas as sessões de uma vez.</p>
      <button type="button" class="btn btn-danger" id="logout-all-btn">Sair de todos os aparelhos</button>
    </section>
    <section class="card">
      <button type="button" class="btn btn-ghost" id="acc-logout">Sair desta conta</button>
    </section>`;
  const pixBtn = $("#acc-pix");
  if (pixBtn) pixBtn.addEventListener("click", openPix);
  $("#acc-logout").addEventListener("click", () => logout(true));
  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#set-msg");
    try {
      await post("/api/settings", {
        businessName: $("#set-business").value,
        supportEmail: $("#set-email").value,
        supportWhatsapp: $("#set-wa").value,
        // O campo da chave Pix só existe para o administrador; sem ele,
        // manda a chave guardada como está, sem apagar nada.
        pixKey: $("#set-pix") ? $("#set-pix").value : settings.pixKey,
      });
      msg.innerHTML = '<span class="ok-msg">Configurações salvas.</span>';
    } catch (e2) { msg.innerHTML = `<span class="error">${esc(e2.message)}</span>`; }
  });
  $("#password-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#pw-msg");
    try {
      const currentEl = $("#pw-current");
      await post("/api/change-password", { currentPassword: currentEl ? currentEl.value : "", newPassword: $("#pw-new").value });
      msg.innerHTML = '<span class="ok-msg">Senha salva. Os outros aparelhos foram desconectados.</span>';
      if (currentEl) currentEl.value = "";
      $("#pw-new").value = "";
    } catch (e2) { msg.innerHTML = `<span class="error">${esc(e2.message)}</span>`; }
  });
  const allBtn = $("#logout-all-btn");
  allBtn.addEventListener("click", async () => {
    if (allBtn.dataset.confirm !== "1") {
      allBtn.dataset.confirm = "1";
      allBtn.textContent = "Tem certeza? Toque de novo para sair de todos";
      return;
    }
    try { await post("/api/logout-all"); logout(false); }
    catch (e) { toast(e.message); }
  });
}

// ---------- suporte: conversas (mensagem original + respostas) ----------
// Um cartão de conversa de suporte: assunto, selo Aguardando/Respondida,
// a mensagem original, as respostas e a caixinha de responder. Usado na
// tela Suporte (conversas do próprio usuário) e na aba Suporte do
// administrador (conversas de todos, com nome e e-mail).
function supportThreadCard(t, { showUser }) {
  const userLabel = showUser ? t.userName : "Você";
  const n = t.replies.length;
  return `
  <article class="card" data-thread="${t.id}">
    <div class="lead-head">
      <p class="lead-name">${esc(t.subject)}</p>
      ${t.status === "respondida" ? '<span class="chip green">Respondida</span>' : '<span class="chip amber">Aguardando resposta</span>'}
    </div>
    <p class="small muted" style="margin:4px 0">${showUser ? `${esc(t.userName)} · ${esc(t.userEmail)} · ` : ""}${esc(fmtDate(t.createdAt))}</p>
    <button type="button" class="btn btn-ghost small" data-thread-toggle="${t.id}" data-thread-count="${n}">Ver conversa${n ? ` (${n} resposta${n === 1 ? "" : "s"})` : ""}</button>
    <div data-thread-body="${t.id}" hidden style="margin-top:10px">
      <div class="thread-msg">
        <p class="small" style="font-weight:700;margin:0">${esc(userLabel)} · ${esc(fmtDate(t.createdAt))}</p>
        <p class="small" style="white-space:pre-wrap;margin:4px 0 0">${esc(t.body)}</p>
      </div>
      ${t.replies.map((r) => `
        <div class="thread-msg ${r.authorRole === "suporte" ? "reply-support" : ""}" style="margin-top:8px">
          <p class="small" style="font-weight:700;margin:0">${esc(r.authorRole === "suporte" ? "Suporte" : userLabel)} · ${esc(fmtDate(r.createdAt))}</p>
          <p class="small" style="white-space:pre-wrap;margin:4px 0 0">${esc(r.body)}</p>
        </div>`).join("")}
      <form data-thread-reply="${t.id}" style="margin-top:10px">
        <label for="reply-${t.id}">Sua resposta</label>
        <textarea id="reply-${t.id}" rows="3" maxlength="2000" placeholder="Escreva aqui e a conversa continua dentro do WebHunter"></textarea>
        <p class="small" role="status" data-reply-msg="${t.id}"></p>
        <button type="submit" class="btn btn-green small">Enviar resposta</button>
      </form>
    </div>
  </article>`;
}

function bindSupportThreads(reload) {
  root().querySelectorAll("[data-thread-toggle]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.getAttribute("data-thread-toggle");
      const body = root().querySelector(`[data-thread-body="${id}"]`);
      const wasHidden = body.hidden;
      body.hidden = !wasHidden;
      const n = Number(b.getAttribute("data-thread-count") || 0);
      b.textContent = wasHidden ? "Fechar conversa" : `Ver conversa${n ? ` (${n} resposta${n === 1 ? "" : "s"})` : ""}`;
    }),
  );
  root().querySelectorAll("[data-thread-reply]").forEach((form) =>
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = form.getAttribute("data-thread-reply");
      const ta = form.querySelector("textarea");
      const msg = root().querySelector(`[data-reply-msg="${id}"]`);
      try {
        await post(`/api/support/${id}/reply`, { body: ta.value });
        toast("Resposta enviada.");
        if (reload) await reload();
      } catch (e2) { msg.innerHTML = `<span class="error">${esc(e2.message)}</span>`; }
    }),
  );
}

async function screenSupport() {
  root().innerHTML = `
    <section class="card">
      <h2 class="font-display">Falar com o suporte</h2>
      <p class="small">O suporte do WebHunter é aqui dentro do app: envie sua mensagem pelo formulário e a resposta aparece nesta tela. Sem WhatsApp e sem sair do WebHunter.</p>
      <form id="support-form" style="margin-top:12px">
        <label for="sup-subject">Assunto</label>
        <input type="text" id="sup-subject" maxlength="120" placeholder="Sobre o que você precisa de ajuda?">
        <label for="sup-body">Mensagem</label>
        <textarea id="sup-body" rows="5" maxlength="2000" placeholder="Conte o que está acontecendo"></textarea>
        <p id="sup-msg" class="small" role="status"></p>
        <button type="submit" class="btn btn-green">Enviar mensagem</button>
      </form>
    </section>
    <h2 class="font-display" style="font-size:18px;margin:18px 0 10px">Minhas conversas com o suporte</h2>
    <div id="my-support"><p class="muted">Carregando suas conversas...</p></div>`;
  $("#support-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#sup-msg");
    try {
      await post("/api/support", { subject: $("#sup-subject").value, body: $("#sup-body").value });
      msg.innerHTML = '<span class="ok-msg">Mensagem enviada. A resposta do suporte aparece aqui mesmo, dentro do app.</span>';
      e.target.reset();
      await loadMySupport();
    } catch (e2) { msg.innerHTML = `<span class="error">${esc(e2.message)}</span>`; }
  });
  await loadMySupport();
  async function loadMySupport() {
    const box = $("#my-support");
    if (!box) return;
    try {
      const data = await api("/api/support");
      box.innerHTML = data.threads.length
        ? data.threads.map((t) => supportThreadCard(t, { showUser: false })).join("")
        : `<section class="card"><p style="margin:0">Você ainda não falou com o suporte. Envie sua primeira mensagem no formulário acima.</p></section>`;
      bindSupportThreads(loadMySupport);
    } catch (e) {
      box.innerHTML = `<section class="card"><p class="error" role="alert">${esc(e.message)}</p></section>`;
    }
  }
}

async function screenFeedback() {
  root().innerHTML = `
    <section class="card">
      <h2 class="font-display">Contar o que você achou</h2>
      <form id="feedback-form">
        <label for="fb-body">Seu feedback</label>
        <textarea id="fb-body" rows="5" maxlength="2000" placeholder="O que está bom? O que falta? O que você mudaria?"></textarea>
        <p id="fb-msg" class="small" role="status"></p>
        <button type="submit" class="btn btn-green">Enviar feedback</button>
      </form>
    </section>`;
  $("#feedback-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#fb-msg");
    try {
      await post("/api/feedback", { body: $("#fb-body").value });
      msg.innerHTML = '<span class="ok-msg">Feedback enviado. Obrigado por ajudar a melhorar o WebHunter.</span>';
      e.target.reset();
    } catch (e2) { msg.innerHTML = `<span class="error">${esc(e2.message)}</span>`; }
  });
}

// ---------- Indique e ganhe ----------
// Recompensa: 100 leads por indicação, e só quando o indicado confirma o
// pagamento de um plano. São leads, não dias de plano: somam à cota de
// busca, no teste grátis ou no plano pago.
async function screenIndicacoes() {
  const d = await api("/api/referral");
  const link = `${location.origin}/?ref=${d.code}`;
  const shareText = `Ache empresas sem site no Brasil e venda sites pra elas. Testa o WebHunter grátis: ${link}`;
  const statusLabel = (s) => (s === "pago" ? "Pago" : "Cadastrado");
  root().innerHTML = `
    <section class="card">
      <p class="kicker">Indique e ganhe</p>
      <h2 class="font-display">Convide. Eles crescem. Você ganha.</h2>
      <p>Cada amigo que <b>assinar um plano pago</b> pelo seu link dá <b>100 leads</b> para você. São leads, não dias de plano: eles somam à sua cota de busca.</p>
      <p><span class="dv-seal">Recompensa por pagamento confirmado</span></p>
      <p class="small muted" style="margin-bottom:0">O bônus só cai quando o pagamento do indicado é confirmado. Só criar a conta não gera bônus.</p>
    </section>
    <section class="card">
      <h3 class="font-display">Seu link exclusivo</h3>
      <p class="small" style="word-break:break-all"><code>${esc(link)}</code></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" class="btn btn-green" id="ref-copy">Copiar link</button>
        <button type="button" class="btn btn-wa" id="ref-share">Compartilhar no WhatsApp</button>
      </div>
      <p id="ref-msg" class="small" role="status"></p>
    </section>
    <section class="card">
      <h3 class="font-display">Seus números</h3>
      <div class="stat-cards">
        <div class="stat-card"><div class="stat-label">Cliques no link</div><div class="stat-num">${d.clicks}</div></div>
        <div class="stat-card"><div class="stat-label">Cadastros</div><div class="stat-num">${d.signups}</div></div>
        <div class="stat-card"><div class="stat-label">Assinaturas pagas</div><div class="stat-num">${d.paidCount}</div></div>
      </div>
      <p class="small muted" style="margin-bottom:0">Você já ganhou <b>${d.leadsEarned} leads</b> com indicações.</p>
    </section>
    <section class="card">
      <h3 class="font-display">Seus indicados</h3>
      ${d.referrals.length
        ? `<ul class="small" style="margin:0;padding-left:18px">${d.referrals.map((r) => `<li><b>${esc(r.name)}</b> <span class="muted small">${new Date(r.createdAt).toLocaleDateString("pt-BR")}</span> <span class="dv-seal">${statusLabel(r.status)}</span></li>`).join("")}</ul>`
        : `<p class="muted" style="margin-bottom:0">Ninguém usou seu link ainda. Compartilhe e volte aqui para acompanhar.</p>`}
    </section>
    <section class="card">
      <h3 class="font-display">Como funciona</h3>
      <ol style="margin-bottom:0">
        <li><b>Compartilhe o link</b> com quem vende sites ou quer começar a vender.</li>
        <li><b>Seu amigo cria a conta e assina um plano</b> pago pelo seu link.</li>
        <li><b>Você ganha 100 leads</b> quando o pagamento dele é confirmado.</li>
      </ol>
    </section>`;
  $("#ref-copy").addEventListener("click", async () => {
    const msg = $("#ref-msg");
    try {
      await navigator.clipboard.writeText(link);
      msg.innerHTML = '<span class="ok-msg">Link copiado.</span>';
    } catch {
      const input = document.createElement("input");
      input.value = link;
      document.body.appendChild(input);
      input.select();
      try { document.execCommand("copy"); msg.innerHTML = '<span class="ok-msg">Link copiado.</span>'; }
      catch { msg.innerHTML = '<span class="error">Não foi possível copiar. Selecione o link acima e copie manualmente.</span>'; }
      document.body.removeChild(input);
    }
  });
  $("#ref-share").addEventListener("click", () => {
    window.open(`https://wa.me/?text=${encodeURIComponent(shareText)}`, "_blank");
  });
}

// ---------- aba Saldo: seção Cakto (pagamento atual) ----------
async function renderAdminCakto() {
  const box = $("#admin-cakto");
  if (!box) return;
  let d;
  let me;
  try {
    [d, me] = await Promise.all([api("/api/admin/cakto"), api("/api/me")]);
  } catch (e) {
    box.innerHTML = `<section class="card"><p class="error" role="alert">${esc(e.message)}</p></section>`;
    return;
  }
  const hasPassword = me.user.hasPassword === true;
  let secret = "";
  let password = "";
  let links = {
    checkoutPro: d.checkoutPro, checkoutProKit: d.checkoutProKit,
    checkoutUltra: d.checkoutUltra, checkoutUltraKit: d.checkoutUltraKit,
    productPro: d.productPro, productProKit: d.productProKit,
    productUltra: d.productUltra, productUltraKit: d.productUltraKit,
  };
  let msg = "";
  let isError = false;

  function eventLabel(ev) {
    return ev === "purchase_approved" ? "aprovado"
      : ev === "refund" ? "reembolsado"
      : ev === "refund_requested" ? "reembolso pedido"
      : ev === "chargeback" ? "chargeback"
      : ev === "purchase_refused" ? "recusado"
      : ev === "pix_gerado" ? "Pix gerado"
      : ev === "pix_expirado" ? "Pix expirado" : ev;
  }

  function draw() {
    box.innerHTML = `
      <section class="card">
        <h2 class="font-display">Pagamento pela Cakto</h2>
        ${d.configured
          ? `<p class="ok-msg" role="status">Cakto configurada: checkout e webhook com segredo ${esc(d.secretHint || "")}.</p>`
          : `<p class="error" role="alert">Cakto ainda não configurada: sem os links de checkout e o segredo do webhook, ninguém consegue pagar. Preencha abaixo.</p>`}
        <p class="small">O cliente paga no checkout da Cakto e o Pix é recebido no nome da Cakto, com a marca WebHunter no checkout. O dinheiro fica no saldo da Cakto e o saque é feito no painel da Cakto (Financeiro → Saque), por transferência para a sua conta — não dá para sacar por aqui. Vendas no Pix liberam em D+1 (parte principal); uma parte fica retida como reserva de segurança, conforme o painel da sua conta. A taxa de saque aparece na tela de saque da Cakto.</p>
        <p class="small">URL do webhook para cadastrar na Cakto (Integrações → Webhooks, eventos purchase_approved, refund, refund_requested, chargeback e purchase_refused):<br><code class="k">${esc(d.webhookUrl || "Defina o endereço público do site (PUBLIC_URL) para gerar a URL.")}</code></p>
      </section>
      <section class="card">
        <h3 class="font-display">Configurar a Cakto</h3>
        <p class="small">Links de checkout dos produtos (aba Links de cada produto na Cakto) e o segredo do webhook. O segredo fica guardado só no servidor e nunca aparece inteiro aqui.</p>
        <label for="ck-secret">Segredo do webhook</label>
        <input type="password" id="ck-secret" autocomplete="off" maxlength="500" placeholder="Segredo gerado ao criar o webhook na Cakto" value="${esc(secret)}">
        <label for="ck-pro">Checkout do Pro (R$ 19,00)</label>
        <input type="text" id="ck-pro" maxlength="500" placeholder="https://pay.cakto.com.br/..." value="${esc(links.checkoutPro)}">
        <label for="ck-pro-kit">Checkout do Pro + material (R$ 28,90) — opcional</label>
        <input type="text" id="ck-pro-kit" maxlength="500" placeholder="https://pay.cakto.com.br/... (se não tiver, o kit entra como order bump)" value="${esc(links.checkoutProKit)}">
        <label for="ck-ultra">Checkout do Ultra (R$ 34,90)</label>
        <input type="text" id="ck-ultra" maxlength="500" placeholder="https://pay.cakto.com.br/..." value="${esc(links.checkoutUltra)}">
        <label for="ck-ultra-kit">Checkout do Ultra + material (R$ 44,90) — opcional</label>
        <input type="text" id="ck-ultra-kit" maxlength="500" placeholder="https://pay.cakto.com.br/... (se não tiver, o kit entra como order bump)" value="${esc(links.checkoutUltraKit)}">
        <label for="ck-prod-pro">ID do produto Pro — opcional</label>
        <input type="text" id="ck-prod-pro" maxlength="200" placeholder="ID do produto na Cakto (para identificar o plano no webhook)" value="${esc(links.productPro)}">
        <label for="ck-prod-pro-kit">ID do produto Pro + material — opcional</label>
        <input type="text" id="ck-prod-pro-kit" maxlength="200" value="${esc(links.productProKit)}">
        <label for="ck-prod-ultra">ID do produto Ultra — opcional</label>
        <input type="text" id="ck-prod-ultra" maxlength="200" value="${esc(links.productUltra)}">
        <label for="ck-prod-ultra-kit">ID do produto Ultra + material — opcional</label>
        <input type="text" id="ck-prod-ultra-kit" maxlength="200" value="${esc(links.productUltraKit)}">
        <label for="ck-password">Sua senha de administrador</label>
        <input type="password" id="ck-password" autocomplete="current-password" maxlength="72" value="${esc(password)}">
        ${msg ? `<p class="${isError ? "error" : "ok-msg"}" role="${isError ? "alert" : "status"}">${esc(msg)}</p>` : ""}
        <button type="button" class="btn btn-green" id="ck-save" style="width:100%" ${!hasPassword ? "disabled" : ""}>Salvar configuração da Cakto</button>
      </section>
      <section>
        <h3 class="font-display" style="font-size:18px">Pedidos da Cakto</h3>
        ${d.orders.length ? d.orders.map((o) => `
          <article class="card">
            <div class="lead-head">
              <p class="lead-name">${o.tier ? `Plano ${planName(o.tier)}${o.material ? " + material" : ""}` : o.parentOrder ? "Material (order bump)" : "Pedido"} · ${brl(o.totalCents / 100)}</p>
              <span class="chip ${o.status === "processado" ? "green" : o.status === "sem-conta" || o.status === "sem-produto" || o.status === "pendente-principal" ? "amber" : ""}">${esc(o.status)}</span>
            </div>
            <p class="small muted" style="margin:4px 0">Pedido ${esc((o.refId || o.orderId).slice(0, 13))}… · ${esc(eventLabel(o.eventType))} · ${esc(fmtDate(o.createdAt))}</p>
            ${o.status === "sem-conta" ? `<p class="small">O comprador pagou com um e-mail diferente da conta dele. Confira o pedido na Cakto e libere o plano manualmente na aba Pagamentos ou Usuários.</p>` : ""}
            ${o.status === "sem-produto" ? `<p class="small">Não deu para identificar o plano deste pedido (produto não configurado). Confira o pedido na Cakto e libere o plano manualmente.</p>` : ""}
            ${o.status === "pendente-principal" ? `<p class="small">O kit (order bump) chegou antes do pedido principal. Quando o principal for processado, o kit libera sozinho; se o principal não aparecer, confira o pedido na Cakto e libere o material manualmente na aba Usuários.</p>` : ""}
          </article>`).join("") : `<section class="card"><p style="margin:0">Nenhum pedido da Cakto recebido ainda. Quando um cliente pagar, o pedido aparece aqui e o plano libera sozinho.</p></section>`}
      </section>`;
    bind();
  }

  function bind() {
    const keep = (id, setter) => {
      const el = $(`#${id}`);
      if (el) el.addEventListener("input", () => setter(el.value));
    };
    keep("ck-secret", (v) => { secret = v; });
    keep("ck-password", (v) => { password = v; });
    keep("ck-pro", (v) => { links.checkoutPro = v; });
    keep("ck-pro-kit", (v) => { links.checkoutProKit = v; });
    keep("ck-ultra", (v) => { links.checkoutUltra = v; });
    keep("ck-ultra-kit", (v) => { links.checkoutUltraKit = v; });
    keep("ck-prod-pro", (v) => { links.productPro = v; });
    keep("ck-prod-pro-kit", (v) => { links.productProKit = v; });
    keep("ck-prod-ultra", (v) => { links.productUltra = v; });
    keep("ck-prod-ultra-kit", (v) => { links.productUltraKit = v; });
    const save = $("#ck-save");
    if (save) save.addEventListener("click", async () => {
      if (!password) { msg = "Escreva a sua senha de administrador."; isError = true; draw(); return; }
      save.disabled = true;
      try {
        await post("/api/admin/cakto/settings", { ...links, webhookSecret: secret, password });
        secret = ""; password = "";
        await renderAdminCakto();
        toast("Cakto configurada.");
      } catch (e) { msg = e.message; isError = true; draw(); }
    });
  }

  draw();
}

// ---------- aba Saldo: seção Kiwify (alternativa desativada) ----------
async function renderAdminKiwify() {
  const box = $("#admin-kiwify");
  if (!box) return;
  let d;
  let me;
  try {
    [d, me] = await Promise.all([api("/api/admin/kiwify"), api("/api/me")]);
  } catch (e) {
    box.innerHTML = `<section class="card"><p class="error" role="alert">${esc(e.message)}</p></section>`;
    return;
  }
  const hasPassword = me.user.hasPassword === true;
  let token = "";
  let password = "";
  let links = {
    checkoutPro: d.checkoutPro, checkoutProKit: d.checkoutProKit,
    checkoutUltra: d.checkoutUltra, checkoutUltraKit: d.checkoutUltraKit,
    productPro: d.productPro, productProKit: d.productProKit,
    productUltra: d.productUltra, productUltraKit: d.productUltraKit,
  };
  let msg = "";
  let isError = false;

  function eventLabel(ev) {
    return ev === "order_approved" ? "aprovado" : ev === "order_refunded" ? "reembolsado" : ev === "chargeback" ? "chargeback" : ev;
  }

  function draw() {
    box.innerHTML = `
      <section class="card">
        <h2 class="font-display">Pagamento pela Kiwify (antigo)</h2>
        ${d.configured
          ? `<p class="ok-msg" role="status">Kiwify configurada: checkout e webhook com segredo ${esc(d.tokenHint || "")}.</p>`
          : `<p class="error" role="alert">Kiwify ainda não configurada: sem os links de checkout e o segredo do webhook, ninguém consegue pagar. Preencha abaixo.</p>`}
        <p class="small">A Kiwify não é mais o pagamento do WebHunter (agora é a Cakto, na seção acima). Esta parte fica guardada como alternativa desativada: o webhook continua funcionando se alguém pagar por um link antigo, mas a tela de pagamento não mostra mais a Kiwify. O dinheiro fica no saldo da Kiwify e o saque é feito no painel da Kiwify (Financeiro → Dados bancários), via Pix para a sua conta — não dá para sacar por aqui. Vendas no Pix liberam para saque em 2 dias corridos; cada saque custa R$ 3,67.</p>
        <p class="small">URL do webhook para cadastrar na Kiwify (Apps → Webhooks → Criar Webhook, gatilhos compra_aprovada, compra_reembolsada e chargeback):<br><code class="k">${esc(d.webhookUrl || "Defina o endereço público do site (PUBLIC_URL) para gerar a URL.")}</code></p>
      </section>
      <section class="card">
        <h3 class="font-display">Configurar a Kiwify</h3>
        <p class="small">Links de checkout dos produtos (aba Links de cada produto na Kiwify) e o segredo do webhook. O segredo fica guardado só no servidor e nunca aparece inteiro aqui.</p>
        <label for="kw-token">Segredo (token) do webhook</label>
        <input type="password" id="kw-token" autocomplete="off" maxlength="500" placeholder="Token longo e aleatório cadastrado no webhook" value="${esc(token)}">
        <label for="kw-pro">Checkout do Pro (R$ 19,00)</label>
        <input type="text" id="kw-pro" maxlength="500" placeholder="https://pay.kiwify.com.br/..." value="${esc(links.checkoutPro)}">
        <label for="kw-pro-kit">Checkout do Pro + material (R$ 28,90) — opcional</label>
        <input type="text" id="kw-pro-kit" maxlength="500" placeholder="https://pay.kiwify.com.br/... (se não tiver, o kit entra como order bump)" value="${esc(links.checkoutProKit)}">
        <label for="kw-ultra">Checkout do Ultra (R$ 34,90)</label>
        <input type="text" id="kw-ultra" maxlength="500" placeholder="https://pay.kiwify.com.br/..." value="${esc(links.checkoutUltra)}">
        <label for="kw-ultra-kit">Checkout do Ultra + material (R$ 44,90) — opcional</label>
        <input type="text" id="kw-ultra-kit" maxlength="500" placeholder="https://pay.kiwify.com.br/... (se não tiver, o kit entra como order bump)" value="${esc(links.checkoutUltraKit)}">
        <label for="kw-prod-pro">ID do produto Pro — opcional</label>
        <input type="text" id="kw-prod-pro" maxlength="200" placeholder="ID do produto na Kiwify (para identificar o plano no webhook)" value="${esc(links.productPro)}">
        <label for="kw-prod-pro-kit">ID do produto Pro + material — opcional</label>
        <input type="text" id="kw-prod-pro-kit" maxlength="200" value="${esc(links.productProKit)}">
        <label for="kw-prod-ultra">ID do produto Ultra — opcional</label>
        <input type="text" id="kw-prod-ultra" maxlength="200" value="${esc(links.productUltra)}">
        <label for="kw-prod-ultra-kit">ID do produto Ultra + material — opcional</label>
        <input type="text" id="kw-prod-ultra-kit" maxlength="200" value="${esc(links.productUltraKit)}">
        <label for="kw-password">Sua senha de administrador</label>
        <input type="password" id="kw-password" autocomplete="current-password" maxlength="72" value="${esc(password)}">
        ${msg ? `<p class="${isError ? "error" : "ok-msg"}" role="${isError ? "alert" : "status"}">${esc(msg)}</p>` : ""}
        <button type="button" class="btn btn-green" id="kw-save" style="width:100%" ${!hasPassword ? "disabled" : ""}>Salvar configuração da Kiwify</button>
      </section>
      <section>
        <h3 class="font-display" style="font-size:18px">Pedidos da Kiwify</h3>
        ${d.orders.length ? d.orders.map((o) => `
          <article class="card">
            <div class="lead-head">
              <p class="lead-name">${o.tier ? `Plano ${planName(o.tier)}${o.material ? " + material" : ""}` : "Pedido"} · ${brl(o.totalCents / 100)}</p>
              <span class="chip ${o.status === "processado" ? "green" : o.status === "sem-conta" || o.status === "sem-produto" ? "amber" : ""}">${esc(o.status)}</span>
            </div>
            <p class="small muted" style="margin:4px 0">Pedido ${esc(o.orderId.slice(0, 13))}… · ${esc(eventLabel(o.eventType))} · ${esc(fmtDate(o.createdAt))}</p>
            ${o.status === "sem-conta" ? `<p class="small">O comprador pagou com um e-mail diferente da conta dele. Confira o pedido na Kiwify e libere o plano manualmente na aba Pagamentos ou Usuários.</p>` : ""}
            ${o.status === "sem-produto" ? `<p class="small">Não deu para identificar o plano deste pedido (produto não configurado). Confira o pedido na Kiwify e libere o plano manualmente.</p>` : ""}
          </article>`).join("") : `<section class="card"><p style="margin:0">Nenhum pedido da Kiwify recebido ainda. Quando um cliente pagar, o pedido aparece aqui e o plano libera sozinho.</p></section>`}
      </section>`;
    bind();
  }

  function bind() {
    const keep = (id, setter) => {
      const el = $(`#${id}`);
      if (el) el.addEventListener("input", () => setter(el.value));
    };
    keep("kw-token", (v) => { token = v; });
    keep("kw-password", (v) => { password = v; });
    keep("kw-pro", (v) => { links.checkoutPro = v; });
    keep("kw-pro-kit", (v) => { links.checkoutProKit = v; });
    keep("kw-ultra", (v) => { links.checkoutUltra = v; });
    keep("kw-ultra-kit", (v) => { links.checkoutUltraKit = v; });
    keep("kw-prod-pro", (v) => { links.productPro = v; });
    keep("kw-prod-pro-kit", (v) => { links.productProKit = v; });
    keep("kw-prod-ultra", (v) => { links.productUltra = v; });
    keep("kw-prod-ultra-kit", (v) => { links.productUltraKit = v; });
    const save = $("#kw-save");
    if (save) save.addEventListener("click", async () => {
      if (!password) { msg = "Escreva a sua senha de administrador."; isError = true; draw(); return; }
      save.disabled = true;
      try {
        await post("/api/admin/kiwify/settings", { ...links, webhookToken: token, password });
        token = ""; password = "";
        await renderAdminKiwify();
        toast("Kiwify configurada.");
      } catch (e) { msg = e.message; isError = true; draw(); }
    });
  }

  draw();
}

// ---------- aba Saldo (Mercado Pago) do administrador ----------

const MP_TOKEN_GUIDE_HTML = `
  <section class="card">
    <h3 class="font-display">Como criar o Access Token no Mercado Pago</h3>
    <ol class="small" style="padding-left:18px;margin:6px 0">
      <li>Entre no painel de desenvolvedores do Mercado Pago (mercadopago.com.br/developers) com a conta que vai receber as vendas.</li>
      <li>Abra "Suas integrações" e toque em "Criar aplicação".</li>
      <li>Dê um nome para a aplicação (por exemplo, WebHunter), escolha pagamentos online e crie.</li>
      <li>Dentro da aplicação, abra "Credenciais de produção" e copie o <strong>Access Token</strong> (ele começa com APP_USR-).</li>
      <li>Cole o token no campo aqui desta tela e confirme com a sua senha de administrador.</li>
      <li>Para sacar por aqui, na mesma aplicação ative o produto de transferências (Payouts) e conclua as configurações que o Mercado Pago pedir. Em produção ele pode exigir o cadastro das chaves de assinatura; se um saque for recusado por isso, o motivo aparece no histórico de saques aqui embaixo.</li>
    </ol>
    <p class="small">Documentação oficial: <a href="https://www.mercadopago.com.br/developers/pt/docs/checkout-api-payments/integration-configuration/integrate-pix" target="_blank" rel="noopener">Pix no Mercado Pago</a> e <a href="https://www.mercadopago.com.br/developers/pt/docs/payouts/overview" target="_blank" rel="noopener">Transferências (Payouts)</a>.</p>
  </section>`;

async function renderAdminSaldo() {
  const box = $("#admin-saldo");
  if (!box) return;
  let d;
  let me;
  try {
    [d, me] = await Promise.all([api("/api/admin/mp"), api("/api/me")]);
  } catch (e) {
    box.innerHTML = `<section class="card"><p class="error" role="alert">${esc(e.message)}</p></section>`;
    return;
  }
  const hasPassword = me.user.hasPassword === true;
  let tokenInput = "";
  let tokenPassword = "";
  let tokenMsg = "";
  let tokenIsError = false;
  let confirmDisconnect = false;
  let amount = "";
  let withdrawPassword = "";
  let withdrawMsg = "";
  let withdrawIsError = false;
  let confirmWithdraw = false;
  let newPixKey = "";
  let pixPassword = "";
  let pixMsg = "";
  let pixIsError = false;

  function parseAmountCents() {
    const v = Number(String(amount).replace(/\./g, "").replace(",", "."));
    return Number.isFinite(v) ? Math.round(v * 100) : 0;
  }
  function amountValid() {
    const cents = parseAmountCents();
    return cents >= 100 && (d.availableCents === null || cents <= d.availableCents);
  }
  function amountProblem() {
    const cents = parseAmountCents();
    if (cents < 100) return "O saque mínimo é R$ 1,00.";
    if (d.availableCents !== null && cents > d.availableCents) return "Esse valor passa do saldo disponível para saque.";
    return "";
  }

  function draw() {
    const cents = parseAmountCents();
    const noPasswordCard = !hasPassword ? `
      <section class="card" style="border-color:var(--warn)">
        <p style="margin:0"><b>Defina uma senha antes de usar o Mercado Pago.</b> Sua conta entrou pelo Google e ainda não tem senha. Em Sua conta, na seção Segurança, defina uma senha: ela é pedida para conectar o Mercado Pago, trocar a chave Pix e sacar.</p>
      </section>` : "";
    if (!d.connected) {
      box.innerHTML = `
        ${noPasswordCard}
        <section class="card">
          <h2 class="font-display">Mercado Pago não conectado</h2>
          <p class="small">O Mercado Pago não é mais o pagamento do WebHunter (agora é a Cakto, na seção acima). Esta parte fica guardada como alternativa: se o Mercado Pago for conectado de novo, o saldo e o saque com Pix voltam a funcionar por aqui. O fluxo manual continua valendo na aba Pagamentos.</p>
        </section>
        ${MP_TOKEN_GUIDE_HTML}
        <section class="card">
          <h3 class="font-display">Conectar o Mercado Pago</h3>
          <label for="mp-token">Access Token de produção</label>
          <input type="password" id="mp-token" autocomplete="off" maxlength="400" placeholder="APP_USR-..." value="${esc(tokenInput)}">
          <label for="mp-token-password">Sua senha de administrador</label>
          <input type="password" id="mp-token-password" autocomplete="current-password" maxlength="72" value="${esc(tokenPassword)}">
          ${tokenMsg ? `<p class="${tokenIsError ? "error" : "ok-msg"}" role="${tokenIsError ? "alert" : "status"}">${esc(tokenMsg)}</p>` : ""}
          <button type="button" class="btn btn-green" id="mp-save-token" style="width:100%" ${!hasPassword ? "disabled" : ""}>Conectar Mercado Pago</button>
        </section>`;
      bind();
      return;
    }
    box.innerHTML = `
      ${noPasswordCard}
      <section class="card">
        <h2 class="font-display">Saldo no Mercado Pago (antigo)</h2>
        ${d.balanceCents !== null ? `
          <p style="font-size:28px;font-weight:900;margin:6px 0">${brl(d.balanceCents / 100)}</p>
          <p class="small muted">Disponível para saque: ${brl((d.availableCents ?? 0) / 100)}${d.unavailableCents !== null && d.unavailableCents > 0 ? ` · a liberar: ${brl(d.unavailableCents / 100)}` : ""}</p>
          ${d.balanceStatus === "vendas" ? `<p class="small muted">Saldo das vendas no WebHunter (vendas aprovadas menos saques enviados). O Mercado Pago não devolve o saldo por API para este token.</p>` : ""}`
        : `<p class="error" role="alert">${esc(d.balanceError || "Não foi possível ler o saldo agora.")}</p>`}
        <button type="button" class="btn btn-ghost small" id="mp-refresh">Atualizar saldo</button>
        <p class="small muted">O dinheiro fica na sua conta do Mercado Pago, não no WebHunter. Daqui você só consulta o saldo e manda o saque para a sua chave Pix.</p>
      </section>
      <section class="card">
        <h3 class="font-display">Sacar com Pix</h3>
        ${d.pixKey ? `<p class="small">Destino do saque: sua chave Pix <b>${esc(d.pixKey)}</b></p>` : `<p class="error" role="alert">Você ainda não cadastrou a sua chave Pix de destino. Cadastre no cartão "Chave Pix do saque" aqui embaixo para poder sacar.</p>`}
        <label for="mp-amount">Valor do saque (R$)</label>
        <input type="text" id="mp-amount" inputmode="decimal" placeholder="Ex.: 150,00" value="${esc(amount)}">
        ${amount && amountProblem() ? `<p class="error" role="alert">${esc(amountProblem())}</p>` : ""}
        <label for="mp-wd-password">Sua senha de administrador</label>
        <input type="password" id="mp-wd-password" autocomplete="current-password" maxlength="72" value="${esc(withdrawPassword)}">
        ${withdrawMsg ? `<p class="${withdrawIsError ? "error" : "ok-msg"}" role="${withdrawIsError ? "alert" : "status"}">${esc(withdrawMsg)}</p>` : ""}
        ${confirmWithdraw ? `
          <p style="font-weight:700">Sacar ${brl(cents / 100)} para a chave ${esc(d.pixKey)}?</p>
          <div class="row">
            <button type="button" class="btn btn-green" id="mp-withdraw-confirm">Sim, sacar agora</button>
            <button type="button" class="btn btn-ghost" id="mp-withdraw-back">Voltar</button>
          </div>` : `
          <button type="button" class="btn btn-green" id="mp-withdraw" style="width:100%" ${!d.pixKey || !hasPassword ? "disabled" : ""}>Sacar com Pix</button>`}
      </section>
      <section class="card">
        <h3 class="font-display">Chave Pix do saque</h3>
        <p class="small">${d.pixKey ? `Chave atual: ${esc(d.pixKey)}. É para ela que o saque vai. Ela não aparece para os compradores.` : "Nenhuma chave cadastrada ainda."} Por segurança, a troca só acontece aqui, com a sua senha. Nem a tela de perfil troca essa chave sem senha.</p>
        <label for="mp-new-pix">Nova chave Pix</label>
        <input type="text" id="mp-new-pix" maxlength="140" placeholder="CPF, e-mail, celular ou chave aleatória" value="${esc(newPixKey)}">
        <label for="mp-pix-password">Sua senha de administrador</label>
        <input type="password" id="mp-pix-password" autocomplete="current-password" maxlength="72" value="${esc(pixPassword)}">
        ${pixMsg ? `<p class="${pixIsError ? "error" : "ok-msg"}" role="${pixIsError ? "alert" : "status"}">${esc(pixMsg)}</p>` : ""}
        <button type="button" class="btn btn-navy" id="mp-save-pix" ${!hasPassword ? "disabled" : ""}>Trocar a chave Pix</button>
      </section>
      <section class="card">
        <h3 class="font-display">Conexão com o Mercado Pago</h3>
        <p class="small">Conectado com o ${esc(d.tokenHint)}. O token fica guardado só no servidor do WebHunter e nunca aparece inteiro em nenhuma tela.</p>
        <label for="mp-token-password">Sua senha de administrador</label>
        <input type="password" id="mp-token-password" autocomplete="current-password" maxlength="72" value="${esc(tokenPassword)}">
        ${tokenMsg ? `<p class="${tokenIsError ? "error" : "ok-msg"}" role="${tokenIsError ? "alert" : "status"}">${esc(tokenMsg)}</p>` : ""}
        ${confirmDisconnect ? `
          <p style="font-weight:700">Desconectar o Mercado Pago? O Pix automático para e o saldo some desta tela (o dinheiro continua na sua conta do Mercado Pago).</p>
          <div class="row">
            <button type="button" class="btn btn-danger" id="mp-disconnect-confirm">Sim, desconectar</button>
            <button type="button" class="btn btn-ghost" id="mp-disconnect-back">Voltar</button>
          </div>` : `
          <button type="button" class="btn btn-ghost" id="mp-disconnect">Desconectar o Mercado Pago</button>`}
      </section>
      ${MP_TOKEN_GUIDE_HTML}
      <section>
        <h3 class="font-display" style="font-size:18px">Histórico de saques</h3>
        ${d.withdrawals.length ? d.withdrawals.map((w) => `
          <article class="card">
            <div class="lead-head">
              <p class="lead-name">${brl(w.amountCents / 100)}</p>
              <span class="chip ${w.status === "enviado" ? "green" : w.status === "falhou" ? "" : "amber"}">${w.status === "enviado" ? "Enviado" : w.status === "falhou" ? "Não saiu" : "Enviando"}</span>
            </div>
            <p class="small muted" style="margin:4px 0">Para a chave ${esc(w.pixKey)} · ${esc(fmtDate(w.createdAt))}</p>
            ${w.detail ? `<p class="small" style="margin:2px 0">${esc(w.detail)}</p>` : ""}
          </article>`).join("") : `<section class="card"><p style="margin:0">Nenhum saque feito ainda. Quando você sacar, cada tentativa fica registrada aqui com data, valor, chave de destino e a resposta do Mercado Pago.</p></section>`}
      </section>`;
    bind();
  }

  function bind() {
    const keep = (id, setter) => {
      const el = $(`#${id}`);
      if (el) el.addEventListener("input", () => setter(el.value));
    };
    keep("mp-token", (v) => { tokenInput = v; });
    keep("mp-token-password", (v) => { tokenPassword = v; });
    keep("mp-amount", (v) => { amount = v.replace(/[^\d.,]/g, ""); });
    keep("mp-wd-password", (v) => { withdrawPassword = v; });
    keep("mp-new-pix", (v) => { newPixKey = v; });
    keep("mp-pix-password", (v) => { pixPassword = v; });
    const refresh = $("#mp-refresh");
    if (refresh) refresh.addEventListener("click", () => renderAdminSaldo());
    const saveToken = $("#mp-save-token");
    if (saveToken) saveToken.addEventListener("click", async () => {
      if (!tokenInput.trim() || !tokenPassword) { tokenMsg = "Cole o Access Token e escreva a sua senha."; tokenIsError = true; draw(); return; }
      saveToken.disabled = true;
      try {
        await post("/api/admin/mp/token", { accessToken: tokenInput.trim(), password: tokenPassword });
        tokenInput = ""; tokenPassword = ""; confirmDisconnect = false;
        await renderAdminSaldo();
        toast("Mercado Pago conectado. O saldo da sua conta já aparece aqui.");
      } catch (e) { tokenMsg = e.message; tokenIsError = true; draw(); }
    });
    const disconnect = $("#mp-disconnect");
    if (disconnect) disconnect.addEventListener("click", () => { confirmDisconnect = true; draw(); });
    const disconnectBack = $("#mp-disconnect-back");
    if (disconnectBack) disconnectBack.addEventListener("click", () => { confirmDisconnect = false; draw(); });
    const disconnectConfirm = $("#mp-disconnect-confirm");
    if (disconnectConfirm) disconnectConfirm.addEventListener("click", async () => {
      if (!tokenPassword) { tokenMsg = "Escreva a sua senha para desconectar."; tokenIsError = true; draw(); return; }
      disconnectConfirm.disabled = true;
      try {
        await post("/api/admin/mp/token", { accessToken: "", password: tokenPassword });
        tokenPassword = ""; confirmDisconnect = false;
        await renderAdminSaldo();
        toast("Mercado Pago desconectado. O Pix automático parou e o fluxo manual continua funcionando.");
      } catch (e) { tokenMsg = e.message; tokenIsError = true; draw(); }
    });
    const withdraw = $("#mp-withdraw");
    if (withdraw) withdraw.addEventListener("click", () => {
      const problem = amountProblem();
      if (!withdrawPassword) { withdrawMsg = "Escreva a sua senha de administrador."; withdrawIsError = true; draw(); return; }
      if (problem) { withdrawMsg = problem; withdrawIsError = true; draw(); return; }
      withdrawMsg = ""; withdrawIsError = false;
      confirmWithdraw = true;
      draw();
    });
    const withdrawBack = $("#mp-withdraw-back");
    if (withdrawBack) withdrawBack.addEventListener("click", () => { confirmWithdraw = false; draw(); });
    const withdrawConfirm = $("#mp-withdraw-confirm");
    if (withdrawConfirm) withdrawConfirm.addEventListener("click", async () => {
      withdrawConfirm.disabled = true;
      try {
        const r = await post("/api/admin/mp/withdraw", { amountCents: parseAmountCents(), password: withdrawPassword });
        confirmWithdraw = false;
        amount = ""; withdrawPassword = "";
        await renderAdminSaldo();
        if (r.status === "enviado") toast(r.detail || "Saque enviado.");
        else toast(r.detail || "O Mercado Pago recusou o saque. Nenhum valor saiu da conta.");
      } catch (e) { confirmWithdraw = false; withdrawMsg = e.message; withdrawIsError = true; draw(); }
    });
    const savePix = $("#mp-save-pix");
    if (savePix) savePix.addEventListener("click", async () => {
      if (!newPixKey.trim() || !pixPassword) { pixMsg = "Escreva a nova chave Pix e a sua senha."; pixIsError = true; draw(); return; }
      savePix.disabled = true;
      try {
        await post("/api/admin/mp/pix-key", { pixKey: newPixKey.trim(), password: pixPassword });
        newPixKey = ""; pixPassword = "";
        await renderAdminSaldo();
        toast("Chave Pix de destino atualizada.");
      } catch (e) { pixMsg = e.message; pixIsError = true; draw(); }
    });
  }

  draw();
}

// ---------- área do administrador ----------
// A troca de aba é instantânea: a barra de abas renderiza na hora e os dados
// de cada aba carregam depois, cada um com o próprio erro. Antes, a troca
// esperava 3 requisições juntas antes de renderizar qualquer coisa e, se uma
// delas falhasse, a aba nem trocava e nada explicava o que houve — era o
// "só troca no segundo clique". E um 401 de uma requisição antiga derrubava
// a sessão inteira (o api() agora só desloga com session_expired).
async function screenAdmin(tab) {
  root().innerHTML = `
    <div class="chips" role="tablist" aria-label="Área do administrador" style="margin-bottom:12px">
      <button type="button" class="chip-btn ${tab === "visao" ? "on" : ""}" data-tab="visao">Visão geral</button>
      <button type="button" class="chip-btn ${tab === "pagamentos" ? "on" : ""}" data-tab="pagamentos">Confirmar pagamentos <span data-count-payments></span></button>
      <button type="button" class="chip-btn ${tab === "suporte" ? "on" : ""}" data-tab="suporte">Suporte <span data-count-support></span></button>
      <button type="button" class="chip-btn ${tab === "usuarios" ? "on" : ""}" data-tab="usuarios">Usuários</button>
      <button type="button" class="chip-btn ${tab === "saldo" ? "on" : ""}" data-tab="saldo">Saldo</button>
    </div>
    <div id="admin-content"><p class="muted">Carregando...</p></div>`;
  root().querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => screenAdmin(b.getAttribute("data-tab"))),
  );
  // Contadores das abas, em segundo plano: se falharem, o rótulo fica sem
  // número, mas a troca de aba já aconteceu.
  api("/api/admin/payments").then((d) => {
    const n = d.payments.filter((p) => p.status === "pendente").length;
    const el = root().querySelector("[data-count-payments]");
    if (el && n) el.textContent = `(${n})`;
  }).catch(() => {});
  api("/api/admin/support").then((d) => {
    const n = d.threads.filter((t) => t.status === "aguardando").length;
    const el = root().querySelector("[data-count-support]");
    if (el && n) el.textContent = `(${n})`;
  }).catch(() => {});
  const content = $("#admin-content");
  if (!content) return;
  try {
    if (tab === "visao") await renderAdminOverview(content);
    else if (tab === "pagamentos") await renderAdminPayments(content);
    else if (tab === "usuarios") await renderAdminUsers(content);
    else if (tab === "suporte") await renderAdminSupport(content);
    else if (tab === "saldo") {
      content.innerHTML = '<div id="admin-cakto"></div><div id="admin-kiwify"></div><div id="admin-saldo"><p class="muted">Carregando o pagamento...</p></div>';
      renderAdminCakto();
      renderAdminKiwify();
      renderAdminSaldo();
    }
  } catch (e) {
    const box = $("#admin-content");
    if (!box) return;
    box.innerHTML = `<section class="card"><p class="error" role="alert">${esc(e.message)}</p><button type="button" class="btn btn-ghost small" id="admin-retry">Tentar de novo</button></section>`;
    $("#admin-retry").addEventListener("click", () => screenAdmin(tab));
  }
}

async function renderAdminOverview(content) {
  const o = await api("/api/admin/overview");
  content.innerHTML = `
      <section class="card"><h2 class="font-display">Vendas</h2>
        <div class="grid2">
          <div><div class="stat-num">${brl(o.totalRevenueCents / 100)}</div><div class="stat-label">receita confirmada</div></div>
          <div><div class="stat-num">${o.confirmedPayments}</div><div class="stat-label">pagamentos confirmados</div></div>
          <div><div class="stat-num">${o.startSales ?? 0}</div><div class="stat-label">vendas do Start</div></div>
          <div><div class="stat-num">${o.proSales}</div><div class="stat-label">vendas do Pro</div></div>
          <div><div class="stat-num">${o.ultraSales}</div><div class="stat-label">vendas do Ultra</div></div>
          <div><div class="stat-num">${o.megaSales}</div><div class="stat-label">vendas do Mega</div></div>
          <div><div class="stat-num">${o.masterSales}</div><div class="stat-label">vendas do Master</div></div>
          <div><div class="stat-num">${o.materialSales}</div><div class="stat-label">materiais vendidos</div></div>
          <div><div class="stat-num">${o.pendingPayments}</div><div class="stat-label">pedidos pendentes</div></div>
        </div>
      </section>
      <section class="card"><h2 class="font-display">Usuários</h2>
        <div class="grid2">
          <div><div class="stat-num">${o.totalUsers}</div><div class="stat-label">contas cadastradas</div></div>
          <div><div class="stat-num">${o.activeUsers}</div><div class="stat-label">com plano ativo</div></div>
          <div><div class="stat-num">${o.trialUsers}</div><div class="stat-label">em teste grátis</div></div>
          <div><div class="stat-num">${o.newUsers7d}</div><div class="stat-label">novas nos últimos 7 dias</div></div>
          <div><div class="stat-num">${o.supportMessages}</div><div class="stat-label">mensagens de suporte</div></div>
          <div><div class="stat-num">${o.feedbackCount}</div><div class="stat-label">feedbacks recebidos</div></div>
        </div>
      </section>`;
}

async function renderAdminPayments(content) {
  const paymentsData = await api("/api/admin/payments");
  const pending = paymentsData.payments.filter((p) => p.status === "pendente");
  const decided = paymentsData.payments.filter((p) => p.status !== "pendente");
  const payCard = (p) => `
    <article class="card">
      <div class="lead-head">
        <p class="lead-name">${esc(p.payerName || p.userName)}</p>
        <span class="chip ${p.status === "pendente" ? "amber" : p.status === "confirmado" ? "green" : ""}">${esc(p.status)}</span>
        ${p.source === "cakto" ? '<span class="chip green">Cakto</span>' : p.source === "kiwify" ? '<span class="chip green">Kiwify</span>' : p.source === "mercado-pago" ? '<span class="chip">Mercado Pago</span>' : ""}
      </div>
      <p class="small" style="margin:4px 0">Conta: ${esc(p.userName)} · ${esc(p.userEmail)}</p>
      <p class="small" style="margin:2px 0">Plano ${planName(p.tier)}${p.material ? " + material Como vender sites com IA" : ""} · <b>${brl(p.totalCents / 100)}</b></p>
      ${p.payerPhone ? `<p class="small" style="margin:2px 0">Celular de quem pagou: ${esc(p.payerPhone)}</p>` : ""}
      <p class="small muted" style="margin:2px 0">Pedido em ${esc(fmtDate(p.createdAt))}${p.decidedAt ? ` · decidido em ${esc(fmtDate(p.decidedAt))}` : ""}</p>
      ${p.status === "pendente" ? `
        <p class="small">Confira no extrato do seu banco: nome de quem pagou, valor de ${brl(p.totalCents / 100)} e o horário do pedido.</p>
        <div class="row">
          <button type="button" class="btn btn-green" data-confirm="${p.id}">Confirmar pagamento e liberar</button>
          <button type="button" class="btn btn-danger" data-reject="${p.id}">Recusar</button>
        </div>` : ""}
    </article>`;
  content.innerHTML = `
      ${pending.length ? pending.map(payCard).join("") : `<section class="card"><p style="margin:0">Nenhum pedido aguardando confirmação.</p></section>`}
      ${decided.length ? `<h2 class="font-display" style="font-size:18px;margin:18px 0 10px">Pedidos já decididos</h2>${decided.map(payCard).join("")}` : ""}`;
  root().querySelectorAll("[data-confirm]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (b.dataset.confirm2 !== "1") { b.dataset.confirm2 = "1"; b.textContent = "Tem certeza? Toque de novo para liberar"; return; }
      try { await post(`/api/admin/payments/${b.getAttribute("data-confirm")}/confirm`); toast("Pagamento confirmado e plano liberado."); screenAdmin("pagamentos"); }
      catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-reject]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (b.dataset.confirm2 !== "1") { b.dataset.confirm2 = "1"; b.textContent = "Tem certeza? Toque de novo para recusar"; return; }
      try { await post(`/api/admin/payments/${b.getAttribute("data-reject")}/reject`); toast("Pedido recusado."); screenAdmin("pagamentos"); }
      catch (e) { toast(e.message); }
    }),
  );
}

async function renderAdminUsers(content) {
  const usersData = await api("/api/admin/users");
  content.innerHTML = `
      <section class="card">
        <table class="users"><thead><tr><th>Conta</th><th>Plano</th><th></th></tr></thead>
        <tbody>
          ${usersData.users.map((u) => `
            <tr>
              <td><b>${esc(u.name)}</b><br><span class="muted">${esc(u.email)}</span><br><span class="muted">desde ${esc(fmtDate(u.createdAt))}</span>${u.isAdmin ? '<br><span class="chip green">Administrador</span>' : ""}</td>
              <td>${u.plan === "active" ? `Ativo (${planName(u.planTier)})${u.planExpiresAt ? `<br><span class="muted">até ${esc(fmtDate(u.planExpiresAt))}</span>` : ""}` : u.planExpired ? `<span class="chip amber">Plano vencido</span>` : "Teste grátis"}</td>
              <td>
                ${u.plan !== "active" ? `<button type="button" class="btn btn-ghost small" data-activate-start="${u.id}">Liberar Start</button>
                <button type="button" class="btn btn-navy small" data-activate="${u.id}">Liberar Pro</button>
                <button type="button" class="btn btn-ghost small" data-activate-ultra="${u.id}">Liberar Ultra</button>
                <button type="button" class="btn btn-ghost small" data-activate-mega="${u.id}">Liberar Mega</button>
                <button type="button" class="btn btn-ghost small" data-activate-master="${u.id}">Liberar Master</button>`
                : `<button type="button" class="btn btn-danger small" data-revoke="${u.id}">Voltar ao teste</button>`}
              </td>
            </tr>`).join("")}
        </tbody></table>
      </section>`;
  root().querySelectorAll("[data-activate-start]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/admin/users/${b.getAttribute("data-activate-start")}/activate`, { tier: "start" }); toast("Plano Start liberado."); screenAdmin("usuarios"); }
      catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-activate]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/admin/users/${b.getAttribute("data-activate")}/activate`, { tier: "pro" }); toast("Plano Pro liberado."); screenAdmin("usuarios"); }
      catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-activate-ultra]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/admin/users/${b.getAttribute("data-activate-ultra")}/activate`, { tier: "ultra" }); toast("Plano Ultra liberado."); screenAdmin("usuarios"); }
      catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-activate-mega]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/admin/users/${b.getAttribute("data-activate-mega")}/activate`, { tier: "mega" }); toast("Plano Mega liberado."); screenAdmin("usuarios"); }
      catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-activate-master]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/admin/users/${b.getAttribute("data-activate-master")}/activate`, { tier: "master" }); toast("Plano Master liberado."); screenAdmin("usuarios"); }
      catch (e) { toast(e.message); }
    }),
  );
  root().querySelectorAll("[data-revoke]").forEach((b) =>
    b.addEventListener("click", async () => {
      try { await post(`/api/admin/users/${b.getAttribute("data-revoke")}/revoke`); toast("Conta voltou ao teste grátis."); screenAdmin("usuarios"); }
      catch (e) { toast(e.message); }
    }),
  );
}

async function renderAdminSupport(content) {
  const data = await api("/api/admin/support");
  content.innerHTML = data.threads.length
    ? `<p class="muted small" style="margin-top:0">Conversas de suporte de todos os usuários. Responda aqui dentro do app.</p>` + data.threads.map((t) => supportThreadCard(t, { showUser: true })).join("")
    : `<section class="card"><p style="margin:0">Nenhuma mensagem de suporte ainda.</p></section>`;
  bindSupportThreads(() => screenAdmin("suporte"));
}

// ---------- início ----------

(async function boot() {
  captureReferralLink();
  if (handleGoogleReturn()) return;
  if (token && user) {
    // Sessão salva: se a conta ainda não fez o onboarding, mostra a tela
    // de configuração inicial em vez do app (o /api/me logo abaixo
    // confirma o estado no servidor e corrige se já estiver concluído).
    if (user.onboardingDone === false) showOnboarding(); else showApp();
    try {
      const me = await api("/api/me");
      user = { id: me.user.id, name: me.user.name, email: me.user.email, isAdmin: me.user.isAdmin, displayName: me.user.displayName ?? null, onboardingDone: me.user.onboardingDone };
      localStorage.setItem(USER_KEY, JSON.stringify(user));
      if (me.user.onboardingDone === false) showOnboarding(); else { renderShell(); renderScreen(); }
      // Sessão restaurada: se a pessoa chegou por um link de indicação,
      // resgata a indicação agora.
      claimPendingReferral();
    } catch { /* a api já deslogou se a sessão venceu */ }
  } else if (new URLSearchParams(location.search).get("cadastro") === "1") {
    // Deep link (link da bio do Instagram): ?cadastro=1 abre a tela de criar
    // conta direto em modo cadastro, sem passar pela landing. Os botões da
    // landing põem authMode="login", por isso o modo register é forçado aqui.
    // Logado, o parâmetro é ignorado: o if acima já levou para o app.
    authMode = "register";
    showAuth();
  } else {
    showLanding();
  }
})();
