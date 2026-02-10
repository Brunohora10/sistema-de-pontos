// index.js
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import nodemailer from 'nodemailer';

/* ========= HELPERS DE AMBIENTE ========= */
const stripInvisible = (s='') => String(s).replace(/[\u200B-\u200D\uFEFF]/g, '');
const envClean = (v='') => stripInvisible(String(v)).replace(/\s+#.*$/, '').split('\n')[0].trim();
const mask = (s = '', keepStart = 4, keepEnd = 4) => {
  const v = String(s);
  if (!v) return '(unset)';
  if (v.length <= keepStart + keepEnd) return '*'.repeat(v.length);
  return v.slice(0, keepStart) + '*'.repeat(v.length - keepStart - keepEnd) + v.slice(-keepEnd);
};

/* ========= CONFIG ========= */
const PORT = Number(envClean(process.env.PORT || '3000'));
const DB_PATH = envClean(process.env.DB_PATH || process.env.DB_PATHE || './data/pontos.db');
const EXPIRACAO_PADRAO = Number(envClean(process.env.EXPIRACAO_DIAS || '30'));
const SMS_ENABLED = envClean(String(process.env.SMS_ENABLED || 'false')).toLowerCase() === 'true';

const TWILIO_SID   = envClean(process.env.TWILIO_SID || '');
const TWILIO_TOKEN = envClean(process.env.TWILIO_TOKEN || process.env.TWILIO_AUTH_TOKEN || '');
const TWILIO_FROM  = envClean(process.env.TWILIO_FROM || '');

const TZ = envClean(process.env.TZ || 'America/Sao_Paulo');
const DEFAULT_LOJA = 'default';

/* ========= E-MAIL ========= */
const EMAIL_ENABLED = envClean(String(process.env.EMAIL_ENABLED || 'false')).toLowerCase() === 'true';
const EMAIL_PROVIDER = envClean(process.env.EMAIL_PROVIDER || 'smtp'); // 'smtp' | 'gmail_app'
const EMAIL_FROM = envClean(process.env.EMAIL_FROM || '');
const SMTP_HOST = envClean(process.env.SMTP_HOST || '');
const SMTP_PORT = Number(envClean(process.env.SMTP_PORT || '587'));
const SMTP_USER = envClean(process.env.SMTP_USER || '');
const SMTP_PASS = envClean(process.env.SMTP_PASS || '');
const GMAIL_USER = envClean(process.env.GMAIL_USER || '');
const GMAIL_APP_PASSWORD = envClean(process.env.GMAIL_APP_PASSWORD || '');

/* ========= GARANTE PASTA DO DB E STATIC ========= */
const dbDir = path.dirname(path.resolve(DB_PATH));
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const app = express();

console.log('BOOT =>', { cwd: process.cwd(), file: new URL('', import.meta.url).pathname, node: process.version });

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Debug estático
app.get('/__debug-static', (req, res) => {
  const file = path.resolve('public/index.html');
  const exists = fs.existsSync(file);
  res.json({ cwd: process.cwd(), index_path: file, index_exists: exists,
    index_size: exists ? fs.statSync(file).size : 0,
    index_snippet: exists ? fs.readFileSync(file, 'utf8').slice(0,200) : null });
});

/* ========= DB ========= */
const db = new Database(DB_PATH);

/* ========= HELPERS ========= */
const nowISO = () => new Date().toISOString();
const addDays = (date, days) => { const d = new Date(date); d.setDate(d.getDate() + days); return d.toISOString(); };
const newId = (p) => `${p}_${crypto.randomUUID().split('-')[0]}${Date.now().toString(36)}`;
const onlyDigits = (s) => (String(s || '').match(/\d+/g) || []).join('');
const toBoolInt = (v) => (v ? 1 : 0);
const normalizeEmail = (e='') => String(e).trim().toLowerCase();
const isValidEmail = (e) => !!normalizeEmail(e).match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
const formatBRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style:'currency', currency:'BRL' });

/* ========= Loja helpers ========= */
const getDefaultLojaId = () => {
  const row = db.prepare('SELECT id FROM lojas WHERE is_default=1 AND ativo=1 LIMIT 1').get();
  return row?.id || DEFAULT_LOJA;
};
const getLojaFromReq = (req) => {
  const id = (String(req.headers['x-loja'] || req.headers['x-store'] || req.query?.loja_id || req.query?.store || req.body?.loja_id || '').trim());
  return id || getDefaultLojaId();
};

// Helper p/ estatísticas (aceita "todas as lojas")
function getLojaForStats(req){
  const raw = String(
    req.query.loja || req.query.loja_id || req.query.store || req.headers['x-loja'] || ''
  ).trim().toLowerCase();
  const isAll = !raw || ['all','todas','todos','geral'].includes(raw);
  return { loja: isAll ? null : raw, isAll };
}

// Telefones BR
const isValidPhoneBR = (tel) => {
  const d = onlyDigits(tel);
  if (!d) return false;
  if (d.startsWith('55')) return d.length === 12 || d.length === 13;
  return d.length === 10 || d.length === 11;
};
const toE164BR = (tel) => {
  const d = onlyDigits(tel);
  if (!d) return '';
  return d.startsWith('55') ? `+${d}` : `+55${d}`;
};

const isValidCPF = (cpf) => {
  const d = onlyDigits(cpf);
  if (!d) return false;
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  let soma = 0, resto;
  for (let i = 1; i <= 9; i++) soma += parseInt(d.substring(i - 1, i)) * (11 - i);
  resto = (soma * 10) % 11; if (resto === 10 || resto === 11) resto = 0;
  if (resto !== parseInt(d.substring(9, 10))) return false;
  soma = 0;
  for (let i = 1; i <= 10; i++) soma += parseInt(d.substring(i - 1, i)) * (12 - i);
  resto = (soma * 10) % 11; if (resto === 10 || resto === 11) resto = 0;
  return resto === parseInt(d.substring(10, 11));
};
const formatDateBR = (iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: TZ });

/* ========= SCHEMA ========= */
const ddl = `
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS clientes (
  id TEXT PRIMARY KEY,
  nome TEXT,
  telefone TEXT UNIQUE,
  documento TEXT,
  email TEXT,
  desconto_primeira_compra_percent INTEGER DEFAULT 0,
  criado_em TEXT,
  ativo INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS lojas (
  id TEXT PRIMARY KEY,
  nome TEXT,
  ativo INTEGER DEFAULT 1,
  is_default INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tamanhos (
  nome TEXT PRIMARY KEY,
  pontos_base INTEGER NOT NULL,
  ativo INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS categorias (
  nome TEXT PRIMARY KEY,
  multiplicador REAL NOT NULL,
  ativo INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS sabores (
  nome TEXT PRIMARY KEY,
  categoria_nome TEXT NOT NULL,
  ativo INTEGER DEFAULT 1,
  FOREIGN KEY(categoria_nome) REFERENCES categorias(nome)
);

CREATE TABLE IF NOT EXISTS pedidos (
  id TEXT PRIMARY KEY,
  data TEXT,
  cliente_id TEXT,
  total_itens INTEGER,
  pontos_gerados INTEGER,
  operador TEXT,
  loja_id TEXT DEFAULT '${DEFAULT_LOJA}',
  FOREIGN KEY(cliente_id) REFERENCES clientes(id)
);

CREATE TABLE IF NOT EXISTS pedido_itens (
  pedido_id TEXT,
  item_id TEXT,
  tamanho_nome TEXT,
  sabor_nome TEXT,
  categoria_nome TEXT,
  qtd INTEGER,
  pontos_item INTEGER,
  preco_unit REAL,
  valor_total REAL,
  FOREIGN KEY(pedido_id) REFERENCES pedidos(id)
);

CREATE TABLE IF NOT EXISTS lotes (
  id TEXT PRIMARY KEY,
  data TEXT,
  cliente_id TEXT,
  pontos_iniciais INTEGER,
  pontos_restantes INTEGER,
  vence_em TEXT,
  ref TEXT,
  loja_id TEXT DEFAULT '${DEFAULT_LOJA}',
  FOREIGN KEY(cliente_id) REFERENCES clientes(id)
);

CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  data TEXT,
  cliente_id TEXT,
  tipo TEXT,
  pontos INTEGER,
  ref TEXT,
  obs TEXT,
  saldo_apos INTEGER,
  loja_id TEXT DEFAULT '${DEFAULT_LOJA}',
  FOREIGN KEY(cliente_id) REFERENCES clientes(id)
);

CREATE TABLE IF NOT EXISTS recompensas (
  id TEXT PRIMARY KEY,
  nome TEXT,
  descricao TEXT,
  pontos_custo INTEGER,
  ativo INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS resgates (
  id TEXT PRIMARY KEY,
  data TEXT,
  cliente_id TEXT,
  reward_id TEXT,
  pontos_usados INTEGER,
  status TEXT,
  voucher TEXT UNIQUE,
  loja_id TEXT DEFAULT '${DEFAULT_LOJA}',
  FOREIGN KEY(cliente_id) REFERENCES clientes(id),
  FOREIGN KEY(reward_id) REFERENCES recompensas(id)
);

CREATE TABLE IF NOT EXISTS params (
  chave TEXT PRIMARY KEY,
  valor TEXT
);
`;
db.exec(ddl);

