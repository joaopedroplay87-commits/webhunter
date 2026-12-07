# WebHunter — pagamento pela Cakto

O pagamento do WebHunter agora é feito pela **Cakto** (antes era a Kiwify).
O cliente paga no checkout da Cakto e o Pix é recebido **no nome da Cakto**,
não no nome pessoal do dono. Quando o pagamento é aprovado, a Cakto avisa o
WebHunter por webhook e o plano libera sozinho por 30 dias.

Taxa no Pix: **0% + R$ 2,49 por venda aprovada** (sem mensalidade). Líquido
por venda no Pix: Pro R$ 17,41 · Ultra R$ 32,41 · kit R$ 7,51.

O código da Kiwify continua inteiro no pacote como alternativa desativada
(rotas `/api/kiwify/*` em `server/handler.mjs`, tabelas `kiwify_*` em
`server/db.mjs` e a parte dela na aba Saldo), sem aparecer na tela de
pagamento — ver `KIWIFY-SETUP.md`. O do Mercado Pago também continua
guardado. Para voltar atrás, basta trocar a tela de pagamento de volta —
nada foi apagado.

## O que já está pronto no código

- Tela de pagamento (`public/app.js`, função `openPix`): escolhe Pro/Ultra +
  material e abre o checkout da Cakto com o e-mail e o nome da conta
  pré-preenchidos e o id do usuário em `callback` (para amarrar o pedido à
  conta mesmo se o comprador trocar o e-mail no checkout).
- Webhook `POST /api/cakto/webhook` (`server/handler.mjs`): valida a
  assinatura HMAC-SHA256 sobre o corpo cru (`X-Cakto-Signature: v1=<hmac>`,
  mensagem `{timestamp}.{corpo}`), com tolerância de 5 minutos e comparação
  em tempo constante; sem segredo configurado ou sem os headers, recusa
  tudo (falha fechada). É idempotente (não libera duas vezes o mesmo
  pedido); aceita Webhook V1 (`data` é um pedido) e V2 (`data` é um array
  com principal + bump); libera o plano por 30 dias quando
  `event = purchase_approved` e `data.status = "paid"`; revoga o plano em
  `refund` e `chargeback`; registra a venda em `payment_requests` (fonte
  `cakto`), então a aba Pagamentos e a Visão geral do admin contam as
  vendas da Cakto. O kit (order bump, `offer_type = "orderbump"`) é
  amarrado ao pedido principal pelo `parent_order` e libera o material na
  conta do principal; se o bump chegar antes do principal, fica como
  `pendente-principal` e libera sozinho quando o principal é processado.
- Admin (aba Saldo): seção Cakto no topo, com o status, a URL do webhook,
  o formulário para colar os links e o segredo (com senha), e a lista dos
  pedidos recebidos. O saque é feito no painel da Cakto, não no WebHunter.
- Tabelas novas (`server/db.mjs`, SQLite e Postgres): `cakto_settings` e
  `cakto_orders` (mesmo desenho das da Kiwify, mais `ref_id` e
  `parent_order` para amarrar o bump ao principal); coluna `source` em
  `payment_requests`.

## O que falta do João (nada disso existe ainda no código)

### 1. Criar a conta de produtor na Cakto

Cadastro grátis, sem mensalidade, com CPF (ou CNPJ) em
https://app.cakto.com.br/register. CPF/CNPJ, endereço e dados bancários
ficam na aba **Financeiro** do painel (não em "Meu Perfil"). Requisitos:
CPF ou CNPJ válido, conta bancária (corrente ou poupança) exatamente no
mesmo nome e documento, 18 anos completos. O documento informado no
cadastro não pode ser alterado depois. Dá para vender antes de verificar
a identidade; a verificação trava só o saque (passo 6).

### 2. Criar os produtos na Cakto (Produtos → Adicionar Produto)

Tipo de pagamento: **pagamento único** (valor mínimo R$ 5,00). Canal de
entrega: **"Área de membros externa"** (a Cakto avisa o WebHunter por
webhook para liberar o acesso; não usar o Cakto Members). Descrição com
no mínimo 100 caracteres.

Opção recomendada (3 produtos + order bump):

| Produto | Preço | Onde vai o link no WebHunter |
|---|---|---|
| WebHunter Pro | R$ 19,90 | Aba Saldo → "Checkout do Pro" |
| WebHunter Ultra | R$ 34,90 | Aba Saldo → "Checkout do Ultra" |
| Kit "Como vender sites com IA" | R$ 10,00 | Como order bump do Pro e do Ultra (não tem campo próprio) |

