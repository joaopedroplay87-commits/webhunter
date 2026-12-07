# WebHunter — pagamento pela Kiwify (alternativa desativada)

> **A Kiwify não é mais o pagamento do WebHunter.** Desde 2026-12-06 o
> pagamento atual é a **Cakto** — ver `CAKTO-SETUP.md`. O que está abaixo
> continua valendo para o código da Kiwify, que segue inteiro no pacote
> como alternativa desativada (sem aparecer na tela de pagamento).

O pagamento do WebHunter era feito pela **Kiwify** (antes dela, pelo Mercado
Pago). O cliente pagava no checkout da Kiwify e o Pix era recebido **no nome da
Kiwify**, não no nome pessoal do dono. Quando o pagamento era aprovado, a
Kiwify avisava o WebHunter por webhook e o plano liberava sozinho por 30 dias.

O código do Mercado Pago continua inteiro no pacote como alternativa
desativada (rotas `/api/mp/*` em `server/handler.mjs`, tabelas `mp_*` em
`server/db.mjs` e a parte dele na aba Saldo), sem aparecer na tela de
pagamento. Para voltar atrás, basta trocar a tela de pagamento de volta —
nada do Mercado Pago foi apagado.

## O que já está pronto no código

- Tela de pagamento (`public/app.js`, função `openPix`): escolhe Pro/Ultra +
  material e abre o checkout da Kiwify com o e-mail da conta pré-preenchido.
- Webhook `POST /api/kiwify/webhook` (`server/handler.mjs`): valida a
  assinatura HMAC-SHA1 sobre o corpo cru, com o token do webhook; é
  idempotente (não libera duas vezes o mesmo pedido); libera o plano por 30
  dias quando `webhook_event_type = order_approved` e `order_status = paid`;
  revoga o plano em `order_refunded` e `chargeback`; registra a venda em
  `payment_requests` (fonte `kiwify`), então a aba Pagamentos e a Visão geral
  do admin contam as vendas da Kiwify.
- Admin (aba Saldo): seção Kiwify com o status, a URL do webhook, o
  formulário para colar os links e o segredo (com senha), e a lista dos
  pedidos recebidos. O saque é feito no painel da Kiwify, não no WebHunter.
- Tabelas novas (`server/db.mjs`, SQLite e Postgres): `kiwify_settings` e
  `kiwify_orders`; coluna `source` em `payment_requests`.

## O que falta do João (nada disso existe ainda no código)

A conta de produtor na Kiwify já foi criada (joaopedroplay87@gmail.com,
e-mail confirmado). Falta:

### 1. Criar os produtos na Kiwify (Produtos → Criar produto)

Tipo de pagamento: **pagamento único**. Formato de entrega: **"Quero apenas
aceitar pagamentos"** (a Kiwify só processa o pagamento; o acesso é liberado
pelo WebHunter via webhook). Atenção: o formato de entrega não pode ser
alterado depois — se errar, é preciso criar outro produto.

Opção recomendada (4 produtos, liberação exata):

| Produto | Preço | Onde vai o link no WebHunter |
|---|---|---|
| WebHunter Pro | R$ 19,90 | Aba Saldo → "Checkout do Pro" |
| WebHunter Pro + material | R$ 29,90 | Aba Saldo → "Checkout do Pro + material" |
| WebHunter Ultra | R$ 34,90 | Aba Saldo → "Checkout do Ultra" |
| WebHunter Ultra + material | R$ 44,90 | Aba Saldo → "Checkout do Ultra + material" |

Opção alternativa (2 produtos + order bump): criar só Pro e Ultra e o kit
(R$ 10,00) como **order bump** de cada um (Editar produto → Configurações).
Nesse caso, deixe os campos "Checkout do Pro + material" e "Checkout do
Ultra + material" vazios no WebHunter: o cliente marca o kit dentro do
checkout da Kiwify e o webhook tenta identificar o kit pelo valor total do
pedido (R$ 29,90 / R$ 44,90). Funciona, mas a identificação do kit depende
do valor vir no payload — o caminho dos 4 produtos é determinístico.

Em ambos os casos, copie também o **ID de cada produto** (opcional, mas
recomendado: é a forma mais exata de o webhook saber qual plano liberar) e
cole nos campos "ID do produto ..." na aba Saldo.