/* migrações leves */
try { db.exec(`ALTER TABLE clientes ADD COLUMN email TEXT`); } catch {}
try { db.exec('ALTER TABLE clientes ADD COLUMN desconto_primeira_compra_percent INTEGER DEFAULT 0'); } catch {}
try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_clientes_email ON clientes(email) WHERE email IS NOT NULL`); } catch {}
try { db.exec(`ALTER TABLE pedidos  ADD COLUMN loja_id TEXT DEFAULT '${DEFAULT_LOJA}'`); } catch {}
try { db.exec(`ALTER TABLE lotes    ADD COLUMN loja_id TEXT DEFAULT '${DEFAULT_LOJA}'`); } catch {}
try { db.exec(`ALTER TABLE ledger   ADD COLUMN loja_id TEXT DEFAULT '${DEFAULT_LOJA}'`); } catch {}
try { db.exec(`ALTER TABLE resgates ADD COLUMN loja_id TEXT DEFAULT '${DEFAULT_LOJA}'`); } catch {}
try { db.exec('ALTER TABLE pedido_itens ADD COLUMN preco_unit REAL;'); } catch {}
try { db.exec('ALTER TABLE pedido_itens ADD COLUMN valor_total REAL;'); } catch {}

/* índices p/ performance por loja */
db.exec(`
CREATE INDEX IF NOT EXISTS idx_lotes_cliente_loja    ON lotes(cliente_id, loja_id);
CREATE INDEX IF NOT EXISTS idx_pedidos_cliente_loja  ON pedidos(cliente_id, loja_id);
CREATE INDEX IF NOT EXISTS idx_resgates_cliente_loja ON resgates(cliente_id, loja_id);
CREATE INDEX IF NOT EXISTS idx_ledger_cliente_loja   ON ledger(cliente_id, loja_id);
`);

/* ========= PARAMS ========= */
const getParam = (k, def = '') => db.prepare('SELECT valor FROM params WHERE chave = ?').get(k)?.valor ?? def;

const getExpiracaoDias = () => {
  const v = Number(getParam('expiracao_dias', EXPIRACAO_PADRAO));
  return Number.isNaN(v) ? EXPIRACAO_PADRAO : v;
};
const getPontosPorReal = () => {
  const v = Number(getParam('pontos_por_real', 1));
  return Number.isNaN(v) || v <= 0 ? 1 : v;
};
const getArredondamento = () => {
  const v = String(getParam('arredondamento', 'round')).toLowerCase();
  return ['round','floor','ceil'].includes(v) ? v : 'round';
};
const calcPontos = (valorTotal) => {
  const mult = getPontosPorReal();
  const mode = getArredondamento();
  const x = valorTotal * mult;
  if (mode === 'floor') return Math.floor(x);
  if (mode === 'ceil')  return Math.ceil(x);
  return Math.round(x);
};

/* ========= SALDO / EXPIRAÇÃO ========= */
const saldoCliente = (cliente_id, loja_id)=> Number(
  db.prepare('SELECT COALESCE(SUM(pontos_restantes),0) s FROM lotes WHERE cliente_id=? AND loja_id=?')
    .get(cliente_id, loja_id)?.s || 0
);

function diasRestantesMaisProximo(cliente_id, loja_id){
  const row = db.prepare(`
    SELECT vence_em FROM lotes
    WHERE cliente_id=? AND loja_id=? AND pontos_restantes>0
    ORDER BY datetime(vence_em) LIMIT 1
  `).get(cliente_id, loja_id);
  if(!row) return null;
  const hoje = new Date(); hoje.setHours(0,0,0,0);
  const v = new Date(row.vence_em); v.setHours(0,0,0,0);
  return Math.max(0, Math.ceil((v - hoje) / (1000*60*60*24)));
}

function saldosPorLoja(cliente_id){
  const rows = db.prepare(`
    SELECT loja_id, COALESCE(SUM(pontos_restantes),0) as saldo, MIN(vence_em) as prox
    FROM lotes
    WHERE cliente_id=?
    GROUP BY loja_id
    ORDER BY loja_id
  `).all(cliente_id);
  const hoje = new Date(); hoje.setHours(0,0,0,0);
  return rows.map(r=>{
    let dias = null;
    if (r.prox){
      const v = new Date(r.prox); v.setHours(0,0,0,0);
      dias = Math.max(0, Math.ceil((v - hoje) / (1000*60*60*24)));
    }
    return { loja_id: r.loja_id || DEFAULT_LOJA, saldo: Number(r.saldo||0), dias_restantes: dias };
  });
}

const expirarPontos = ()=>{
  const hoje = new Date(); hoje.setHours(0,0,0,0);
  const lotes = db.prepare('SELECT * FROM lotes WHERE pontos_restantes>0').all();
  const trx = db.transaction(()=>{
    let totalLotes=0; const detalhes=[];
    for (const l of lotes) {
      const v = new Date(l.vence_em); v.setHours(0,0,0,0);
      if (v <= hoje && Number(l.pontos_restantes)>0) {
        const perder = Number(l.pontos_restantes);
        db.prepare('UPDATE lotes SET pontos_restantes=0 WHERE id=?').run(l.id);
        const saldoDepois = saldoCliente(l.cliente_id, l.loja_id);
        db.prepare('INSERT INTO ledger (id,data,cliente_id,tipo,pontos,ref,obs,saldo_apos,loja_id) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(newId('MOV'), nowISO(), l.cliente_id, 'EXPIRACAO', -perder, l.id, 'Expiração de pontos', saldoDepois, l.loja_id);
        totalLotes++; detalhes.push({ cliente_id:l.cliente_id, lote_id:l.id, pontos:perder, loja_id:l.loja_id });
      }
    }
    return { ok:true, totalLotes, detalhes };
  });
  return trx();
};

/* ========= E-MAIL: transporter + template ========= */
function makeTransport() {
  if (!EMAIL_ENABLED) return null;

  // Alternativa: Gmail App Password
  if (EMAIL_PROVIDER === 'gmail_app') {
    if (!GMAIL_USER || !GMAIL_APP_PASSWORD) return null;
    return nodemailer.createTransport({
      service: 'gmail',
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
    });
  }

  // SMTP (Brevo)
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;

  // 465 = SSL/TLS direto; 587 = STARTTLS
  const useSSL = SMTP_PORT === 465;

  // >>> SNI / certificate hostname
  // Historicamente aqui havia um workaround que forçava `smtp-relay.sendinblue.com`
  // para casos da Brevo/Sendinblue. Isso pode causar *hostname mismatch* quando
  // o provedor retorna certificados regionais (ex: smtp-relay.southamerica-...-v2.brevo.com).
  // Para evitar mismatches, use o próprio `SMTP_HOST` como servername quando disponível.
  const tlsServername = SMTP_HOST || undefined;

  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: useSSL,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    requireTLS: !useSSL,                 // força STARTTLS no 587
    tls: {
      minVersion: 'TLSv1.2',
      servername: tlsServername,        // <- chave para não dar "hostname mismatch"
      rejectUnauthorized: true
    }
  });
}
const mailer = makeTransport();

(async () => {
  if (mailer) {
    try {
      await mailer.verify();
      console.log('✉️  Mailer pronto:', {
        host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465,
        sni: /brevo\.com$/i.test(SMTP_HOST) ? 'smtp-relay.sendinblue.com' : SMTP_HOST
      });
    } catch (e) {
      console.log('⚠️  Mailer verify falhou:', e?.message || e);
    }
  }
})();

/* ===== Template de saldo por loja (segue existindo para resgates, etc.) ===== */
function renderSaldoEmailHTML({ nome, documento, cpfMask, saldos, total }) {
  const linhas = saldos.length
    ? saldos.map(s => `
      <tr>
        <td style="padding:8px 12px;border:1px solid #eee">${s.loja_id}</td>
        <td style="padding:8px 12px;border:1px solid #eee;text-align:right"><b>${s.saldo}</b></td>
      </tr>`).join('')
    : `<tr><td colspan="2" style="padding:8px 12px;border:1px solid #eee;text-align:center;color:#64748b">Sem pontos nas lojas ainda</td></tr>`;

  return `
  <div style="font-family:Inter,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto">
    <div style="background:#0ea5e9;height:6px;border-radius:6px 6px 0 0"></div>
    <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;padding:24px">
      <h2 style="margin:0 0 10px 0;color:#0f172a">Seu saldo de pontos</h2>
      <p style="margin:0 0 14px 0;color:#334155">
        Olá ${nome ? `<b>${nome}</b>` : 'cliente'}${documento?` — CPF <code>${cpfMask}</code>`:''}.
        Veja seu saldo por loja:
      </p>
      <table style="border-collapse:collapse;width:100%;margin:10px 0 14px 0">
        <thead>
          <tr>
            <th style="text-align:left;padding:8px 12px;border:1px solid #eee;background:#f8fafc">Loja</th>
            <th style="text-align:right;padding:8px 12px;border:1px solid #eee;background:#f8fafc">Pontos</th>
          </tr>
        </thead>
        <tbody>${linhas}</tbody>
        <tfoot>
          <tr>
            <td style="padding:10px 12px;border:1px solid #eee;background:#f1f5f9"><b>Total</b></td>
            <td style="padding:10px 12px;border:1px solid #eee;background:#f1f5f9;text-align:right"><b>${total}</b></td>
          </tr>
        </tfoot>
      </table>
      <p style="margin:8px 0;color:#475569;font-size:14px">
        E-mail automático do seu programa de pontos. Dúvidas? Responda este e-mail.
      </p>
      <p style="margin:0;color:#94a3b8;font-size:12px">© ${new Date().getFullYear()} — Sistema de Pontos</p>
    </div>
  </div>`;
}

async function enviarSaldoEmailPorClienteId(cliente_id) {
  if (!EMAIL_ENABLED || !mailer) return;

  const cli = db.prepare('SELECT nome, email, telefone, documento FROM clientes WHERE id=?').get(cliente_id);
  if (!cli?.email || !isValidEmail(cli.email)) return;

  const saldos = saldosPorLoja(cliente_id);
  const total = saldos.reduce((acc, s) => acc + Number(s.saldo||0), 0);
  const cpfMask = cli.documento ? cli.documento.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : '';

  const html = renderSaldoEmailHTML({
    nome: cli?.nome || '',
    documento: cli?.documento || '',
    cpfMask,
    saldos,
    total
  });

  const from = EMAIL_FROM || SMTP_USER || GMAIL_USER;
  const subject = 'Seu saldo de pontos foi atualizado';

  await mailer.sendMail({ from, to: cli.email, subject, html });
  console.log(`[EMAIL] Enviado para ${cli.email} (cliente ${cliente_id})`);
}

/* ========= CLIENTES ========= */

// upsert flexível: aceita telefone OU e-mail (pelo menos um)
function upsertCliente({ nome, telefone, documento='', email='', desconto_primeira_compra_percent=0 } = {}){
  const telDigits = onlyDigits(telefone || '');
  const emailNorm = normalizeEmail(email || '');
  const hasTel = !!telDigits && isValidPhoneBR(telDigits);
  const hasEmail = !!emailNorm && isValidEmail(emailNorm);

  if (!hasTel && !hasEmail) {
    throw new Error('Informe ao menos um contato válido: telefone (com DDD) ou e-mail');
  }

  const docDigits = onlyDigits(documento || '');
  if (docDigits && !isValidCPF(docDigits)) {
    throw new Error('CPF inválido');
  }

  // 1) tenta achar por telefone / e-mail / CPF
  const ids = new Set();
  const rowTel = hasTel ? db.prepare('SELECT id FROM clientes WHERE telefone=?').get(telDigits) : null;
  const rowEmail = hasEmail ? db.prepare('SELECT id FROM clientes WHERE LOWER(email)=LOWER(?)').get(emailNorm) : null;
  const rowDoc = docDigits ? db.prepare('SELECT id FROM clientes WHERE documento=?').get(docDigits) : null;

  if (rowTel?.id) ids.add(rowTel.id);
  if (rowEmail?.id) ids.add(rowEmail.id);
  if (rowDoc?.id) ids.add(rowDoc.id);

  if (ids.size > 1) {
    throw new Error('Contato/CPF ja cadastrados em outro cliente. Verifique telefone, e-mail e CPF.');
  }

  const row = ids.size === 1 ? { id: [...ids][0] } : null;

  const now = nowISO();

  const descontoPercent = Math.max(0, Number(desconto_primeira_compra_percent || 0));

  if (row) {
    // atualiza campos faltantes
    db.prepare(`
      UPDATE clientes
         SET nome = COALESCE(NULLIF(nome,''), ?),
             documento = COALESCE(NULLIF(documento,''), ?),
             email = COALESCE(NULLIF(email,''), ?)
       WHERE id = ?
    `).run(nome || null, docDigits || null, hasEmail ? emailNorm : null, row.id);
    // Se vier telefone novo e ele não tinha, tenta gravar (respeitando UNIQUE)
    if (hasTel) {
      try {
        db.prepare(`UPDATE clientes SET telefone = COALESCE(NULLIF(telefone,''), ?) WHERE id = ?`)
          .run(telDigits, row.id);
      } catch {}
    }
    if (descontoPercent > 0) {
      db.prepare(`
        UPDATE clientes
           SET desconto_primeira_compra_percent = CASE
             WHEN COALESCE(desconto_primeira_compra_percent,0) > 0 THEN desconto_primeira_compra_percent
             ELSE ?
           END
         WHERE id = ?
      `).run(descontoPercent, row.id);
    }
    return row.id;
  }

  // cria novo
  const id = newId('CLI');
  db.prepare('INSERT INTO clientes (id,nome,telefone,documento,email,desconto_primeira_compra_percent,criado_em,ativo) VALUES (?,?,?,?,?,?,?,1)')
    .run(id, nome || '', hasTel ? telDigits : null, docDigits || null, hasEmail ? emailNorm : null, descontoPercent, now);
  return id;
}

/* ========= SMS ========= */
async function sendSMS(toPhone, message) {
  if (!SMS_ENABLED) { console.log('✳️ SMS desabilitado (SMS_ENABLED=false)'); return { ok:false, skip:true }; }
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_FROM) {
    console.log('❌ Twilio não configurado', { sid: !!TWILIO_SID, token: !!TWILIO_TOKEN, from: !!TWILIO_FROM });
    return { ok:false, erro:'Twilio não configurado' };
  }
  const fetchFn = (typeof fetch === 'function') ? fetch : (await import('node-fetch')).default;
  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`;
  const paramsObj = { To: toPhone, Body: message };
  if (/^MG[a-z0-9]+/i.test(TWILIO_FROM)) paramsObj.MessagingServiceSid = TWILIO_FROM; else paramsObj.From = TWILIO_FROM;
  const statusCb = envClean(process.env.SMS_STATUS_CALLBACK || '');
  if (statusCb && /^https?:\/\//i.test(statusCb)) paramsObj.StatusCallback = statusCb;
  const params = new URLSearchParams(paramsObj);
  const auth = 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
  console.log('→ Twilio POST', { To: toPhone, Using: paramsObj.From ? 'From' : 'MessagingServiceSid', bodyLen: message?.length, SID: mask(TWILIO_SID) });
  const r = await fetchFn(url, { method:'POST', headers:{ Authorization:auth, 'Content-Type':'application/x-www-form-urlencoded' }, body: params });
  const data = await r.json().catch(()=> ({}));
  if (r.ok) { console.log('✅ Twilio SMS enviado', data.sid, '->', toPhone); return { ok:true, sid:data.sid, to:toPhone }; }
  const code = data?.code;
  let hint;
  if (code === 21608) hint = 'Conta Trial: o número de destino não está verificado.';
  else if (code === 21211) hint = 'Remetente (From) inválido.';
  else if (code === 20003 || r.status === 401) hint = 'Credenciais inválidas.';
  else if (code === 21609) hint = 'StatusCallback inválido.';
  console.log('❌ Twilio SMS ERRO', r.status, data, hint ? { hint } : '');
  return { ok:false, erro:data.message || 'Falha SMS', status:r.status, code, hint, data };
}