Para o kit: em cada produto principal, abra a aba **Order Bump** →
Adicionar → escolha o produto do kit e a oferta/preço, e personalize o
texto da chamada. No Pix, principal + bump são pagos num único código
copia-e-cola; no webhook o bump chega como pedido próprio. Nesse caso,
deixe os campos "Checkout do Pro + material" e "Checkout do Ultra +
material" vazios no WebHunter: o cliente marca o kit dentro do checkout
da Cakto.

Opção alternativa (4 produtos, liberação exata): criar também "WebHunter
Pro + material" (R$ 29,90) e "WebHunter Ultra + material" (R$ 44,90) como
produtos separados e colar os links deles nos campos "+ material". Nesse
caso o kit não precisa ser order bump.

Em ambos os casos, copie também o **ID de cada produto** (opcional, mas
recomendado: é a forma mais exata de o webhook saber qual plano liberar)
e cole nos campos "ID do produto ..." na aba Saldo. O link de cada
checkout está em "Ver Links" do produto, no formato
`https://pay.cakto.com.br/{id_da_oferta}`.

### 3. Criar o webhook na Cakto (Integrações → Webhooks)

- **URL:** `https://webhunter-six.vercel.app/api/cakto/webhook` (a mesma URL
  aparece na aba Saldo do admin, já pronta para copiar).
- **Produtos:** os 3 produtos do WebHunter (Pro, Ultra e kit). Atenção:
  o campo `products` é obrigatório — o webhook só recebe eventos dos
  produtos informados; produto criado depois precisa ser adicionado à
  mão.
- **Eventos:** `purchase_approved`, `refund`, `refund_requested`,
  `chargeback` e `purchase_refused` (o `pix_gerado` e o `pix_expirado`
  são opcionais).
- **Segredo:** a resposta da criação do webhook traz `id` e `secret` —
  guarde o `secret` e cole no campo "Segredo do webhook" na aba Saldo do
  WebHunter. Sem ele, o webhook recusa tudo (falha fechada).

### 4. Colar tudo no WebHunter (Administrador → Saldo → seção Cakto)

Campos: segredo do webhook, os links de checkout (2 ou 4, conforme a
opção escolhida) e os IDs dos produtos. Tudo com a senha de
administrador. O segredo nunca aparece inteiro em nenhuma tela (só os
últimos 4 caracteres).

### 5. Personalizar o checkout com a marca WebHunter (Checkout Builder)

Cores, logo WH, textos e nome do produto ("WebHunter Pro" /
"WebHunter Ultra"). Não foi localizado um campo separado de "nome da
loja" no checkout — a marca vai pelo nome do produto, pelo logo e, se
quiser, por domínio próprio. O checkout informa que "Cakto está
processando este pagamento para o vendedor."

### 6. Verificação de identidade (só para sacar)

Dá para vender antes, mas o saque só é liberado depois de verificar a
identidade na Cakto (Financeiro → Identidade), feita uma única vez,
depois da primeira venda. Documentos aceitos (PF): CNH (física ou
digital em PDF), RG físico/original, passaporte ou RNE/RNM, mais selfie
na hora, pelo celular (não aceitam foto de tela, xerox ou cópia). Conta
bancária para o saque tem que ser do mesmo titular do cadastro (CPF).

## Taxas e prazos (documentação oficial da Cakto)

- Taxa: **Pix 0% + R$ 2,49 por venda aprovada**; cartão 4,99% + R$ 2,49;
  sem mensalidade nem adesão. Líquido por venda no Pix: Pro R$ 17,41 ·
  Ultra R$ 32,41 · kit R$ 7,51 (cada pedido — principal e bump — é uma
  venda própria e paga a sua taxa).
- Liberação para saque: **Pix em D+1** (parte principal). Uma parte de
  cada venda fica retida como **reserva de segurança** (percentual do
  valor líquido, por um prazo) — percentual e prazo **são da conta** e
  aparecem no painel (Perfil → Taxas → "Taxas e Prazos"); os números
  "10% por 35 dias" vêm do llms.txt/blog da Cakto, não dos artigos
  atuais da ajuda — confirmar no painel antes de afirmar.
