// WebHunter — servidor comum da versão "site de verdade".
// Usado no computador e nas hospedagens com servidor fixo (Render,
// Railway, Docker/VPS): `node server/index.mjs`.
// Na Vercel quem responde é a função serverless api/index.js, que usa o
// mesmo aplicativo (server/handler.mjs) e o mesmo banco (server/db.mjs).
// Configuração por variáveis de ambiente (veja .env.example e GUIA-PUBLICACAO.md):
//   PORT, PUBLIC_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, DATABASE_URL, DATA_DIR
import { createServer } from "node:http";
import { handleRequest, dbModeLabel } from "./handler.mjs";
import { ensureDb, dbInfo } from "./db.mjs";

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";

const server = createServer((req, res) => {
  void handleRequest(req, res);
});

await ensureDb();
const info = dbInfo();
server.listen(PORT, () => {
  console.log(
    `WebHunter no ar na porta ${PORT} (banco: ${dbModeLabel()}; catálogo: ${info.catalogTotal} empresas, ${info.catalogInserted} novas).`,
  );
  if (!PUBLIC_URL) console.log("Aviso: PUBLIC_URL não definida. Defina o endereço público para o login com Google funcionar.");
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) console.log("Aviso: GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET não definidos: o botão do Google fica desligado.");
});
