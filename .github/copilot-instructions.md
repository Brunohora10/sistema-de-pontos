## Objetivo

Este arquivo dá instruções concisas para agentes de código (Copilot / AI) trabalharem produtivamente neste repositório "Sistema de Pontos".

## Visão geral (big picture)
- Serviço: API HTTP em Node.js (ES modules) usando Express. Entrada principal: `src/index.js` (arquivo grande que contém rotas, DB/schema e lógica de negócio).
- Persistência: SQLite (better-sqlite3) em `./data/pontos.db` por padrão. O schema é criado/migrado automaticamente na inicialização (procure o bloco `ddl` em `src/index.js`).
- Frontend: arquivos estáticos servidos a partir de `public/` (ex.: `index.html`, `clientes.html`, `resgate.html`, `config.html`).
- Deploy: Dockerfile e `docker-compose.yml` incluídos (compose monta `./data` para persistência).

## Arquitetura e fluxo de dados essenciais
- Pedido -> `pedidos` + `pedido_itens` -> gera `lotes` (pontos) -> registra movimento em `ledger`.
- Resgate -> consome pontos de `lotes` por ordem de vencimento -> insere registro em `resgates` e `ledger` -> gera `voucher`.
- Clientes são upsertados por telefone (apenas dígitos) ou e-mail: função central `upsertCliente` em `src/index.js`.
- Multi-loja: o conceito de `loja_id` particiona dados. `getLojaFromReq(req)` lê `x-loja` / `x-store` header ou query/body. Algumas rotas aceitam 'all'/'todas' para agregação.

## Padrões de implementação a seguir (para PRs / features)
- Use `db.transaction(()=>{ ... })` para operações multi-step (criar pedido, atualizar lotes, escrever no ledger).
- Use prepared statements (`db.prepare`) repetidamente para performance e legibilidade. Para upserts, observe o uso de `ON CONFLICT` em várias queries.
- Migrations leves: o projeto aplica `ALTER TABLE`/`CREATE INDEX` dentro de `try{...}catch{}` no boot; siga esse padrão para mudanças pequenas e tolerantes.
- Telefone: armazene somente dígitos (veja helper `onlyDigits`). CPF tem validação em `isValidCPF`.
- Quando criar endpoints que afetam saldo/pontos, atualize também `ledger` e prefira inserir `lotes` (com `vence_em`) em vez de manipular saldo direto.

## Integrações e variáveis de ambiente críticas
- Banco: `DB_PATH` (fallback `./data/pontos.db`). OBS: no código há um fallback para `DB_PATHE` (provavelmente typo) — não remova sem checar.
- Servidor: `PORT` (default 3000 no código). Nota: Dockerfile/compose expõem 3333; ao usar Docker, defina `PORT=3333` no `.env` para alinhar healthcheck e mapping.
- SMS: `SMS_ENABLED`, `TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_FROM` — envio via Twilio (fetch/POST). Em testes locais, SMS pode estar desabilitado.
- E-mail: `EMAIL_ENABLED`, `EMAIL_PROVIDER` (`smtp`|`gmail_app`), `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `GMAIL_USER`, `GMAIL_APP_PASSWORD`. Há uma correção SNI para hosts Brevo (`smtp-relay.sendinblue.com`) — preserve isso ao alterar o transporter.

## Endpoints e utilitários úteis (exemplos)
- POST /install — popula dados iniciais (lojas, tamanhos, categorias, params, recompensas).
- POST /orders —_payload_ pedido -> gera pontos (use padrão do `registrarPedido`).
- POST /redeem — faz resgate por `cliente_id`/telefone/email + `reward_id`.
- POST /voucher/confirm — valida voucher por `loja_id`.
- GET /__routes  — lista rotas ativas (útil para testes rápidos).
- GET /__env     — snapshot de flags de e-mail/SMS (algumas chaves mascaradas).
- GET /__debug-static — verifica `public/index.html` e mostra trecho.

## Como rodar e fluxos de desenvolvimento
- Instalar: `npm ci` (Dockerfile já usa `npm ci --omit=dev`).
- Dev local: `npm run dev` (usa `nodemon --watch src --ext js,json --exec node src/index.js`).
- Produção local: `npm start`.
- Após `npm install` o `postinstall` cria `./data` (veja `package.json` script `postinstall`).
- Docker: `docker-compose up --build` (ver `.env` para `PORT`; compose expõe `${PORT:-3333}:3333` e monta `./data:/app/data`).

## Exemplos de instruções para o agente (prompts concretos)
- "Adicione um endpoint POST /customers/merge que receba dois `cliente_id` e una lotes, ledger e pedidos no cliente destino; use `db.transaction` e atualize `ledger` com um MOV de tipo 'MERGE'." — Siga o padrão de ID: `newId('MOV')`, use `nowISO()` e preserve `loja_id` onde aplicável.
- "Crie validação de entrada para /orders: campo `itens[].valor` deve ser >=0; devolva HTTP 400 com `{ ok:false, erro:'...' }` em caso de falha" — mantenha estilo e mensagens compatíveis com o projeto.

## Coisas a não alterar sem validação manual
- O DDL e as migrations no boot: alterações de schema podem exigir migração manual dos dados; evite remover as tentativas de `ALTER TABLE` sem migrar dados reais.
- O workaround SNI/TLS para SMTP (linha com `tls.servername = 'smtp-relay.sendinblue.com'`) — foi colocado para evitar hostname mismatch em Brevo; valide com QA se for alterar.

## Arquivos-chaves para referência rápida
- `src/index.js` — toda a lógica; procure funções: `registrarPedido`, `resgatar`, `upsertCliente`, `enviarReciboPedido`, `enviarSaldoEmailPorClienteId`.
- `package.json` — scripts (`start`, `dev`, `postinstall`) e dependências (better-sqlite3, express, nodemailer, nodemon).
- `Dockerfile`, `docker-compose.yml` — configuração de container e persistência `./data`.
- `public/` — front-end estático (teste visual/manual). Use `/__debug-static` para inspecionar.

## Perguntas rápidas para o mantenedor (o que você pode perguntar quando em dúvida)
- Qual porta devemos padronizar para container vs. dev (3333 ou 3000)?
- Existe intenção de mover lógica para módulos separadas (ex.: `db/`, `routes/`)? Posso refatorar em PRs pequenos?

Se quiser, ajusto este documento após seu feedback (ex.: adicionar exemplos de PRs, convenções Git, ou checklist de revisão).