- Saque: no painel da Cakto (Financeiro → Saque), por transferência para
  a conta cadastrada no mesmo CPF/CNPJ; compensação em até 4 dias úteis
  (Termos de Uso). A taxa de saque **aparece na tela de saque** antes de
  confirmar — o valor de R$ 4,59 por saque circula em guias de terceiros
  e **não foi confirmado em fonte oficial direta**; confirmar na tela da
  conta antes de afirmar. "Saque por Pix" não foi confirmado — os Termos
  falam em transferência bancária.
- Reembolso: o comprador pode pedir em até **7 dias**; o webhook
  `refund` revoga o plano automaticamente. O evento `refund_requested`
  abre uma janela com `autoApproveAt` — se ninguém agir, o reembolso é
  efetivado sozinho.

## Atenções (não esconder do dono)

1. **O nome dele pode aparecer no checkout da Cakto.** A página diz
   "Cakto está processando este pagamento para o vendedor." e não foi
   localizado campo de "nome da loja" separado — a marca vai pelo nome do
   produto, logo e domínio. O que a Cakto resolve é o **recebedor do
   Pix** (é a Cakto, não ele). O nome "CAKTO PAY LTDA" como recebedor
   **não foi confirmado em fonte oficial da Cakto** (é corroborado por
   comprovantes de terceiros) — validar com um Pix real de teste, de
   valor baixo, antes de afirmar ao comprador. Se ele quiser que nem o
   checkout mostre o nome dele, só com CNPJ (MEI).
2. **Não existe sandbox na Cakto.** Para testar: o botão de enviar
   evento de teste no painel (Integrações → Webhooks) ou a API
   `POST /public_api/webhook/event_test/{id}/?event=purchase_approved`
   — atenção: o guia usa `?event=`, mas a OpenAPI do mesmo endpoint
   declara o parâmetro como `event_id`; se um falhar, testar o outro. O
   payload de teste é um exemplo fixo (traz vários meios de pagamento ao
   mesmo tempo) e serve para validar conectividade e o segredo. Venda
   real só com compra real (oferta de valor baixo + reembolso pelo
   painel).
3. **Resposta não-2xx não é retentada.** O timeout de resposta do
   webhook é de 8 segundos e a retentativa automática (até 5x) só
   acontece em falha de rede/timeout. Se o servidor responder com erro,
   a entrega é encerrada como falha; o reenvio é manual (painel ou API
   de `event_resend`). Por isso o webhook responde 2xx rápido e o
   processamento é idempotente por `data.id`.
4. O checkout da Cakto é uma página externa: o cliente sai do app, paga
   e volta. O plano libera sozinho em até alguns minutos (o webhook
   avisa o WebHunter); se demorar, o cliente fala com o suporte e o
   admin confirma manualmente na aba Pagamentos. O redirect
   pós-pagamento de volta ao app exige liberação do Compliance da Cakto
   por e-mail e **não** é a confirmação do pagamento — o webhook é a
   fonte da verdade.
5. O payload do webhook tem schema documentado, mas o pedido do kit só
   é identificado pelo `offer_type = "orderbump"` e pelo `parent_order`.
   Se um pedido aprovado chegar sem conta identificável, ele fica
   registrado na aba Saldo como `sem-conta` e o plano **não** libera
   sozinho — o admin libera manualmente na aba Pagamentos ou Usuários.
   Depois do primeiro pedido real, vale conferir em Integrações →
   Webhooks → histórico de entregas como veio o payload e ajustar os
   campos se preciso.

## Testes locais

`standalone/tests/cakto-harness.mjs` (não vai para o ZIP): sobe o servidor
com SQLite temporário e testa o vetor de assinatura HMAC-SHA256
(documentado no harness, construído a partir do exemplo oficial da
Cakto), o checkout sem configuração (400) e com configuração (URL +
prefill + callback), a liberação do plano por 30 dias (V1 e V2), a
idempotência (reenvio), a recusa de assinatura inválida/ausente e de
timestamp velho (401), a revogação por reembolso (principal e só o kit),
o pedido sem conta, o order bump amarrado ao principal (inclusive quando
o bump chega antes do principal) e que a tela de pagamento mostra
"Pagar com a Cakto". Rode com `node tests/cakto-harness.mjs` — 26/26 em
2026-12-07. O harness da Kiwify (`tests/kiwify-harness.mjs`) continua
passando (21/21) e confirma que o backend da Kiwify segue intacto.