/* ========= E-MAIL DE RECIBO DO PEDIDO (ganho de pontos) ========= */
function renderEmailRecibo({ nome, loja_id, pedido_id, pontosGerados, saldoApos, venceBR }) {
  return `
  <div style="font-family:Inter,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto">
    <div style="background:#22c55e;height:6px;border-radius:6px 6px 0 0"></div>
    <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;padding:22px">
      <h2 style="margin:0 0 6px 0;color:#14532d">Você ganhou ${pontosGerados} ponto${pontosGerados===1?'':'s'} 🎉</h2>
      <p style="margin:8px 0 12px 0;color:#334155">
        Olá ${nome ? `<b>${nome}</b>` : 'cliente'}. Obrigado pela compra na loja <b>${loja_id || ''}</b>.
      </p>
      <p style="margin:0 0 10px 0;color:#0f172a">
        Referência do pedido: <b>${pedido_id}</b> — você ganhou <b>${pontosGerados}</b> pontos nesta loja.
      </p>
      <p style="margin:0 0 10px 0;color:#0f172a">
        <b>Seu saldo atual nesta loja é ${saldoApos} ponto${saldoApos===1?'':'s'}.</b>
      </p>
      <p style="margin:0 0 10px 0;color:#0f172a">
        Pontos novos (deste pedido) válidos até <b>${venceBR}</b>.
      </p>
      <p style="margin:0 0 10px 0;color:#334155;font-size:13px">
        Observação: cada loja tem seu saldo separado. Este e-mail mostra apenas o saldo da loja <b>${loja_id}</b>.
      </p>
      <p style="margin:12px 0 0 0;color:#64748b;font-size:12px">
        Dúvidas? É só responder este e-mail.
      </p>
    </div>
  </div>`;
}

function renderReciboComSaldo({ nome, documento, cpfMask, loja_id, pedido_id, pontosGerados, saldoApos, venceBR, saldos, total }){
  const linhas = saldos.length
    ? saldos.map(s => `
          <tr>
            <td style="padding:8px 12px;border:1px solid #eee">${s.loja_id}</td>
            <td style="padding:8px 12px;border:1px solid #eee;text-align:right"><b>${s.saldo}</b></td>
          </tr>`).join('')
    : `<tr><td colspan="2" style="padding:8px 12px;border:1px solid #eee;text-align:center;color:#64748b">Sem pontos nas lojas ainda</td></tr>`;

  return `
  <div style="font-family:Inter,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto">
    <div style="background:#22c55e;height:6px;border-radius:6px 6px 0 0"></div>
    <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;padding:22px">
      <h2 style="margin:0 0 6px 0;color:#14532d">Você ganhou ${pontosGerados} ponto${pontosGerados===1?'':'s'} 🎉</h2>
      <p style="margin:8px 0 12px 0;color:#334155">
        Olá ${nome ? `<b>${nome}</b>` : 'cliente'}. Obrigado pela compra na loja <b>${loja_id || ''}</b>.
      </p>
      <p style="margin:0 0 10px 0;color:#0f172a">
        Referência do pedido: <b>${pedido_id}</b> — você ganhou <b>${pontosGerados}</b> pontos nesta loja.
      </p>
      <p style="margin:0 0 10px 0;color:#0f172a">
        <b>Seu saldo atual nesta loja é ${saldoApos} ponto${saldoApos===1?'':'s'}.</b>
      </p>
      <p style="margin:0 0 14px 0;color:#0f172a">
        Pontos novos (deste pedido) válidos até <b>${venceBR}</b>.
      </p>

      <hr style="border:none;border-top:1px solid #e6eef2;margin:16px 0">

      <h3 style="margin:0 0 8px 0;color:#0f172a">Seu saldo por loja</h3>
      <p style="margin:0 0 12px 0;color:#334155">Resumo dos saldos por loja para este cliente${documento?` — CPF ${cpfMask}`:''}:</p>
      <table style="border-collapse:collapse;width:100%;margin:10px 0 14px 0">
        <thead>
          <tr>
            <th style="text-align:left;padding:8px 12px;border:1px solid #eee;background:#f8fafc">Loja</th>
            <th style="text-align:right;padding:8px 12px;border:1px solid #eee;background:#f8fafc">Pontos</th>
          </tr>
        </thead>
        <tbody>${linhas}</tbody>
        <tfoot>
          <tr>
            <td style="padding:10px 12px;border:1px solid #eee;background:#f1f5f9"><b>Total</b></td>
            <td style="padding:10px 12px;border:1px solid #eee;background:#f1f5f9;text-align:right"><b>${total}</b></td>
          </tr>
        </tfoot>
      </table>

      <p style="margin:8px 0;color:#475569;font-size:14px">
        Observação: cada loja tem seu saldo separado. Este e-mail mostra o recibo da compra e o resumo dos saldos por loja.
      </p>
      <p style="margin:0;color:#94a3b8;font-size:12px">© ${new Date().getFullYear()} — Sistema de Pontos</p>
    </div>
  </div>`;
}

