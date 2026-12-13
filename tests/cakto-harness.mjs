// Harness local da integração Cakto (não vai para o ZIP nem para o ar).
//
// Sobe o servidor com um SQLite temporário e testa, por HTTP de verdade:
//  - o vetor de assinatura HMAC-SHA256 (documentado abaixo, construído a
//    partir do exemplo oficial da Cakto em docs.cakto.com.br — o relatório
//    não traz um vetor fixo pronto, então este foi calculado com o segredo
//    de exemplo da própria documentação e verificado aqui);
//  - o checkout sem configuração (400) e com configuração (URL + prefill +
//    callback com o id do usuário);
//  - a liberação do plano por 30 dias via webhook (V1 e V2);
//  - a idempotência (reenvio do mesmo evento não duplica);
//  - a recusa de assinatura inválida/ausente e de timestamp velho (401);
//  - a revogação do plano por reembolso (principal e só o kit);
//  - o pedido sem conta identificável (registrado, sem liberar);
//  - o pedido de order bump (kit) amarrado ao principal, inclusive quando
//    o bump chega antes do principal;
//  - que a tela de pagamento mostra "Pagar com a Cakto" e não mostra mais
//    o checkout da Kiwify nem do Mercado Pago.
//
// Uso: node tests/cakto-harness.mjs   (a partir de standalone/)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3460;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), "webhunter-cakto-"));

const TEST_SECRET = "cakto-segredo-de-teste";
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function req(method, path, { token, body, raw, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined || raw !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* corpo não-JSON */ }
  return { status: res.status, json, text };
}

// Assinatura oficial da Cakto: HMAC-SHA256 com o segredo do webhook sobre
// `{timestamp}.{corpo cru}`, enviada como `v1=<hex>` no header
// X-Cakto-Signature, com X-Cakto-Timestamp em segundos.
function sign(rawBody, secret, timestamp) {
  const ts = timestamp !== undefined ? timestamp : String(Math.floor(Date.now() / 1000));
  const hex = createHmac("sha256", secret).update(`${ts}.`).update(rawBody, "utf8").digest("hex");
  return { signature: `v1=${hex}`, timestamp: ts };
}
async function webhook(bodyObj, { secret = TEST_SECRET, timestamp, signature } = {}) {
  const rawBody = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
  const signed = signature !== undefined
    ? { signature, timestamp: timestamp !== undefined ? timestamp : String(Math.floor(Date.now() / 1000)) }
    : sign(rawBody, secret, timestamp);
  return req("POST", "/api/cakto/webhook", {
    raw: rawBody,
    headers: { "X-Cakto-Timestamp": signed.timestamp, "X-Cakto-Signature": signed.signature },
  });
}

function orderBody(overrides = {}) {
  return {
    secret: "b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37",
    event: "purchase_approved",
    data: {
      id: "11111111-1111-4111-8111-111111111111",
      refId: "MAIN1",
      status: "paid",
      offer_type: "main",
      callback: "",
      amount: 19.0,
      customer: { name: "Comprador Teste", email: "comprador@teste.local", phone: "5531999999999" },
      product: { id: "prod-pro", name: "WebHunter Pro" },
      offer: { id: "TESTEPRO", price: 19.0 },
      ...overrides,
    },
  };
}

