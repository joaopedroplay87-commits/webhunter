// WebHunter na Vercel: esta é a função serverless que responde por
// /api/* e /auth/* (o vercel.json faz o redirecionamento interno para cá).
// As telas (pasta public/) são servidas pela própria Vercel como arquivos
// estáticos. O aplicativo é o mesmo do servidor comum
// (server/handler.mjs); o banco, na Vercel, é o Postgres da variável
// DATABASE_URL (veja o GUIA-PUBLICACAO.md).
import { handleRequest } from "../server/handler.mjs";

// Aviso: `api.bodyParser: false` NÃO desliga o parse automático de corpo
// neste projeto — o @vercel/node 36 não implementa essa opção no
// builder/launcher, então ela é ignorada e o corpo JSON continua chegando
// pré-analisado aqui (foi o que quebrou os webhooks da Cakto/Kiwify com
// 401). O corpo cru dos webhooks é preservado por outro caminho: o
// repassador Web-standard em api/cakto/webhook.js lê os bytes exatos com
// request.text() e os entrega como text/plain em /api/cakto/webhook-raw.
// Esta exportação fica só como documentação da intenção.
export const config = { api: { bodyParser: false } };

export default handleRequest;
