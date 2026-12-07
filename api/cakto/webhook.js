// WebHunter na Vercel: repassador do webhook da Cakto (formato Web-standard).
//
// Por que existe: no formato legado (req, res) a Vercel sempre pré-analisa
// corpos JSON e não há como desligar — a opção `api.bodyParser: false` não
// é implementada no @vercel/node 36 (o builder/launcher publicado não tem
// essa opção). O HMAC-SHA256 da Cakto é calculado sobre os bytes exatos
// recebidos, então o corpo pré-analisado quebra a verificação e todo
// webhook JSON era recusado com 401 antes mesmo de conferir a assinatura.
//
// Esta função, no formato Web-standard, recebe o Request original e lê os
// bytes exatos com `request.text()` antes de qualquer parse, repassando-os
// como text/plain para o handler interno (/api/cakto/webhook-raw), onde o
// corpo chega como fluxo, o readBody guarda o corpo cru e o HMAC confere.
//
// A URL pública não muda (/api/cakto/webhook): um arquivo em `api/` tem
// precedência sobre o rewrite do vercel.json no roteamento da Vercel. A
// rota -raw é necessária porque, se o repassador postasse de volta em
// /api/cakto/webhook, cairia nele mesmo em loop. Sem segredo aqui e sem
// acesso a banco — a verificação de assinatura continua no handler interno.
export async function POST(request) {
  const raw = await request.text();
  const timestamp = request.headers.get("x-cakto-timestamp") ?? "";
  const signature = request.headers.get("x-cakto-signature") ?? "";
  let inner;
  try {
    inner = await fetch("https://webhunter-six.vercel.app/api/cakto/webhook-raw", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Cakto-Timestamp": timestamp,
        "X-Cakto-Signature": signature,
      },
      body: raw,
    });
  } catch {
    return new Response(JSON.stringify({ error: "Falha ao repassar o webhook." }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
  const body = await inner.text();
  return new Response(body, {
    status: inner.status,
    headers: { "Content-Type": inner.headers.get("content-type") ?? "application/json" },
  });
}
