// WebHunter na Vercel: esta é a função serverless que responde por
// /api/* e /auth/* (o vercel.json faz o redirecionamento interno para cá).
// As telas (pasta public/) são servidas pela própria Vercel como arquivos
// estáticos. O aplicativo é o mesmo do servidor comum
// (server/handler.mjs); o banco, na Vercel, é o Postgres da variável
// DATABASE_URL (veja o GUIA-PUBLICACAO.md).
import { handleRequest } from "../server/handler.mjs";

// Desligar o parse automático de corpo da Vercel: sem isso, o corpo JSON
// chega pré-analisado como objeto em req.body e o corpo cru se perde — e
// os webhooks da Cakto (HMAC-SHA256) e da Kiwify (HMAC-SHA1) validam a
// assinatura sobre os bytes exatos recebidos (req.rawBody). Com o parse
// ligado, TODO webhook JSON era recusado com 401 antes mesmo de conferir
// a assinatura. Com ele desligado, o corpo chega como fluxo e o readBody
// em server/handler.mjs lê os bytes crus e guarda em req.rawBody.
export const config = { api: { bodyParser: false } };

export default handleRequest;
