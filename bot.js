// whatsapp-web.js es CommonJS: se importa como default y se desestructura,
// porque Node 22 no expone LocalAuth como export nombrado.
import whatsappWeb from 'whatsapp-web.js';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import express from 'express';

// Configuracion por variables de entorno (Railway > Variables)
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = (process.env.API_KEY || '').trim();
const AUTH_PATH = process.env.AUTH_PATH || './.wwebjs_auth';
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/chromium';

if (!API_KEY) {
  console.error('Falta la variable de entorno API_KEY');
  process.exit(1);
}

const { Client, LocalAuth } = whatsappWeb;

const INBOX_LIMIT = 100;        // entrantes guardados en memoria
const INBOX_MAX_RETURN = 3;     // entrantes devueltos por GET /inbox (caben en MyOS)
const INBOX_BODY_MAX = 240;     // recorte del cuerpo devuelto en /inbox
const SEND_BODY_MAX = 4000;     // largo maximo de un mensaje saliente

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: AUTH_PATH }),
  puppeteer: {
    executablePath: CHROME_PATH,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu'
    ]
  }
});

let currentQR = null;
let ready = false;
let nextIncomingId = 1;
const inbox = [];

client.on('qr', (qr) => {
  currentQR = qr;
  console.log('Nuevo QR recibido');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => {
  currentQR = null;
  console.log('Sesion autenticada');
});

client.on('auth_failure', (message) => {
  ready = false;
  console.error('Fallo de autenticacion:', message);
});

client.on('ready', () => {
  ready = true;
  currentQR = null;
  console.log('Bot listo y conectado a WhatsApp');
});

client.on('disconnected', (reason) => {
  ready = false;
  console.warn('Bot desconectado:', reason);
});

// Los mensajes que llegan de WhatsApp se guardan en una cola en memoria.
// MyOS los recoge con GET /inbox y los confirma con POST /delete_in.
client.on('message', (message) => {
  try {
    if (!message || message.fromMe) return;
    const from = String(message.from || '');
    if (!from || from === 'status@broadcast') return;
    const body = String(message.body || '').trim();
    if (!body) return;
    const sender = from.replace(/@(c\.us|g\.us)$/i, '');
    inbox.push({
      id: nextIncomingId++,
      body: body.slice(0, INBOX_BODY_MAX),
      sender,
      timestamp: Math.floor(Date.now() / 1000)
    });
    if (inbox.length > INBOX_LIMIT) inbox.splice(0, inbox.length - INBOX_LIMIT);
    console.log(`Entrante de ${sender}: ${body.slice(0, 80)}`);
  } catch (error) {
    console.error('Error procesando entrante:', error.message);
  }
});

client.initialize().catch((error) => {
  console.error('No se pudo iniciar WhatsApp:', error.message);
});

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

function providedKey(req) {
  const header = req.get('x-api-key');
  if (header) return header.trim();
  const auth = req.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  if (typeof req.query.key === 'string') return req.query.key.trim();
  return '';
}

function requireKey(req, res, next) {
  if (providedKey(req) !== API_KEY) {
    return res.status(401).json({ error: 'API key invalida' });
  }
  next();
}

// Indice publico de la API (sin secretos)
app.get('/', (req, res) => {
  res.json({
    name: 'MyOS WhatsApp API',
    auth: 'x-api-key o Authorization: Bearer en /send, /inbox, /delete_in',
    endpoints: {
      'GET /health': 'estado del bot',
      'GET /qr?key=API_KEY': 'pagina para vincular WhatsApp',
      'POST /send': '{ body, recipient }',
      'GET /inbox': 'entrantes pendientes',
      'POST /delete_in': '{ id }',
      'POST /inbox/clear': 'vaciar entrantes'
    }
  });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, ready, hasQr: Boolean(currentQR), pendingIncoming: inbox.length });
});

// Pagina para vincular WhatsApp: /qr?key=API_KEY
app.get('/qr', async (req, res) => {
  if (providedKey(req) !== API_KEY) {
    return res.status(401).type('text/plain').send('API key invalida');
  }
  if (ready) {
    return res.type('text/html').send('<h1>Bot conectado a WhatsApp</h1>');
  }
  if (!currentQR) {
    return res.type('text/html').send('<h1>Sin QR disponible todavia</h1><p>Recarga en unos segundos.</p>');
  }
  try {
    const qrImage = await QRCode.toDataURL(currentQR);
    res.type('text/html').send(`<h1>Escanea este QR</h1><img src="${qrImage}" alt="QR WhatsApp" />`);
  } catch (error) {
    res.status(500).type('text/plain').send('No se pudo generar el QR');
  }
});

// Envia un mensaje de WhatsApp: { body, recipient }
app.post('/send', requireKey, async (req, res) => {
  const { body, recipient } = req.body || {};
  if (typeof body !== 'string' || body.trim() === '') {
    return res.status(400).json({ error: 'Falta body' });
  }
  if (body.length > SEND_BODY_MAX) {
    return res.status(413).json({ error: 'Mensaje demasiado largo' });
  }
  const digits = String(recipient || '').replace(/\D/g, '');
  if (digits.length < 6 || digits.length > 15) {
    return res.status(400).json({ error: 'recipient invalido' });
  }
  if (!ready) {
    return res.status(503).json({ error: 'WhatsApp no conectado (abre /qr)' });
  }
  try {
    const numberId = await client.getNumberId(digits);
    if (!numberId) {
      return res.status(404).json({ error: 'Numero no registrado en WhatsApp' });
    }
    const sent = await client.sendMessage(numberId._serialized, body);
    res.json({ ok: true, id: sent && sent.id ? sent.id._serialized : null });
  } catch (error) {
    console.error('Error enviando:', error.message);
    res.status(500).json({ error: 'No se pudo enviar el mensaje' });
  }
});

// Entrantes pendientes (los mas antiguos primero, maximo INBOX_MAX_RETURN)
app.get('/inbox', requireKey, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(inbox.slice(0, INBOX_MAX_RETURN));
});

// Confirma un entrante ya mostrado por MyOS: { id }
app.post('/delete_in', requireKey, (req, res) => {
  const id = Number((req.body || {}).id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ error: 'id invalido' });
  }
  const index = inbox.findIndex((message) => message.id === id);
  if (index < 0) return res.json({ ok: true, removed: false });
  inbox.splice(index, 1);
  res.json({ ok: true, removed: true });
});

app.post('/inbox/clear', requireKey, (req, res) => {
  inbox.length = 0;
  res.json({ ok: true });
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((error, req, res, next) => {
  if (error && error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Cuerpo demasiado grande' });
  }
  if (error) return res.status(400).json({ error: 'JSON invalido' });
  next();
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Bot escuchando en el puerto ${PORT}`);
});

async function shutdown(signal) {
  console.log(`Cerrando (${signal})...`);
  server.close();
  try { await client.destroy(); } catch (error) { /* sin sesion activa */ }
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
