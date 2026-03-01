# 🎯 Sistema de Pontos (Fidelidade)

API HTTP em Node.js para gerenciamento de programas de fidelidade com suporte a múltiplas lojas, acúmulo de pontos, resgate de recompensas, envio de SMS e e-mail.

---

## 📋 Funcionalidades

- **Clientes** – cadastro e busca por telefone, e-mail ou CPF
- **Pedidos** – registro de pedidos que geram pontos automaticamente
- **Pontos com vencimento** – lotes de pontos com data de expiração configurável
- **Resgates** – troca de pontos por recompensas, com geração de voucher
- **Multi-loja** – suporte a múltiplos estabelecimentos particionados por `loja_id`
- **Notificações** – envio de recibo por e-mail (SMTP / Gmail) e SMS (Twilio)
- **Ledger** – histórico completo de movimentações de pontos

---

## 🚀 Como rodar

### Pré-requisitos

- [Node.js](https://nodejs.org/) >= 18
- (Opcional) [Docker](https://www.docker.com/) e Docker Compose

### Instalação local

```bash
# 1. Clone o repositório
git clone <url-do-repositorio>
cd sistema-de-pontos

# 2. Instale as dependências
npm ci

# 3. Configure as variáveis de ambiente
cp .env.example .env
# Edite o arquivo .env com suas credenciais

# 4. Inicie o servidor
npm start         # produção
npm run dev       # desenvolvimento (hot-reload com nodemon)
```

O servidor sobe em `http://localhost:3333` (ou na porta definida em `PORT`).

### Docker Compose

```bash
cp .env.example .env
# Edite .env com suas configurações

docker-compose up --build
```

---

## ⚙️ Variáveis de ambiente

Copie `.env.example` para `.env` e preencha os valores:

| Variável | Descrição | Padrão |
|---|---|---|
| `PORT` | Porta HTTP do servidor | `3333` |
| `DB_PATH` | Caminho do banco SQLite | `./data/pontos.db` |
| `EXPIRACAO_DIAS` | Validade padrão dos pontos (dias) | `30` |
| `TZ` | Fuso horário | `America/Sao_Paulo` |
| `SMS_ENABLED` | Habilitar envio de SMS via Twilio | `false` |
| `TWILIO_SID` | Account SID do Twilio | — |
| `TWILIO_AUTH_TOKEN` | Auth Token do Twilio | — |
| `TWILIO_FROM` | Número remetente Twilio | — |
| `EMAIL_ENABLED` | Habilitar envio de e-mail | `false` |
| `EMAIL_PROVIDER` | Provedor de e-mail: `smtp` ou `gmail_app` | `smtp` |
| `EMAIL_FROM` | Endereço remetente | — |
| `SMTP_HOST` | Host SMTP | — |
| `SMTP_PORT` | Porta SMTP | `587` |
| `SMTP_USER` | Usuário SMTP | — |
| `SMTP_PASS` | Senha SMTP | — |
| `GMAIL_USER` | Conta Gmail (se `EMAIL_PROVIDER=gmail_app`) | — |
| `GMAIL_APP_PASSWORD` | Senha de app Gmail | — |

> ⚠️ **Nunca commite o arquivo `.env`** — ele está no `.gitignore`.

---

## 🗂️ Estrutura do projeto

```
.
├── src/
│   └── index.js        # Servidor Express, rotas, schema e lógica de negócio
├── public/             # Frontend estático
│   ├── index.html      # Dashboard principal
│   ├── clientes.html   # Gestão de clientes
│   ├── resgate.html    # Resgate de pontos
│   └── config.html     # Configurações
├── data/               # Banco SQLite (gerado em runtime, ignorado pelo git)
├── .env.example        # Modelo de variáveis de ambiente
├── Dockerfile
└── docker-compose.yml
```

---

## 🌐 Principais endpoints

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/install` | Popula dados iniciais (lojas, recompensas, parâmetros) |
| `GET` | `/customers` | Lista clientes |
| `POST` | `/customers` | Cria/atualiza cliente |
| `POST` | `/orders` | Registra pedido e gera pontos |
| `POST` | `/redeem` | Realiza resgate de pontos |
| `POST` | `/voucher/confirm` | Confirma uso de voucher |
| `GET` | `/balance` | Consulta saldo de pontos do cliente |
| `GET` | `/rewards` | Lista recompensas disponíveis |
| `GET` | `/__routes` | Lista todas as rotas ativas |
| `GET` | `/__env` | Snapshot das flags de configuração (chaves mascaradas) |

O header `x-loja` (ou `x-store`) seleciona a loja nas requisições multi-loja.

---

## 🗄️ Banco de dados

- **SQLite** via [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)
- Schema criado automaticamente na inicialização
- Migrations leves aplicadas no boot (tolerantes a falhas)
- Arquivo padrão: `./data/pontos.db`

---

## 🐳 Docker

```bash
docker-compose up --build
```

O compose monta `./data` como volume para persistência do banco e expõe a porta configurada em `PORT`.

---

## 📄 Licença

ISC