### 2. Criar o webhook na Kiwify (Apps → Webhooks → Criar Webhook)

- **URL:** `https://webhunter-six.vercel.app/api/kiwify/webhook` (a mesma URL
  aparece na aba Saldo do admin, já pronta para copiar).
- **Produtos:** todos os produtos do WebHunter (ou "all").
- **Eventos (gatilhos):** `compra_aprovada`, `compra_reembolsada` e
  `chargeback`.
- **Token (segredo):** crie um token longo e aleatório (ex.: 32 caracteres
  com letras e números) e cole no campo "Segredo (token) do webhook" na aba
  Saldo do WebHunter. Sem ele, o webhook recusa tudo (falha fechada).

### 3. Colar tudo no WebHunter (Administrador → Saldo → seção Kiwify)

Campos: segredo do webhook, 4 links de checkout (ou 2, se for a opção order
bump) e os IDs dos produtos. Tudo com a senha de administrador. O segredo
nunca aparece inteiro em nenhuma tela (só os últimos 4 caracteres).

### 4. Verificação de identidade (só para sacar)

Dá para vender antes, mas o saque só é liberado depois de verificar a
identidade na Kiwify (documento + selfie). Conta bancária para o saque tem
que ser do mesmo titular do cadastro (CPF).

## Taxas e prazos (documentação oficial da Kiwify)

- Taxa: **8,99% + R$ 2,49 por venda aprovada** (sem mensalidade). Líquido
  por venda: Pro R$ 15,62 · Ultra R$ 29,27 · Pro + kit R$ 24,72 ·
  Ultra + kit R$ 39,27.
- Liberação para saque: **Pix em 2 dias corridos** após a aprovação (cartão:
  15 dias). Reserva de segurança de 4% do faturamento por 30 dias.
- Saque: no painel da Kiwify (Financeiro → Dados bancários), via Pix para a
  conta cadastrada; **taxa de R$ 3,67 por solicitação**; cai em até 2 minutos
  (segunda a sábado, 08h–20h).
- Reembolso: o comprador pode pedir em até **7 dias**; o webhook
  `order_refunded` revoga o plano automaticamente.

## Atenções (não esconder do dono)

1. **O nome dele ainda aparece no checkout da Kiwify.** No rodapé do
   checkout consta "a Kiwify está processando essa compra em nome de [nome
   do vendedor]" — em conta CPF é o nome completo do titular e, segundo a
   documentação, "esse nome não pode ser alterado". O que a Kiwify resolve
   é o **recebedor do Pix** (é a Kiwify, não ele). Se ele quiser que nem o
   checkout mostre o nome dele, só com CNPJ (MEI) — o nome passaria a ser a
   razão social.
2. **Não existe sandbox na Kiwify.** Para testar o recebimento do webhook,
   use o botão **Testar Webhook** no painel (dados fictícios). Venda real só
   com compra real.
3. **O payload do webhook não tem schema público completo.** O código
   procura o e-mail do comprador e o produto em vários lugares prováveis
   (`Customer.email`, `customer.email`, `Product.id`, `Product.name`, valor
   total). Se um pedido aprovado chegar sem conta identificável, ele fica
   registrado na aba Saldo como `sem-conta` e o plano **não** libera sozinho
   — o admin libera manualmente na aba Pagamentos ou Usuários. Depois do
   primeiro pedido real, vale conferir em Apps → Webhooks → Ver logs como
   veio o payload e ajustar os campos se preciso.
4. O checkout da Kiwify é uma página externa: o cliente sai do app, paga e
   volta. O plano libera sozinho em até alguns minutos (o webhook avisa o
   WebHunter); se demorar, o cliente fala com o suporte e o admin confirma
   manualmente na aba Pagamentos.

## Testes locais

`standalone/tests/kiwify-harness.mjs` (não vai para o ZIP): sobe o servidor
com SQLite temporário e testa o vetor oficial de assinatura HMAC-SHA1, a
liberação do plano por 30 dias, a idempotência (reenvio), a recusa de
assinatura inválida, a revogação por reembolso, o pedido sem conta e o
checkout sem configuração. Rode com `node tests/kiwify-harness.mjs`.