const server = spawn("node", ["server/index.mjs"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR, PUBLIC_URL: BASE },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverOut = "";
server.stdout.on("data", (d) => { serverOut += d; });
server.stderr.on("data", (d) => { serverOut += d; });

async function waitReady() {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/`);
      if (r.status === 200) return;
    } catch { /* ainda subindo */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`servidor não subiu em 150s. Saída:\n${serverOut}`);
}

try {
  await waitReady();
  check("servidor subiu (SQLite temporário)", true);

  // --- contas: a primeira é administradora ---
  const admin = await req("POST", "/api/register", { body: { name: "Admin Teste", email: "admin@teste.local", password: "Teste1234" } });
  assert(admin.status === 200, `registro do admin falhou: ${admin.text}`);
  const adminToken = admin.json.token;
  check("conta admin criada", true);

  const buyer = await req("POST", "/api/register", { body: { name: "Comprador Teste", email: "comprador@teste.local", password: "Compra1234" } });
  assert(buyer.status === 200, `registro do comprador falhou: ${buyer.text}`);
  const buyerToken = buyer.json.token;
  const buyerId = buyer.json.user.id;
  check("conta compradora criada", true, `id=${buyerId}`);

  // --- T1: vetor de assinatura HMAC-SHA256 ---
  // Vetor próprio, documentado: corpo = o exemplo oficial de
  // purchase_approved da docs da Cakto (docs.cakto.com.br/conceitos/
  // webhooks.md), compactado; segredo = o segredo de exemplo do mesmo
  // documento ("b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37"); timestamp fixo
  // 1765065600 (2025-12-07T00:00:00Z). A assinatura abaixo foi calculada
  // com: HMAC-SHA256(segredo, "1765065600." + corpo).
  const vectorBody = '{"secret":"b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37","event":"purchase_approved","data":{"id":"b3df956e-1998-4322-b091-ac0c54f7b4ba","refId":"4852F91","status":"paid","offer_type":"main","callback":"8f31c9e7","amount":5.0,"customer":{"name":"John Doe","email":"john.doe@example.com"},"product":{"id":"cd287b31-d4b7-4e94-858a-96e05ce2f4a2","name":"Produto Teste"},"offer":{"id":"a8BcHrY","price":5.0}}}';
  const vectorSig = "e0cd9d946f5d00b9cc073f98e4aecfcc5df74d16c53d0832808ba08e2ea4c3c7";
  const recomputed = createHmac("sha256", "b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37").update("1765065600.").update(vectorBody, "utf8").digest("hex");
  check("vetor HMAC-SHA256 documentado confere", recomputed === vectorSig, `esperado=${vectorSig.slice(0, 12)}… calculado=${recomputed.slice(0, 12)}…`);

  // --- checkout sem configuração ---
  const unconf = await req("GET", "/api/cakto/checkout?tier=pro", { token: buyerToken });
  check("checkout sem configuração devolve 400", unconf.status === 400, `status=${unconf.status}`);

  // --- configura a Cakto (segredo de teste + links fictícios) ---
  const save = await req("POST", "/api/admin/cakto/settings", {
    token: adminToken,
    body: {
      webhookSecret: TEST_SECRET,
      checkoutPro: "https://pay.cakto.com.br/TESTEPRO",
      checkoutProKit: "",
      checkoutUltra: "https://pay.cakto.com.br/TESTEULTRA",
      checkoutUltraKit: "",
      productPro: "prod-pro",
      productProKit: "prod-pro-kit",
      productUltra: "prod-ultra",
      productUltraKit: "prod-ultra-kit",
      password: "Teste1234",
    },
  });
  assert(save.status === 200, `salvar config Cakto falhou: ${save.text}`);
  check("configuração da Cakto salva", true);

  // --- checkout com material sem link de kit: cai no order bump ---
  const co1 = await req("GET", "/api/cakto/checkout?tier=pro&material=1", { token: buyerToken });
  check(
    "checkout Pro+kit sem link de kit usa o link do Pro e avisa order bump",
    co1.status === 200 && co1.json.url.startsWith("https://pay.cakto.com.br/TESTEPRO") && co1.json.kitViaOrderBump === true,
    `status=${co1.status} url=${co1.json?.url} bump=${co1.json?.kitViaOrderBump}`,
  );
  const co1url = new URL(co1.json.url);
  check(
    "checkout pré-preenche e-mail/nome e amarra a conta (callback)",
    co1url.searchParams.get("email") === "comprador@teste.local" &&
    co1url.searchParams.get("name") === "Comprador Teste" &&
    co1url.searchParams.get("callback") === String(buyerId),
    co1.json.url,
  );

  // --- com links de kit, usa o link do kit ---
  const save2 = await req("POST", "/api/admin/cakto/settings", {
    token: adminToken,
    body: {
      webhookSecret: TEST_SECRET,
      checkoutPro: "https://pay.cakto.com.br/TESTEPRO",
      checkoutProKit: "https://pay.cakto.com.br/TESTEPROKIT",
      checkoutUltra: "https://pay.cakto.com.br/TESTEULTRA",
      checkoutUltraKit: "https://pay.cakto.com.br/TESTEULTRAKIT",
      productPro: "prod-pro",
      productProKit: "prod-pro-kit",
      productUltra: "prod-ultra",
      productUltraKit: "prod-ultra-kit",
      password: "Teste1234",
    },
  });
  assert(save2.status === 200, `salvar config com kits falhou: ${save2.text}`);
  const co2 = await req("GET", "/api/cakto/checkout?tier=ultra&material=1", { token: buyerToken });
  check(
    "checkout Ultra+kit usa o link do kit",
    co2.status === 200 && co2.json.url.startsWith("https://pay.cakto.com.br/TESTEULTRAKIT") && co2.json.kitViaOrderBump === false,
    `url=${co2.json?.url}`,
  );

  // --- pedido aprovado via callback + id do produto → libera o Pro por 30 dias ---
  const bodyPro = orderBody({ id: "11111111-1111-4111-8111-111111111111", refId: "MAIN1", callback: String(buyerId) });
  const w2 = await webhook(bodyPro);
  check("webhook de pedido aprovado aceito (200)", w2.status === 200, `status=${w2.status} ${w2.text.slice(0, 120)}`);
  const me2 = await req("GET", "/api/me", { token: buyerToken });
  const exp = Date.parse(me2.json.user.planExpiresAt);
  check(
    "plano Pro liberado por 30 dias",
    me2.json.user.plan === "active" && me2.json.user.planTier === "pro" && exp > Date.now() + 29 * 86400_000 && exp <= Date.now() + 30 * 86400_000 + 300_000,
    `plan=${me2.json.user.plan} tier=${me2.json.user.planTier}`,
  );
  const pays2 = await req("GET", "/api/admin/payments", { token: adminToken });
  const ck2 = pays2.json.payments.filter((p) => p.source === "cakto");
  check(
    "venda registrada no admin (confirmado, Cakto, R$ 19,00)",
    ck2.length === 1 && ck2[0].status === "confirmado" && ck2[0].totalCents === 1900 && ck2[0].tier === "pro",
    `vendas cakto=${ck2.length}`,
  );

  // --- reenvio do mesmo evento não duplica ---
  const w3 = await webhook(bodyPro);
  const pays3 = await req("GET", "/api/admin/payments", { token: adminToken });
  const ck3 = pays3.json.payments.filter((p) => p.source === "cakto");
  check("reenvio idempotente (200 e sem duplicar a venda)", w3.status === 200 && ck3.length === 1, `status=${w3.status} vendas=${ck3.length}`);

  // --- assinatura inválida, ausente e sem segredo configurado ---
  const w4 = await webhook(bodyPro, { signature: `v1=${"00".repeat(32)}` });
  check("assinatura inválida devolve 401", w4.status === 401, `status=${w4.status}`);
  const w5 = await req("POST", "/api/cakto/webhook", { raw: JSON.stringify(bodyPro) });
  check("webhook sem assinatura devolve 401", w5.status === 401, `status=${w5.status}`);
  // Assinatura válida, mas com timestamp de 1 hora atrás: fora da
  // tolerância de 5 minutos do exemplo oficial da Cakto.
  const staleTs = String(Math.floor(Date.now() / 1000) - 3600);
  const wStale = await webhook(bodyPro, { timestamp: staleTs });
  check("timestamp velho devolve 401", wStale.status === 401, `status=${wStale.status} ${wStale.text.slice(0, 100)}`);
  const me5 = await req("GET", "/api/me", { token: buyerToken });
  check("assinaturas recusadas não mudam o plano", me5.json.user.plan === "active", `plan=${me5.json.user.plan}`);

  // --- rota -raw (alvo do repassador Web-standard api/cakto/webhook.js) ---
  // Na Vercel o repassador entrega os bytes exatos como text/plain; aqui o
  // servidor local (node:http) lê o fluxo do mesmo jeito, então este teste
  // prova o registro da rota e o HMAC sobre o corpo cru via text/plain.
  const rawBodyRefused = JSON.stringify({
    secret: "b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37",
    event: "purchase_refused",
    data: {
      id: "88888888-8888-4888-8888-888888888888",
      refId: "RAW1",
      status: "refused",
      offer_type: "main",
      callback: "",
      amount: 19.0,
      customer: { name: "Comprador Teste", email: "comprador@teste.local" },
      product: { id: "prod-pro", name: "WebHunter Pro" },
      offer: { id: "TESTEPRO", price: 19.0 },
    },
  });
  const signedRaw = sign(rawBodyRefused, TEST_SECRET);
  const wRawRes = await fetch(`${BASE}/api/cakto/webhook-raw`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      "X-Cakto-Timestamp": signedRaw.timestamp,
      "X-Cakto-Signature": signedRaw.signature,
    },
    body: rawBodyRefused,
  });
  const wRawText = await wRawRes.text();
  const ckRaw = await req("GET", "/api/admin/cakto", { token: adminToken });
  const rawRow = ckRaw.json.orders.find((o) => o.orderId === "88888888-8888-4888-8888-888888888888");
  check(
    "rota -raw aceita webhook assinado como text/plain (200, registrado ignorado)",
    wRawRes.status === 200 && rawRow?.status === "ignorado",
    `status=${wRawRes.status} registro=${rawRow?.status} ${wRawText.slice(0, 80)}`,
  );

  // --- order bump (kit) amarrado ao principal ---
  const bumpBody = orderBody({
    id: "44444444-4444-4444-8444-444444444444",
    refId: "BUMP1",
    offer_type: "orderbump",
    parent_order: "MAIN1",
    callback: String(buyerId),
    amount: 10.0,
    product: { id: "prod-kit", name: "Como vender sites com IA" },
    offer: { id: "TESTEKIT", price: 10.0 },
  });
  const wBump = await webhook(bumpBody);
  const meBump = await req("GET", "/api/me", { token: buyerToken });
  const paysBump = await req("GET", "/api/admin/payments", { token: adminToken });
  const kitSale = paysBump.json.payments.find((p) => p.source === "cakto" && p.material === true && p.totalCents === 1000);
  check(
    "order bump libera o kit e registra a venda do kit (R$ 10,00)",
    wBump.status === 200 && meBump.json.user.planMaterial === true && kitSale?.status === "confirmado" && kitSale?.tier === "pro",
    `status=${wBump.status} material=${meBump.json.user.planMaterial} venda-kit=${kitSale ? "sim" : "não"}`,
  );

  // --- bump que chega antes do principal fica pendente e libera depois ---
  const bumpEarly = orderBody({
    id: "55555555-5555-4555-8555-555555555555",
    refId: "BUMP2",
    offer_type: "orderbump",
    parent_order: "MAIN2",
    callback: String(buyerId),
    amount: 10.0,
    product: { id: "prod-kit", name: "Como vender sites com IA" },
    offer: { id: "TESTEKIT", price: 10.0 },
  });
  const wEarly = await webhook(bumpEarly);
  const ckEarly = await req("GET", "/api/admin/cakto", { token: adminToken });
  const earlyRow = ckEarly.json.orders.find((o) => o.orderId === "55555555-5555-4555-8555-555555555555");
  check(
    "bump sem principal fica pendente-principal (não perde a venda)",
    wEarly.status === 200 && earlyRow?.status === "pendente-principal",
    `status=${wEarly.status} registro=${earlyRow?.status}`,
  );
  // O principal chega depois, identificado só pelo e-mail (sem callback).
  const bodyUltra = orderBody({
    id: "22222222-2222-4222-8222-222222222222",
    refId: "MAIN2",
    callback: "",
    amount: 34.9,
    product: { id: "prod-ultra", name: "WebHunter Ultra" },
    offer: { id: "TESTEULTRA", price: 34.9 },
  });
  const wUltra = await webhook(bodyUltra);
  const meUltra = await req("GET", "/api/me", { token: buyerToken });
  const ckUltra = await req("GET", "/api/admin/cakto", { token: adminToken });
  const earlyAfter = ckUltra.json.orders.find((o) => o.orderId === "55555555-5555-4555-8555-555555555555");
  check(
    "principal por e-mail libera o Ultra e o bump pendente libera junto",
    wUltra.status === 200 && meUltra.json.user.plan === "active" && meUltra.json.user.planTier === "ultra" &&
    meUltra.json.user.planMaterial === true && earlyAfter?.status === "processado",
    `status=${wUltra.status} plan=${meUltra.json.user.plan} tier=${meUltra.json.user.planTier} material=${meUltra.json.user.planMaterial} bump=${earlyAfter?.status}`,
  );

  // --- reembolso do principal revoga o plano e tira as vendas da receita ---
  const bodyRefund = {
    secret: "b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37",
    event: "refund",
    data: {
      id: "22222222-2222-4222-8222-222222222222",
      refId: "MAIN2",
      status: "refunded",
      offer_type: "main",
      customer: { email: "comprador@teste.local" },
      product: { id: "prod-ultra", name: "WebHunter Ultra" },
      offer: { id: "TESTEULTRA", price: 34.9 },
    },
  };
  const w6 = await webhook(bodyRefund);
  const me6 = await req("GET", "/api/me", { token: buyerToken });
  const pays6 = await req("GET", "/api/admin/payments", { token: adminToken });
  const ultraSale = pays6.json.payments.find((p) => p.source === "cakto" && p.tier === "ultra" && p.material === false);
  const ultraKit = pays6.json.payments.find((p) => p.source === "cakto" && p.tier === "ultra" && p.material === true);
  check(
    "reembolso revoga o plano e tira as vendas (principal + kit) da receita",
    w6.status === 200 && me6.json.user.plan === "trial" && me6.json.user.planMaterial === false &&
    ultraSale?.status === "reembolsado" && ultraKit?.status === "reembolsado",
    `status=${w6.status} plan=${me6.json.user.plan} venda=${ultraSale?.status} kit=${ultraKit?.status}`,
  );

  // --- Webhook V2: principal + bump num único array ---
  const v2Body = {
    secret: "b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37",
    event: "purchase_approved",
    data: [
      {
        id: "66666666-6666-4666-8666-666666666666",
        refId: "MAIN3",
        status: "paid",
        offer_type: "main",
        callback: String(buyerId),
        amount: 19.0,
        customer: { name: "Comprador Teste", email: "comprador@teste.local" },
        product: { id: "prod-pro", name: "WebHunter Pro" },
        offer: { id: "TESTEPRO", price: 19.0 },
      },
      {
        id: "77777777-7777-4777-8777-777777777777",
        refId: "BUMP3",
        status: "paid",
        offer_type: "orderbump",
        parent_order: "MAIN3",
        callback: String(buyerId),
        amount: 10.0,
        customer: { name: "Comprador Teste", email: "comprador@teste.local" },
        product: { id: "prod-kit", name: "Como vender sites com IA" },
        offer: { id: "TESTEKIT", price: 10.0 },
      },
    ],
  };
  const wV2 = await webhook(v2Body);
  const meV2 = await req("GET", "/api/me", { token: buyerToken });
  const ckV2 = await req("GET", "/api/admin/cakto", { token: adminToken });
  const main3 = ckV2.json.orders.find((o) => o.orderId === "66666666-6666-4666-8666-666666666666");
  const bump3 = ckV2.json.orders.find((o) => o.orderId === "77777777-7777-4777-8777-777777777777");
  check(
    "webhook V2 (data em array) libera plano + kit numa só entrega",
    wV2.status === 200 && meV2.json.user.plan === "active" && meV2.json.user.planTier === "pro" &&
    meV2.json.user.planMaterial === true && main3?.status === "processado" && bump3?.status === "processado",
    `status=${wV2.status} plan=${meV2.json.user.plan} material=${meV2.json.user.planMaterial} principal=${main3?.status} bump=${bump3?.status}`,
  );

  // --- reembolso só do kit: tira o material e mantém o plano ---
  const bumpRefund = {
    secret: "b3f1a9c2-7b4d-4a8e-9f01-2c6d5b8a4e37",
    event: "refund",
    data: {
      id: "77777777-7777-4777-8777-777777777777",
      refId: "BUMP3",
      status: "refunded",
      offer_type: "orderbump",
      parent_order: "MAIN3",
      customer: { email: "comprador@teste.local" },
      product: { id: "prod-kit", name: "Como vender sites com IA" },
      offer: { id: "TESTEKIT", price: 10.0 },
    },
  };
  const wBumpRefund = await webhook(bumpRefund);
  const meBumpRefund = await req("GET", "/api/me", { token: buyerToken });
  check(
    "reembolso só do kit tira o material e mantém o plano",
    wBumpRefund.status === 200 && meBumpRefund.json.user.plan === "active" && meBumpRefund.json.user.planMaterial === false,
    `status=${wBumpRefund.status} plan=${meBumpRefund.json.user.plan} material=${meBumpRefund.json.user.planMaterial}`,
  );

  // --- pedido aprovado sem conta identificável ---
  const bodyGhost = orderBody({
    id: "33333333-3333-4333-8333-333333333333",
    refId: "GHOST1",
    callback: "",
    amount: 34.9,
    customer: { name: "Fantasma", email: "ninguem@teste.local" },
    product: { id: "prod-ultra", name: "WebHunter Ultra" },
    offer: { id: "TESTEULTRA", price: 34.9 },
  });
  const w7 = await webhook(bodyGhost);
  const ckAdmin = await req("GET", "/api/admin/cakto", { token: adminToken });
  const ghost = ckAdmin.json.orders.find((o) => o.orderId === "33333333-3333-4333-8333-333333333333");
  check(
    "pedido sem conta fica registrado como sem-conta (200, sem liberar)",
    w7.status === 200 && ghost?.status === "sem-conta",
    `status=${w7.status} registro=${ghost?.status}`,
  );

  // --- tela de pagamento mostra a Cakto, não Kiwify nem Mercado Pago ---
  const appJs = await (await fetch(`${BASE}/app.js`)).text();
  check(
    "app.js abre o checkout da Cakto e não gera mais Pix do Mercado Pago nem checkout da Kiwify",
    appJs.includes("/api/cakto/checkout") && appJs.includes("Pagar com a Cakto") &&
    !appJs.includes("/api/kiwify/checkout") && !appJs.includes("Pagar com a Kiwify") &&
    !appJs.includes("/api/mp/pix") && !appJs.includes("mp-generate") && !appJs.includes("Pagar pelo Mercado Pago"),
    "",
  );

  // --- endpoint do admin ---
  check(
    "admin vê a Cakto configurada e os pedidos",
    ckAdmin.json.configured === true &&
    ckAdmin.json.webhookUrl === `${BASE}/api/cakto/webhook` &&
    ckAdmin.json.orders.length >= 8,
    `configured=${ckAdmin.json.configured} pedidos=${ckAdmin.json.orders.length}`,
  );
} catch (e) {
  check(`ERRO no harness: ${e.message}`, false, e.stack?.split("\n").slice(0, 3).join(" | "));
} finally {
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 500));
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* tmp */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} testes passaram.`);
process.exit(failed.length ? 1 : 0);