async function enviarReciboPedido({ cliente_id, pedido_id, pontosGerados, venceISO, loja_id, emailOverride='', saldoApos=null, includeSaldo=false }) {
  if (!EMAIL_ENABLED || !mailer) return;

  const cli = db.prepare('SELECT nome,email FROM clientes WHERE id=?').get(cliente_id) || {};
  const to = (emailOverride && isValidEmail(emailOverride))
              ? normalizeEmail(emailOverride)
              : (cli?.email && isValidEmail(cli.email) ? normalizeEmail(cli.email) : null);
  if (!to) { console.log('[EMAIL-RECIBO] cliente sem e-mail válido', { cliente_id, pedido_id }); return; }

  const venceBR = formatDateBR(venceISO);
  const saldoFinal = (saldoApos==null) ? saldoCliente(cliente_id, loja_id) : saldoApos;

  let html;
  if (includeSaldo) {
  const saldos = saldosPorLoja(cliente_id);
  const total = saldos.reduce((acc, s) => acc + Number(s.saldo||0), 0);
  const cpfMask = cli.documento ? cli.documento.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : '';
    html = renderReciboComSaldo({
      nome: cli?.nome || '',
      documento: cli?.documento || '',
      cpfMask,
      loja_id,
      pedido_id,
      pontosGerados,
      saldoApos: saldoFinal,
      venceBR,
      saldos,
      total
    });
  } else {
    html = renderEmailRecibo({
      nome: cli?.nome || '',
      loja_id,
      pedido_id,
      pontosGerados,
      saldoApos: saldoFinal,
      venceBR
    });
  }

  const from = EMAIL_FROM || SMTP_USER || GMAIL_USER;
  const subject = `Você ganhou ${pontosGerados} pts — loja: ${loja_id || ''} — saldo: ${saldoFinal} (até ${venceBR})`;

  const info = await mailer.sendMail({ from, to, subject, html });
  console.log(`[EMAIL-RECIBO] enviado para ${to} (pedido ${pedido_id}) id=${info?.messageId||''}`);
}

