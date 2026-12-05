// WebHunter na Vercel: esta é a função serverless que responde por
// /api/* e /auth/* (o vercel.json faz o redirecionamento interno para cá).
// As telas (pasta public/) são servidas pela própria Vercel como arquivos
// estáticos. O aplicativo é o mesmo do servidor comum
// (server/handler.mjs); o banco, na Vercel, é o Postgres da variável
// DATABASE_URL (veja o GUIA-PUBLICACAO.md).
import { handleRequest } from "../server/handler.mjs";

export default handleRequest;