/* ========= REGISTRAR PEDIDO ========= */
const registrarPedido = async (pedido, loja_id) => {
  if (!pedido?.cliente || !Array.isArray(pedido.itens) || !pedido.itens.length)
    throw new Error('Pedido inválido');

  const { nome, telefone, documento, email } = pedido.cliente;

  // cliente pode ser identificado por telefone OU e-mail
  const cliente_id = upsertCliente({ nome, telefone, documento: documento || '', email: email || '' });

  const pedido_id = newId('PED');
  const data = nowISO();
  const vence = addDays(data, getExpiracaoDias());
  let total_itens = 0;
  let pontosGerados = 0;
  let totalComDesconto = 0;

  const cliRow = db.prepare('SELECT desconto_primeira_compra_percent FROM clientes WHERE id=?').get(cliente_id) || {};
  const descontoAplicadoPercent = Math.max(0, Number(cliRow.desconto_primeira_compra_percent || 0));
  const descontoFactor = descontoAplicadoPercent > 0 ? (1 - descontoAplicadoPercent / 100) : 1;

  const insertPedido = db.prepare('INSERT INTO pedidos (id,data,cliente_id,total_itens,pontos_gerados,operador,loja_id) VALUES (?,?,?,?,?,?,?)');
  const insertItem   = db.prepare('INSERT INTO pedido_itens (pedido_id,item_id,tamanho_nome,sabor_nome,categoria_nome,qtd,pontos_item,preco_unit,valor_total) VALUES (?,?,?,?,?,?,?,?,?)');

  const trx = db.transaction(()=>{
    insertPedido.run(pedido_id, data, cliente_id, 0, 0, pedido.operador || loja_id, loja_id);

    pedido.itens.forEach((it, idx)=>{
      const qtd = Number(it.qtd || 1);
      const valor = Number(it.valor || 0);
      if (valor < 0) throw new Error('Valor inválido');
      total_itens += qtd;

      const valor_total = valor * qtd;
      const valor_total_desc = Number((valor_total * descontoFactor).toFixed(2));
      totalComDesconto += valor_total_desc;
      const pts = calcPontos(valor_total_desc);
      pontosGerados += pts;

      insertItem.run(
        pedido_id,
        `${pedido_id}_${idx+1}`,
        String(it.tamanho || ''),
        String(it.sabor || ''),
        String(it.proteina || ''),
        qtd,
        pts,
        valor,
        valor_total_desc
      );
    });

    db.prepare('UPDATE pedidos SET total_itens=?, pontos_gerados=? WHERE id=?')
      .run(total_itens, pontosGerados, pedido_id);

    const lote_id = newId('LOT');
    db.prepare('INSERT INTO lotes (id,data,cliente_id,pontos_iniciais,pontos_restantes,vence_em,ref,loja_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(lote_id, data, cliente_id, pontosGerados, pontosGerados, vence, pedido_id, loja_id);

    const saldoDepois = saldoCliente(cliente_id, loja_id);
    db.prepare('INSERT INTO ledger (id,data,cliente_id,tipo,pontos,ref,obs,saldo_apos,loja_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(newId('MOV'), data, cliente_id, 'GANHO', pontosGerados, pedido_id, '', saldoDepois, loja_id);

    if (descontoAplicadoPercent > 0) {
      db.prepare('UPDATE clientes SET desconto_primeira_compra_percent=0 WHERE id=?')
        .run(cliente_id);
    }
  });

  trx();

  // Saldo atualizado após a compra (para SMS e e-mail)
  const saldoApos = saldoCliente(cliente_id, loja_id);

  // SMS só se telefone válido e SMS_ENABLED
  if (isValidPhoneBR(telefone || '')) {
    const telE164 = toE164BR(telefone);
    const venceBR = formatDateBR(vence);
    const lojaTxt = loja_id && loja_id !== DEFAULT_LOJA ? ` na loja ${loja_id}` : '';
    const msg = `Você ganhou ${pontosGerados} pontos${lojaTxt}! Saldo agora: ${saldoApos} pts. Válidos até ${venceBR}.`;
    sendSMS(telE164, msg).catch(()=>{});
  }

  // E-mail de recibo para o cliente (usa e-mail do pedido; se não vier, usa o cadastrado)
  enviarReciboPedido({
    cliente_id,
    pedido_id,
    pontosGerados,
    venceISO: vence,
    loja_id,
    emailOverride: email || '',
    saldoApos,
    includeSaldo: true
  }).catch(err => console.error('[EMAIL-RECIBO] erro:', err));

  return { ok:true, pedido_id, cliente_id, loja_id, pontosGerados, vence, descontoAplicadoPercent, totalComDesconto };
};

/* ========= RESGATE / VOUCHER ========= */
const resgatar = (cliente_id, reward_id, loja_id) => {
  const reward = db.prepare('SELECT id,nome,pontos_custo FROM recompensas WHERE id=? AND ativo=1').get(reward_id);
  if (!reward) return { ok:false, erro:'Recompensa inexistente/inativa' };

  const saldo = saldoCliente(cliente_id, loja_id);
  if (saldo < reward.pontos_custo) return { ok:false, erro:'Saldo insuficiente', saldoAtual: saldo, necessario: reward.pontos_custo };

  const lotes = db.prepare(`
    SELECT * FROM lotes
    WHERE cliente_id=? AND loja_id=? AND pontos_restantes>0
    ORDER BY datetime(vence_em), datetime(data)
  `).all(cliente_id, loja_id);
  let falta = reward.pontos_custo;

  const trx = db.transaction(()=>{
    for (const l of lotes) {
      if (falta <= 0) break;
      const cons = Math.min(Number(l.pontos_restantes), falta);
      db.prepare('UPDATE lotes SET pontos_restantes = pontos_restantes - ? WHERE id = ?').run(cons, l.id);
      falta -= cons;
    }
    const resgate_id = newId('RSG');
    const voucher = newId('VCH').replace('VCH_','');
    const data = nowISO();

    db.prepare('INSERT INTO resgates (id,data,cliente_id,reward_id,pontos_usados,status,voucher,loja_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(resgate_id, data, cliente_id, reward.id, reward.pontos_custo, 'usado', voucher, loja_id);

    const saldoDepois = saldoCliente(cliente_id, loja_id);
    db.prepare('INSERT INTO ledger (id,data,cliente_id,tipo,pontos,ref,obs,saldo_apos,loja_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(newId('MOV'), data, cliente_id, 'RESGATE', -reward.pontos_custo, resgate_id, `Voucher ${voucher}`, saldoDepois, loja_id);

    return { ok:true, resgate_id, voucher, saldoAntes: saldo, saldoDepois, loja_id, status:'usado' };
  });

  return trx();
};

const confirmarUsoVoucher = (voucher, loja_id)=>{
  const sel = db.prepare('SELECT id,status,loja_id FROM resgates WHERE voucher=?').get(voucher);
  if (!sel) return { ok:false, erro:'Voucher não encontrado' };
  if (sel.loja_id !== loja_id) return { ok:false, erro:'Voucher pertence a outra loja' };
  if (String(sel.status).toLowerCase()==='usado') return { ok:false, erro:'Voucher já utilizado' };
  db.prepare('UPDATE resgates SET status=? WHERE id=?').run('usado', sel.id);
  return { ok:true, mensagem:'Resgate confirmado', loja_id };
};

/* ========= ROTAS ========= */
app.get('/health', (_,res)=> res.json({ ok:true, now: nowISO() }));

// install/seed
app.post('/install', (req,res)=>{
  const trx = db.transaction(()=>{
    if(!db.prepare('SELECT COUNT(1) c FROM lojas').get().c){
      const ins = db.prepare('INSERT INTO lojas (id,nome,ativo,is_default) VALUES (?,?,?,?)');
      ins.run('caju','Caju',1,1);
      ins.run('jabotiana','Jabotiana',1,0);
      ins.run('premium','Premium',1,0);
      ins.run('riomar','Riomar',1,0);
      try { db.prepare('INSERT INTO params (chave,valor) VALUES (?,?)').run('loja_default','caju'); } catch {}
    }
    if(!db.prepare('SELECT COUNT(1) c FROM tamanhos').get().c){
      ['Kids','P','M','G'].forEach(n=>
        db.prepare('INSERT INTO tamanhos (nome,pontos_base,ativo) VALUES (?,?,1)').run(n, 0)
      );
    }
    if(!db.prepare('SELECT COUNT(1) c FROM categorias').get().c){
      ['Carne','Frango','Camarão','Charque','Soja','Filé','Atum','Sem Proteína'].forEach(n=>
        db.prepare('INSERT INTO categorias (nome,multiplicador,ativo) VALUES (?,?,1)').run(n, 1.0)
      );
    }
    if(!db.prepare('SELECT COUNT(1) c FROM params').get().c){
      db.prepare('INSERT INTO params (chave,valor) VALUES (?,?)').run('expiracao_dias', String(EXPIRACAO_PADRAO));
      db.prepare('INSERT INTO params (chave,valor) VALUES (?,?)').run('pontos_por_real', '1');
      db.prepare('INSERT INTO params (chave,valor) VALUES (?,?)').run('arredondamento', 'round');
    }
    if(!db.prepare('SELECT COUNT(1) c FROM recompensas').get().c){
      db.prepare('INSERT INTO recompensas (id,nome,descricao,pontos_custo,ativo) VALUES (?,?,?,?,1)').run('RW001','Refri lata','1 unidade',40);
      db.prepare('INSERT INTO recompensas (id,nome,descricao,pontos_custo,ativo) VALUES (?,?,?,?,1)').run('RW002','Batata P','1 porção',60);
    }

    // cupom de cadastro de exemplo (10% no macarrao)
    db.prepare('INSERT OR IGNORE INTO recompensas (id,nome,descricao,pontos_custo,ativo) VALUES (?,?,?,?,1)')
      .run('RW010','Cupom 10% no macarrao','Desconto de 10% no macarrao',0);
    db.prepare('INSERT OR IGNORE INTO params (chave,valor) VALUES (?,?)')
      .run('cupom_cadastro_reward_id', 'RW010');
  });
  try { trx(); res.json({ ok:true, msg:'Estrutura pronta' }); }
  catch(e){ res.status(500).json({ ok:false, erro:e.message }); }
});

/* ====== params ====== */
app.get('/params', (req,res)=>{
  const rows = db.prepare('SELECT chave,valor FROM params').all();
  res.json({ ok:true, params: rows });
});
app.put('/params/expiracao_dias', (req,res)=>{
  const { valor } = req.body || {};
  const n = Number(valor);
  if (Number.isNaN(n) || n<=0) return res.status(400).json({ ok:false, erro:'valor inválido' });
  db.prepare('INSERT INTO params (chave,valor) VALUES (?,?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor')
    .run('expiracao_dias', String(n));
  res.json({ ok:true });
});
app.put('/params/pontos_por_real', (req,res)=>{
  const { valor } = req.body || {};
  const n = Number(valor);
  if (Number.isNaN(n) || n<=0) return res.status(400).json({ ok:false, erro:'valor inválido' });
  db.prepare('INSERT INTO params (chave,valor) VALUES (?,?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor')
    .run('pontos_por_real', String(n));
  res.json({ ok:true });
});
app.put('/params/arredondamento', (req,res)=>{
  const { valor } = req.body || {};
  const v = String(valor||'').toLowerCase();
  if (!['round','floor','ceil'].includes(v)) return res.status(400).json({ ok:false, erro:'round|floor|ceil' });
  db.prepare('INSERT INTO params (chave,valor) VALUES (?,?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor')
    .run('arredondamento', v);

app.put('/params/cupom_cadastro_reward_id', (req,res)=>{
  const { valor } = req.body||{};
  db.prepare('INSERT INTO params (chave,valor) VALUES (?,?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor')
    .run('cupom_cadastro_reward_id', String(valor||''));
  res.json({ ok:true });
});
  res.json({ ok:true });
});

/* ====== lojas ====== */
app.get('/stores', (req,res)=>{
  const rows = db.prepare('SELECT id,nome,ativo,is_default FROM lojas ORDER BY id').all();
  res.json({ ok:true, stores: rows });
});
app.post('/stores', (req,res)=>{
  const { id, nome, ativo=true, is_default=false } = req.body || {};
  if(!id || !nome) return res.status(400).json({ ok:false, erro:'id e nome obrigatórios' });
  const trx = db.transaction(()=>{
    if (is_default) db.prepare('UPDATE lojas SET is_default=0').run();
    db.prepare('INSERT INTO lojas (id,nome,ativo,is_default) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET nome=excluded.nome, ativo=excluded.ativo, is_default=excluded.is_default')
      .run(String(id).toLowerCase(), String(nome), toBoolInt(ativo), toBoolInt(is_default));
  });
  trx();
  res.json({ ok:true });
});
app.put('/stores/:id', (req,res)=>{
  const { nome, ativo, is_default } = req.body || {};
  const trx = db.transaction(()=>{
    if (is_default!=null && !!is_default) db.prepare('UPDATE lojas SET is_default=0').run();
    db.prepare('UPDATE lojas SET nome=COALESCE(?,nome), ativo=COALESCE(?,ativo), is_default=COALESCE(?,is_default) WHERE id=?')
      .run(nome||null, (ativo==null?null:toBoolInt(ativo)), (is_default==null?null:toBoolInt(is_default)), req.params.id);
  });
  trx();
  res.json({ ok:true });
});
app.delete('/stores/:id', (req,res)=>{
  db.prepare('DELETE FROM lojas WHERE id=?').run(req.params.id);
  res.json({ ok:true });
});

/* ====== clientes ====== */
app.post('/customers/upsert',(req,res)=>{
  try{
    const { nome, telefone, documento, email, desconto_primeira_compra_percent } = req.body || {};
    const id = upsertCliente({ nome: nome||'', telefone, documento, email, desconto_primeira_compra_percent });
    res.json({ ok:true, cliente_id:id });
  }catch(e){
    res.status(400).json({ ok:false, erro:e.message });
  }
});

app.get('/customers/by-phone/:telefone',(req,res)=>{
  const loja_id = getLojaFromReq(req);
  const tel = onlyDigits(req.params.telefone);
  const row = db.prepare('SELECT * FROM clientes WHERE telefone=?').get(tel);
  if(!row) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
  res.json({ ok:true, loja_id, cliente: { ...row, saldo: saldoCliente(row.id, loja_id), dias_restantes: diasRestantesMaisProximo(row.id, loja_id) }});
});

app.get('/customers/by-doc/:doc',(req,res)=>{
  const loja_id = getLojaFromReq(req);
  const doc = onlyDigits(req.params.doc);
  const row = db.prepare('SELECT * FROM clientes WHERE documento=?').get(doc);
  if(!row) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
  res.json({ ok:true, loja_id, cliente: { ...row, saldo: saldoCliente(row.id, loja_id), dias_restantes: diasRestantesMaisProximo(row.id, loja_id) }});
});

app.get('/customers/by-email/:email',(req,res)=>{
  const loja_id = getLojaFromReq(req);
  const em = normalizeEmail(req.params.email || '');
  if (!isValidEmail(em)) return res.status(400).json({ ok:false, erro:'e-mail inválido' });
  const row = db.prepare('SELECT * FROM clientes WHERE LOWER(email)=LOWER(?)').get(em);
  if(!row) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
  res.json({ ok:true, loja_id, cliente: { ...row, saldo: saldoCliente(row.id, loja_id), dias_restantes: diasRestantesMaisProximo(row.id, loja_id) }});
});

/* === saldos por loja === */
app.get('/customers/:id/balances', (req,res)=>{
  const id = req.params.id;
  const exists = db.prepare('SELECT id FROM clientes WHERE id=?').get(id);
  if(!exists) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
  res.json({ ok:true, saldos: saldosPorLoja(id) });
});
app.get('/customers/balances/by-phone/:tel', (req,res)=>{
  const tel = onlyDigits(req.params.tel);
  const row = db.prepare('SELECT id FROM clientes WHERE telefone=?').get(tel);
  if(!row) return res.json({ ok:true, saldos: [] });
  res.json({ ok:true, saldos: saldosPorLoja(row.id) });
});
app.get('/customers/balances/by-email/:email', (req,res)=>{
  const em = normalizeEmail(req.params.email || '');
  if (!isValidEmail(em)) return res.status(400).json({ ok:false, erro:'e-mail inválido' });
  const row = db.prepare('SELECT id FROM clientes WHERE LOWER(email)=LOWER(?)').get(em);
  if(!row) return res.json({ ok:true, saldos: [] });
  res.json({ ok:true, saldos: saldosPorLoja(row.id) });
});

/* ====== Admin de clientes ====== */
app.get('/customers/search', (req,res)=>{
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ ok:true, results: [] });
  const like = `%${q}%`;
  const rows = db.prepare(`
    SELECT id, nome, telefone, documento, email, criado_em, ativo
    FROM clientes
    WHERE nome LIKE ? OR telefone LIKE ? OR documento LIKE ? OR email LIKE ?
    ORDER BY datetime(criado_em) DESC
    LIMIT 50
  `).all(like, like, like, like);
  res.json({ ok:true, results: rows });
});
app.get('/customers/:id', (req,res)=>{
  const r = db.prepare('SELECT id,nome,telefone,documento,email,criado_em,ativo FROM clientes WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
  res.json({ ok:true, cliente: r });
});

// helper: reset pontos por loja
function zerarPontosClienteLoja(cliente_id, loja_id){
  const lotes = db.prepare('SELECT id,pontos_restantes FROM lotes WHERE cliente_id=? AND loja_id=? AND pontos_restantes>0').all(cliente_id, loja_id);
  let total = 0;
  const trx = db.transaction(()=>{
    for (const l of lotes){
      if (!l.pontos_restantes) continue;
      total += Number(l.pontos_restantes);
      db.prepare('UPDATE lotes SET pontos_restantes=0 WHERE id=?').run(l.id);
    }
    if (total>0){
      const saldoDepois = saldoCliente(cliente_id, loja_id);
      db.prepare('INSERT INTO ledger (id,data,cliente_id,tipo,pontos,ref,obs,saldo_apos,loja_id) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(newId('MOV'), nowISO(), cliente_id, 'RESET', -total, loja_id, 'Reset manual de pontos', saldoDepois, loja_id);
    }
  });
  trx();
  return { ok:true, zerados: total, loja_id };
}

app.post('/admin/reset-points', (req,res)=>{
  const { cliente_id, loja_id } = req.body || {};
  if(!cliente_id || !loja_id) return res.status(400).json({ ok:false, erro:'cliente_id e loja_id são obrigatórios' });
  try { res.json(zerarPontosClienteLoja(cliente_id, loja_id)); }
  catch(e){ res.status(500).json({ ok:false, erro:String(e) }); }
});

app.post('/admin/reset-points-all', (req,res)=>{
  const { cliente_id } = req.body || {};
  if(!cliente_id) return res.status(400).json({ ok:false, erro:'cliente_id é obrigatório' });
  const lojas = db.prepare('SELECT DISTINCT loja_id FROM lotes WHERE cliente_id=?').all(cliente_id).map(r=>r.loja_id);
  const resultados = lojas.map(lj => zerarPontosClienteLoja(cliente_id, lj));
  res.json({ ok:true, resultados });
});

app.delete('/customers/:id', (req,res)=>{
  const hard = String(req.query.hard||'0') === '1';
  const id = req.params.id;
  try{
    const exists = db.prepare('SELECT id FROM clientes WHERE id=?').get(id);
    if(!exists) return res.status(404).json({ ok:false, erro:'Cliente não encontrado' });
    const trx = db.transaction(()=>{
      if (hard){
        db.prepare('DELETE FROM pedido_itens WHERE pedido_id IN (SELECT id FROM pedidos WHERE cliente_id=?)').run(id);
        db.prepare('DELETE FROM pedidos WHERE cliente_id=?').run(id);
        db.prepare('DELETE FROM lotes WHERE cliente_id=?').run(id);
        db.prepare('DELETE FROM ledger WHERE cliente_id=?').run(id);
        db.prepare('DELETE FROM resgates WHERE cliente_id=?').run(id);
        db.prepare('DELETE FROM clientes WHERE id=?').run(id);
      } else {
        db.prepare('UPDATE clientes SET ativo=0 WHERE id=?').run(id);
      }
    });
    trx();
    res.json({ ok:true, hard });
  }catch(e){ res.status(500).json({ ok:false, erro:String(e) }); }
});

/* ====== pedidos ====== */
app.post('/orders', async (req,res)=>{
  const loja_id = getLojaFromReq(req);
  try { const r = await registrarPedido(req.body, loja_id); res.json(r); }
  catch(e){ res.status(400).json({ ok:false, erro:e.message }); }
});

/* ====== rewards ====== */
app.get('/rewards',(req,res)=> res.json({ ok:true, rewards: db.prepare('SELECT * FROM recompensas WHERE ativo=1').all() }));
app.post('/rewards',(req,res)=>{
  const { id, nome, descricao, pontos_custo, ativo=true } = req.body||{};
  if(!id||!nome||pontos_custo==null) return res.status(400).json({ ok:false, erro:'id, nome, pontos_custo obrigatórios' });
  db.prepare('INSERT INTO recompensas (id,nome,descricao,pontos_custo,ativo) VALUES (?,?,?,?,?)')
    .run(id, nome, descricao||'', Number(pontos_custo), toBoolInt(ativo));
  res.json({ ok:true });
});
app.put('/rewards/:id',(req,res)=>{
  const { nome, descricao, pontos_custo, ativo } = req.body||{};
  db.prepare('UPDATE recompensas SET nome=COALESCE(?,nome), descricao=COALESCE(?,descricao), pontos_custo=COALESCE(?,pontos_custo), ativo=COALESCE(?,ativo) WHERE id=?')
    .run(nome||null, descricao||null, pontos_custo!=null?Number(pontos_custo):null, ativo==null?null:toBoolInt(ativo), req.params.id);
  res.json({ ok:true });
});
app.delete('/rewards/:id',(req,res)=>{
  db.prepare('DELETE FROM recompensas WHERE id=?').run(req.params.id);
  res.json({ ok:true });
});

/* ====== tamanhos / proteínas ====== */
app.get('/sizes', (req,res)=>{
  res.json({ ok:true, sizes: db.prepare('SELECT nome, pontos_base, ativo FROM tamanhos ORDER BY nome').all() });
});
app.post('/sizes', (req,res)=>{
  const { nome, pontos_base=0, ativo=true } = req.body||{};
  if(!nome) return res.status(400).json({ ok:false, erro:'nome obrigatório' });
  db.prepare('INSERT INTO tamanhos (nome,pontos_base,ativo) VALUES (?,?,?) ON CONFLICT(nome) DO UPDATE SET pontos_base=excluded.pontos_base, ativo=excluded.ativo')
    .run(String(nome), Number(pontos_base), toBoolInt(ativo));
  res.json({ ok:true });
});

app.get('/proteins', (req,res)=>{
  res.json({ ok:true, proteins: db.prepare('SELECT nome, multiplicador, ativo FROM categorias ORDER BY nome').all() });
});
app.post('/proteins', (req,res)=>{
  const { nome, multiplicador=1.0, ativo=true } = req.body||{};
  if(!nome) return res.status(400).json({ ok:false, erro:'nome obrigatório' });
  db.prepare('INSERT INTO categorias (nome,multiplicador,ativo) VALUES (?,?,?) ON CONFLICT(nome) DO UPDATE SET multiplicador=excluded.multiplicador, ativo=excluded.ativo')
    .run(String(nome), Number(multiplicador), toBoolInt(ativo));
  res.json({ ok:true });
});

/* ====== históricos ====== */
app.get('/customers/:id/redeems', (req,res)=>{
  const loja_id = getLojaFromReq(req);
  const id = req.params.id;
  const rows = db.prepare(`
    SELECT r.id, r.data, r.reward_id, r.pontos_usados, r.status, r.voucher,
           w.nome AS reward_nome
    FROM resgates r
    LEFT JOIN recompensas w ON w.id = r.reward_id
    WHERE r.cliente_id = ? AND r.loja_id = ?
    ORDER BY datetime(r.data) DESC
    LIMIT 100
  `).all(id, loja_id);
  res.json({ ok:true, loja_id, redeems: rows });
});

app.get('/customers/:id/orders', (req,res)=>{
  const loja_id = getLojaFromReq(req);
  const id = req.params.id;
  const pedidos = db.prepare(`
    SELECT id, data, total_itens, pontos_gerados, operador, loja_id
    FROM pedidos
    WHERE cliente_id=? AND loja_id=?
    ORDER BY datetime(data) DESC
    LIMIT 100
  `).all(id, loja_id);

  const itensStmt = db.prepare(`
    SELECT item_id, tamanho_nome, sabor_nome, categoria_nome, qtd, preco_unit, valor_total, pontos_item
    FROM pedido_itens WHERE pedido_id=? ORDER BY item_id
  `);

  const orders = pedidos.map(p => ({
    ...p,
    itens: itensStmt.all(p.id)
  }));
  res.json({ ok:true, loja_id, orders });
});

/* ====== RELATÓRIOS / ESTATÍSTICAS ====== */
function rangeFromQuery(q){
  const today = new Date();
  const pad = n => String(n).padStart(2,'0');
  const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())}`;
  const defTo = ymd(today);
  const defFrom = ymd(new Date(today.getTime() - 6*24*60*60*1000));

  const from = String(q.from || q.de || defFrom).slice(0,10);
  const to   = String(q.to   || q.ate || defTo).slice(0,10);
  const startISO = `${from}T00:00:00.000Z`;
  const endISO   = `${to}T23:59:59.999Z`;
  return { from, to, startISO, endISO };
}

app.get('/reports/metrics', (req, res) => {
  try {
    const { from, to, startISO, endISO } = rangeFromQuery(req.query);
    const lojaParam = String(req.query.loja || req.query.loja_id || req.query.store || '').toLowerCase();
    const all = !lojaParam || ['all','todas','todos','geral'].includes(lojaParam);

    const filtroLojaPed = all ? '' : ' AND p.loja_id = ? ';
    const filtroLojaRes = all ? '' : ' AND r.loja_id = ? ';
    const argsPed = [startISO, endISO]; if (!all) argsPed.push(lojaParam);
    const argsRes = [startISO, endISO]; if (!all) argsRes.push(lojaParam);

    const totalVendas = db.prepare(
      `SELECT COUNT(*) c FROM pedidos p WHERE p.data BETWEEN ? AND ? ${filtroLojaPed}`
    ).get(...argsPed).c;

    const faturamento = db.prepare(
      `SELECT COALESCE(SUM(i.valor_total),0) t
         FROM pedido_itens i
         JOIN pedidos p ON p.id = i.pedido_id
        WHERE p.data BETWEEN ? AND ? ${filtroLojaPed}`
    ).get(...argsPed).t;

    const pontosGerados = db.prepare(
      `SELECT COALESCE(SUM(p.pontos_gerados),0) s
         FROM pedidos p
        WHERE p.data BETWEEN ? AND ? ${filtroLojaPed}`
    ).get(...argsPed).s;

    const resgates = db.prepare(
      `SELECT COUNT(*) c FROM resgates r WHERE r.data BETWEEN ? AND ? ${filtroLojaRes}`
    ).get(...argsRes).c;

    const ticketMedio = totalVendas ? (Number(faturamento)/Number(totalVendas)) : 0;
    const conversao = totalVendas ? (Number(resgates)/Number(totalVendas)) : 0;

    const topItens = db.prepare(
      `SELECT
          TRIM(COALESCE(i.tamanho_nome,'') || CASE WHEN i.tamanho_nome IS NOT NULL AND i.categoria_nome IS NOT NULL AND i.categoria_nome<>'' THEN ' • ' ELSE '' END || COALESCE(i.categoria_nome,'')) AS item,
          SUM(i.qtd) AS qtd,
          COALESCE(SUM(i.valor_total),0) AS total
         FROM pedido_itens i
         JOIN pedidos p ON p.id = i.pedido_id
        WHERE p.data BETWEEN ? AND ? ${filtroLojaPed}
        GROUP BY item
        ORDER BY qtd DESC, total DESC
        LIMIT 10`
    ).all(...argsPed);

    const topRewards = db.prepare(
      `SELECT r.reward_id,
              COALESCE(w.nome, r.reward_id) AS nome,
              COUNT(*) AS qtd
         FROM resgates r
    LEFT JOIN recompensas w ON w.id = r.reward_id
        WHERE r.data BETWEEN ? AND ? ${filtroLojaRes}
        GROUP BY r.reward_id, nome
        ORDER BY qtd DESC
        LIMIT 10`
    ).all(...argsRes);

    res.json({
      ok: true,
      loja: all ? 'all' : lojaParam,
      from, to,
      totals: {
        vendas: Number(totalVendas)||0,
        faturamento: Number(faturamento)||0,
        ticketMedio: Number(ticketMedio)||0,
        pontosGerados: Number(pontosGerados)||0,
        resgates: Number(resgates)||0,
        conversao: Number(conversao)||0
      },
      topItens,
      topRewards
    });
  } catch (e) {
    res.status(500).json({ ok:false, erro:String(e) });
  }
});

/* ====== resgate / voucher / expiração ====== */
app.post('/redeem',(req,res)=>{
  const loja_id = getLojaFromReq(req);
  const { cliente_id, telefone, email, reward_id } = req.body||{};
  let cid = cliente_id;

  if(!cid && (telefone || email)){
    // permite localizar por telefone OU e-mail
    if (telefone) {
      const tel = onlyDigits(telefone);
      const row = db.prepare('SELECT id FROM clientes WHERE telefone=?').get(tel);
      if (row) cid = row.id;
    }
    if (!cid && email && isValidEmail(email)) {
      const row = db.prepare('SELECT id FROM clientes WHERE LOWER(email)=LOWER(?)').get(normalizeEmail(email));
      if (row) cid = row.id;
    }
  }

  if(!cid || !reward_id) return res.status(400).json({ ok:false, erro:'cliente_id/telefone/email e reward_id são obrigatórios' });
  const r = resgatar(cid, reward_id, loja_id);
  if(!r.ok) return res.status(400).json(r);

  // e-mail de saldo após resgate
  enviarSaldoEmailPorClienteId(cid).catch(()=>{});

  // Envia e-mail específico de confirmação de resgate (opcional)
  try{
    const cli = db.prepare('SELECT nome,email FROM clientes WHERE id=?').get(cid) || {};
    const reward = db.prepare('SELECT nome,pontos_custo FROM recompensas WHERE id=?').get(reward_id) || {};
    if (cli?.email && isValidEmail(cli.email) && mailer) {
      const html = `
        <div style="font-family:Inter,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto">
          <div style="background:#2563eb;height:6px;border-radius:6px 6px 0 0"></div>
          <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;padding:22px">
            <h2 style="margin:0 0 6px 0;color:#1e3a8a">Resgate confirmado — ${reward.nome || reward_id}</h2>
            <p>Olá ${cli.nome || 'cliente'}. Seu resgate foi registrado na loja <b>${loja_id}</b>.</p>
            <p>Pontos usados: <b>${reward.pontos_custo || r.pontos_usados}</b>. Voucher: <b>${r.voucher}</b>.</p>
            <p><b>Seu saldo atual nesta loja é ${r.saldoDepois} ponto${r.saldoDepois===1?'':'s'}.</b></p>
            <p style="margin:0 0 10px 0;color:#334155;font-size:13px">
              Observação: cada loja tem seu saldo separado. Este e-mail mostra apenas o saldo da loja <b>${loja_id}</b>.
            </p>
          </div>
        </div>`;
      const subject = `Resgate confirmado — ${reward.nome || reward_id} — loja ${loja_id}`;
  mailer.sendMail({ from: EMAIL_FROM || SMTP_USER || GMAIL_USER, to: cli.email, subject, html }).catch(()=>{});
    }
  }catch(e){ /* swallow */ }

  res.json(r);
});

app.post('/voucher/confirm',(req,res)=>{
  const loja_id = getLojaFromReq(req);
  const { voucher } = req.body||{};
  if(!voucher) return res.status(400).json({ ok:false, erro:'voucher é obrigatório' });
  const r = confirmarUsoVoucher(voucher, loja_id);
  if(!r.ok) return res.status(400).json(r);
  res.json(r);
});
app.post('/expire',(_,res)=> res.json(expirarPontos()));

/* ====== util ====== */
app.post('/sms/test', async (req, res) => {
  try {
    const tel = String(req.body?.telefone || '');
    if (!isValidPhoneBR(tel)) {
      return res.status(400).json({ ok:false, erro:'telefone inválido (use DDD+número ou +55DDD+número)' });
    }
    const to = toE164BR(tel);
    const texto = req.body?.mensagem || 'Teste do Sistema de Fidelidade 🔔';
    const r = await sendSMS(to, texto);
    if (!r.ok) return res.status(400).json(r);
    res.json({ ok:true, sid:r.sid, to:r.to });
  } catch (e) {
    res.status(500).json({ ok:false, erro:String(e) });
  }
});

// Teste rápido de e-mail (envia um ping para o "to" informado ou para o SMTP_USER)
app.post('/email/ping', async (req, res) => {
  try {
    if (!EMAIL_ENABLED || !mailer) return res.status(400).json({ ok:false, erro:'E-mail desabilitado ou mal configurado' });

    const guessFromHdr = (EMAIL_FROM.match(/<(.*?)>/) || [])[1] || '';
    const to = normalizeEmail(req.body?.to || SMTP_USER || guessFromHdr || '');
    if (!isValidEmail(to)) return res.status(400).json({ ok:false, erro:'destinatário inválido' });

    const info = await mailer.sendMail({
      from: EMAIL_FROM || SMTP_USER,
      to,
      subject: 'Ping SMTP (Sistema de Pontos)',
      text: `Funcionou! ${new Date().toISOString()}`
    });

    res.json({ ok:true, to, id: info.messageId });
  } catch (e) {
    res.status(500).json({ ok:false, erro:String(e?.message || e) });
  }
});

// Lista de rotas ativas
app.get('/__routes', (req, res) => {
  const routes = app._router.stack
    .filter(r => r.route)
    .map(r => ({ method: Object.keys(r.route.methods)[0].toUpperCase(), path: r.route.path }));
  res.json(routes);
});

// Snapshot do ambiente
app.get('/__env', (_, res) => {
  res.json({
    SMS_ENABLED,
    EMAIL_ENABLED,
    EMAIL_PROVIDER,
    SMTP_HOST_set: !!SMTP_HOST,
    SMTP_USER_mask: mask(SMTP_USER),
    GMAIL_USER_mask: mask(GMAIL_USER),
    FROM: EMAIL_FROM || SMTP_USER || GMAIL_USER || '(unset)'
  });
});

/* ====== ESTATÍSTICAS (para a aba 📊 do front) ====== */
function parseRange(query) {
  const toISO = (d, end=false) => {
    if (!d) return null;
    return new Date(`${d}T${end?'23:59:59.999':'00:00:00.000'}Z`).toISOString();
  };
  let de = String(query.de||'').slice(0,10);
  let ate= String(query.ate||'').slice(0,10);

  if (!de || !ate) {
    const end = new Date();
    const start = new Date(); start.setDate(end.getDate()-29);
    de = start.toISOString().slice(0,10);
    ate= end.toISOString().slice(0,10);
  }
  return { deISO: toISO(de,false), ateISO: toISO(ate,true) };
}

// /stats/summary
app.get('/stats/summary', (req,res)=>{
  const { deISO, ateISO } = parseRange(req.query);
  const { loja, isAll } = getLojaForStats(req);

  const filtroPed = isAll ? '' : ' AND loja_id=? ';
  const args = isAll ? [deISO, ateISO] : [deISO, ateISO, loja];

  const rowV = db.prepare(`
    SELECT COUNT(1) AS vendas, COALESCE(SUM(pontos_gerados),0) AS pontos
    FROM pedidos
    WHERE datetime(data) BETWEEN ? AND ? ${filtroPed}
  `).get(...args);

  const rowF = db.prepare(`
    SELECT COALESCE(SUM(valor_total),0) AS faturamento
    FROM pedido_itens
    WHERE pedido_id IN (
      SELECT id FROM pedidos WHERE datetime(data) BETWEEN ? AND ? ${filtroPed}
    )
  `).get(...args);

  const rowR = db.prepare(`
    SELECT COUNT(1) AS resgates
    FROM resgates
    WHERE datetime(data) BETWEEN ? AND ? ${isAll ? '' : ' AND loja_id=? '}
  `).get(...(isAll ? [deISO, ateISO] : [deISO, ateISO, loja]));

  const vendas = Number(rowV?.vendas||0);
  const faturamento = Number(rowF?.faturamento||0);
  const ticketMedio = vendas ? (faturamento / vendas) : 0;

  res.json({
    ok:true,
    loja: isAll ? 'all' : loja,
    range:{ de: deISO, ate: ateISO },
    data:{
      vendas,
      faturamento,
      ticketMedio,
      pontosGerados: Number(rowV?.pontos||0),
      resgates: Number(rowR?.resgates||0)
    }
  });
});

// /stats/top-items
app.get('/stats/top-items', (req,res)=>{
  const { deISO, ateISO } = parseRange(req.query);
  const { loja, isAll } = getLojaForStats(req);

  const rows = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(
      CASE
        WHEN IFNULL(categoria_nome,'')<>'' THEN categoria_nome
        WHEN IFNULL(sabor_nome,'')<>'' THEN sabor_nome
        ELSE '(sem categoria)'
      END
    ),''),'(sem categoria)') AS nome,
    SUM(i.qtd) AS qtd
    FROM pedido_itens
    WHERE pedido_id IN (
      SELECT id FROM pedidos WHERE datetime(data) BETWEEN ? AND ? ${isAll ? '' : ' AND loja_id=? '}
    )
    GROUP BY nome
    ORDER BY qtd DESC
    LIMIT 50
  `).all(...(isAll ? [deISO, ateISO] : [deISO, ateISO, loja]));

  res.json({ ok:true, loja: isAll ? 'all' : loja, de:deISO, ate:ateISO, itens: rows });
});

// /stats/top-promos
app.get('/stats/top-promos', (req,res)=>{
  const { deISO, ateISO } = parseRange(req.query);
  const { loja, isAll } = getLojaForStats(req);

  const rows = db.prepare(`
    SELECT COALESCE(w.nome, r.reward_id) AS nome, COUNT(1) AS qtd
    FROM resgates r
    LEFT JOIN recompensas w ON w.id = r.reward_id
    WHERE datetime(r.data) BETWEEN ? AND ? ${isAll ? '' : ' AND r.loja_id=? '}
    GROUP BY r.reward_id
    ORDER BY qtd DESC
    LIMIT 50
  `).all(...(isAll ? [deISO, ateISO] : [deISO, ateISO, loja]));

  res.json({ ok:true, loja: isAll ? 'all' : loja, de: deISO, ate: ateISO, promos: rows });
});

/* ====== NOVOS ENDPOINTS PARA OS GRÁFICOS ====== */
function weekBoundsFromAteISO(ateISO){
  const ate = new Date(ateISO);
  const dow = ate.getUTCDay(); // 0=Dom
  const backToMon = dow === 0 ? 6 : (dow - 1);
  const start = new Date(ate);
  start.setUTCHours(0,0,0,0);
  start.setUTCDate(start.getUTCDate() - backToMon);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  end.setUTCHours(23,59,59,999);

  const prevStart = new Date(start); prevStart.setUTCDate(prevStart.getUTCDate() - 7);
  const prevEnd   = new Date(end);   prevEnd.setUTCDate(prevEnd.getUTCDate() - 7);

  return {
    curStart: start.toISOString(), curEnd: end.toISOString(),
    prevStart: prevStart.toISOString(), prevEnd: prevEnd.toISOString()
  };
}

const DOW_ORDER = ['1','2','3','4','5','6','0']; // Seg..Dom (sqlite %w: 0=Dom)
const DOW_LABELS = ['Seg','Ter','Qua','Qui','Sex','Sáb','Dom'];

// /stats/weekly — compara semana atual vs anterior (faturamento)
app.get('/stats/weekly', (req,res)=>{
  const { ateISO } = parseRange({ de: req.query.de, ate: req.query.ate });
  const { loja, isAll } = getLojaForStats(req);
  const { curStart, curEnd, prevStart, prevEnd } = weekBoundsFromAteISO(ateISO);

  const filtroLoja = isAll ? '' : ' AND p.loja_id=? ';
  const argsCur = isAll ? [curStart, curEnd] : [curStart, curEnd, loja];
  const argsPrev= isAll ? [prevStart, prevEnd] : [prevStart, prevEnd, loja];

  const q = (startISO, endISO, lojaArg) => db.prepare(`
    SELECT strftime('%w', p.data) AS dow, COALESCE(SUM(i.valor_total),0) AS total
      FROM pedido_itens i
      JOIN pedidos p ON p.id=i.pedido_id
     WHERE datetime(p.data) BETWEEN ? AND ? ${filtroLoja}
     GROUP BY dow
  `).all(...(lojaArg ? [startISO, endISO, lojaArg] : [startISO, endISO]));

  const cur = q(...argsCur);
  const prev= q(...argsPrev);

  const mapTotals = rows => Object.fromEntries(rows.map(r=>[String(r.dow), Number(r.total)||0]));
  const mCur = mapTotals(cur);
  const mPrev= mapTotals(prev);

  const atual = DOW_ORDER.map(k => mCur[k] || 0);
  const anterior = DOW_ORDER.map(k => mPrev[k] || 0);

  res.json({ ok:true, labels: DOW_LABELS, atual, anterior, loja: isAll ? 'all' : loja, range:{ curStart, curEnd, prevStart, prevEnd } });
});

// /stats/hourly — histograma de pedidos por hora do dia no período
app.get('/stats/hourly', (req,res)=>{
  const { deISO, ateISO } = parseRange(req.query);
  const { loja, isAll } = getLojaForStats(req);

  const filtroLoja = isAll ? '' : ' AND loja_id=? ';
  const args = isAll ? [deISO, ateISO] : [deISO, ateISO, loja];

  const rows = db.prepare(`
    SELECT strftime('%H', data) AS hh, COUNT(*) AS qtd
      FROM pedidos
     WHERE datetime(data) BETWEEN ? AND ? ${filtroLoja}
     GROUP BY hh
     ORDER BY hh
  `).all(...args);

  const map = Object.fromEntries(rows.map(r=>[r.hh, Number(r.qtd)||0]));
  const labels = Array.from({length:24}, (_,h)=> String(h).padStart(2,'0') + 'h');
  const pedidos = Array.from({length:24}, (_,h)=> map[String(h).padStart(2,'0')] || 0);

  res.json({ ok:true, labels, pedidos, loja: isAll ? 'all' : loja, de: deISO, ate: ateISO });
});

// /stats/sizes — distribuição por tamanho (qtd vendida)
app.get('/stats/sizes', (req,res)=>{
  const { deISO, ateISO } = parseRange(req.query);
  const { loja, isAll } = getLojaForStats(req);

  const rows = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(i.tamanho_nome),''),'(sem tamanho)') AS nome,
           SUM(i.qtd) AS qtd
      FROM pedido_itens i
      JOIN pedidos p ON p.id = i.pedido_id
     WHERE datetime(p.data) BETWEEN ? AND ? ${isAll ? '' : ' AND p.loja_id=? '}
     GROUP BY nome
     ORDER BY qtd DESC
     LIMIT 20
  `).all(...(isAll ? [deISO, ateISO] : [deISO, ateISO, loja]));

  res.json({
    ok:true,
    labels: rows.map(r=>r.nome),
    valores: rows.map(r=> Number(r.qtd)||0),
    loja: isAll ? 'all' : loja,
    de: deISO, ate: ateISO
  });
});

// /stats/proteins — distribuição por categoria/proteína (qtd vendida)
app.get('/stats/proteins', (req,res)=>{
  const { deISO, ateISO } = parseRange(req.query);
  const { loja, isAll } = getLojaForStats(req);

  const rows = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(i.categoria_nome),''),'(sem categoria)') AS nome,
           SUM(i.qtd) AS qtd
      FROM pedido_itens i
      JOIN pedidos p ON p.id = i.pedido_id
     WHERE datetime(p.data) BETWEEN ? AND ? ${isAll ? '' : ' AND p.loja_id=? '}
     GROUP BY nome
     ORDER BY qtd DESC
     LIMIT 20
  `).all(...(isAll ? [deISO, ateISO] : [deISO, ateISO, loja]));

  res.json({
    ok:true,
    labels: rows.map(r=>r.nome),
    valores: rows.map(r=> Number(r.qtd)||0),
    loja: isAll ? 'all' : loja,
    de: deISO, ate: ateISO
  });
});

/* ========= START ========= */
app.listen(PORT, () => {
  console.log('ENV SNAPSHOT =>', {
    SMS_ENABLED,
    EMAIL_ENABLED,
    EMAIL_PROVIDER,
    SMTP_HOST_set: !!SMTP_HOST,
    SMTP_USER_mask: mask(SMTP_USER),
    GMAIL_USER_mask: mask(GMAIL_USER),
    FROM: EMAIL_FROM || SMTP_USER || GMAIL_USER || '(unset)'
  });
  console.log(`✅ API Sistema de Pontos rodando em http://localhost:${PORT}`);
});
