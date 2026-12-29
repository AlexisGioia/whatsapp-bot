import whatsappWeb from 'whatsapp-web.js';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';

// Configuracion por variables de entorno (Railway > Variables)
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = (process.env.API_KEY || '').trim();
const AUTH_PATH = process.env.AUTH_PATH || './.wwebjs_auth';
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/chromium';
const INBOX_FILE = process.env.INBOX_FILE ||
  path.join(path.dirname(AUTH_PATH), 'inbox.json');

const INBOX_LIMIT = 100;        // entrantes guardados en memoria/archivo
const INBOX_MAX_RETURN = 3;     // entrantes devueltos por GET /inbox (caben en MyOS)
const INBOX_BODY_MAX = 240;     // recorte del cuerpo devuelto en /inbox
const SEND_BODY_MAX = 4000;     // largo maximo de un mensaje saliente

if (!API_KEY) {
  console.error('Falta la variable de entorno API_KEY');
  process.exit(1);
}

const { Client, LocalAuth } = whatsappWeb;

let client = null;
let starting = false;
let restartTimer = null;
let ready = false;
let currentQR = null;
let nextIncomingId = 1;
const inbox = [];
// IDs de los mensajes que envia la propia API (/send), para no reingresarlos
// cuando llegan por message_create (la cuenta vinculada tambien ve sus propios
// envios). recentSends cubre la carrera entre sendMessage() y message_create.
const sentIds = new Set();
const recentSends = [];

function rememberSend(digits, body) {
  const now = Date.now();
  recentSends.push({ digits, body: body.trim(), at: now });
  while (recentSends.length > 20 || (recentSends.length &&
         now - recentSends[0].at > 60000)) recentSends.shift();
}

function consumeRecentSend(digits, body) {
  const now = Date.now();
  const text = body.trim();
  for (let i = recentSends.length - 1; i >= 0; i--) {
    const item = recentSends[i];
    if (now - item.at > 30000) continue;
    if (item.digits === digits && item.body === text) {
      recentSends.splice(i, 1);
      return true;
    }
  }
  return false;
}

// --- Cola de entrantes persistida junto a la sesion (si hay volumen) ---

function loadInbox() {
  try {
    const data = JSON.parse(fs.readFileSync(INBOX_FILE, 'utf8'));
    if (!Array.isArray(data)) return;
    for (const item of data) {
      if (!item || typeof item.body !== 'string' || !item.sender) continue;
      inbox.push({
        id: nextIncomingId++,
        body: item.body.slice(0, INBOX_BODY_MAX),
        sender: String(item.sender),
        outgoing: item.outgoing === true,
        timestamp: Number(item.timestamp) || Math.floor(Date.now() / 1000)
      });
    }
    if (inbox.length > INBOX_LIMIT) inbox.splice(0, inbox.length - INBOX_LIMIT);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('No se pudo cargar la cola de entrantes:', error.message);
    }
  }
}

function saveInbox() {
  try {
    fs.writeFileSync(INBOX_FILE, JSON.stringify(inbox));
  } catch (error) {
    // Sin volumen persistente: la cola queda solo en memoria.
  }
}

loadInbox();

// --- Resolucion del remitente ---

// WhatsApp identifica cada vez mas a los remitentes con un "LID" (@lid), no
// con el telefono. Se resuelve al numero real (PN) para que MyOS no cree
// contactos distintos para la misma persona.
async function resolveSender(instance, message, from) {
  if (from.endsWith('@lid')) {
    try {
      const rows = await instance.getContactLidAndPhone([from]);
      const pn = rows && rows[0] && rows[0].pn;
      if (pn) {
        const digits = String(pn).replace(/@.*$/, '').replace(/\D/g, '');
        if (digits.length >= 6) return digits;
      }
    } catch (error) {
      // Se intenta con el contacto mas abajo.
    }
  }
  try {
    const contact = await message.getContact();
    if (contact && contact.number && /^\d{6,}$/.test(String(contact.number))) {
      return String(contact.number);
    }
  } catch (error) {
    // Sin contacto: respaldo con el identificador.
  }
  return from.replace(/@(c\.us|g\.us|lid|s\.whatsapp\.net)$/i, '').replace(/\D/g, '');
}

function pushIncoming(sender, body, outgoing = false) {
  inbox.push({
    id: nextIncomingId++,
    body: body.slice(0, INBOX_BODY_MAX),
    sender,
    outgoing: Boolean(outgoing),
    timestamp: Math.floor(Date.now() / 1000)
  });
  if (inbox.length > INBOX_LIMIT) inbox.splice(0, inbox.length - INBOX_LIMIT);
  saveInbox();
  console.log(`${outgoing ? 'Saliente' : 'Entrante'} ${outgoing ? 'para' : 'de'} ${sender}: ${body.slice(0, 80)}`);
}

async function handleIncoming(instance, message) {
  try {
    if (!message || message.fromMe) return;
    const from = String(message.from || '');
    if (!from || from === 'status@broadcast' || from.endsWith('@g.us')) return;
    const body = String(message.body || '').trim();
    if (!body) return;
    const sender = await resolveSender(instance, message, from);
    if (!sender) return;
    pushIncoming(sender, body);
  } catch (error) {
    console.error('Error procesando entrante:', error.message);
  }
}

// Mensajes escritos por el dueno de la cuenta desde su telefono u otro
// dispositivo vinculado (whatsapp-web.js los entrega como message_create con
// fromMe=true). Se registran como salientes (outgoing=true) en el chat del
// destinatario para que MyOS los muestre igual que los enviados desde el
// ESP32; los que envia la propia API (/send) se descartan por ID o por el
// registro temporal de envios.
async function handleOwnMessage(instance, message) {
  try {
    if (!message || !message.fromMe) return;
    const id = message.id && message.id._serialized ? message.id._serialized : '';
    if (id && sentIds.has(id)) {
      sentIds.delete(id);
      return;
    }
    const from = String(message.from || '');
    const to = String(message.to || '');
    if (!from || !to) return;
    if (to === 'status@broadcast' || to.endsWith('@g.us') ||
        to.endsWith('@broadcast') || to.endsWith('@newsletter')) return;
    const body = String(message.body || '').trim();
    if (!body) return;
    const digits = to.replace(/@(c\.us|lid|s\.whatsapp\.net)$/i, '')
      .replace(/\D/g, '');
    if (!digits) return;
    if (consumeRecentSend(digits, body)) return;
    // Para chats individuales el destinatario ya es el numero real; solo los
    // @lid necesitan resolverse a telefono.
    const sender = to.endsWith('@lid') ?
      await resolveSender(instance, message, to) : digits;
    if (!sender) return;
    pushIncoming(sender, body, true);
  } catch (error) {
    console.error('Error procesando mensaje propio:', error.message);
  }
}

// --- Cliente de WhatsApp con recuperacion ante fallos ---

function attachClientHandlers(instance) {
  instance.on('qr', (qr) => {
    currentQR = qr;
    console.log('Nuevo QR recibido');
    qrcode.generate(qr, { small: true });
  });

  instance.on('authenticated', () => {
    currentQR = null;
    console.log('Sesion autenticada');
  });

  instance.on('auth_failure', (message) => {
    ready = false;
    console.error('Fallo de autenticacion:', message);
  });

  instance.on('ready', () => {
    ready = true;
    currentQR = null;
    console.log('Bot listo y conectado a WhatsApp');
  });

  instance.on('disconnected', (reason) => {
    ready = false;
    currentQR = null;
    console.warn('Bot desconectado:', reason);
    scheduleRestart(5000, 'desconectado');
  });

  // Los mensajes que llegan de WhatsApp se guardan en la cola de entrantes.
  // MyOS los recoge con GET /inbox y los confirma con POST /delete_in.
  instance.on('message', (message) => {
    void handleIncoming(instance, message);
  });
  // Mensajes enviados desde el propio telefono (cuenta vinculada).
  instance.on('message_create', (message) => {
    void handleOwnMessage(instance, message);
  });
}

async function destroyInstance(instance) {
  if (!instance) return;
  try {
    await Promise.race([
      instance.destroy(),
      new Promise((resolve) => setTimeout(resolve, 8000))
    ]);
  } catch (error) {
    // El navegador ya estaba caido.
  }
}

function scheduleRestart(delayMs, reason) {
  if (restartTimer) return;
  console.warn(`Reiniciando cliente en ${Math.round(delayMs / 1000)} s (${reason})`);
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    const old = client;
    client = null;
    ready = false;
    currentQR = null;
    await destroyInstance(old);
    void startClient();
  }, delayMs);
}

async function startClient() {
  if (starting || client) return;
  starting = true;
  const instance = new Client({
    authStrategy: new LocalAuth({ dataPath: AUTH_PATH }),
    puppeteer: {
      executablePath: CHROME_PATH,
      headless: true,
      timeout: 60000,
      protocolTimeout: 180000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding'
      ]
    }
  });
  attachClientHandlers(instance);
  try {
    console.log('Iniciando cliente de WhatsApp...');
    await instance.initialize();
  } catch (error) {
    console.error('No se pudo iniciar WhatsApp:',
      error && error.message ? error.message : error);
    ready = false;
    currentQR = null;
    starting = false;
    await destroyInstance(instance);
    scheduleRestart(10000, 'fallo al iniciar');
    return;
  }
  client = instance;
  starting = false;
}

// Errores internos de whatsapp-web.js/puppeteer (por ejemplo el timeout de
// inject al recargar la pagina) no deben tumbar el contenedor.
process.on('unhandledRejection', (reason) => {
  const text = reason && reason.message ? reason.message : String(reason);
  console.error('Rechazo no manejado:', text);
  if (/inject|Waiting failed|Target closed|Session closed|Protocol error/i.test(text)) {
    scheduleRestart(3000, 'error interno de WhatsApp Web');
  }
});

process.on('uncaughtException', (error) => {
  console.error('Excepcion no capturada:',
    error && error.stack ? error.stack : error);
  if (/inject|Waiting failed|Target closed|Session closed|Protocol error/i.test(
    String(error && error.message ? error.message : error))) {
    scheduleRestart(3000, 'excepcion de WhatsApp Web');
  }
});

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

// --- Servidor Express ---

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
  res.json({
    ok: true,
    ready,
    hasQr: Boolean(currentQR),
    pendingIncoming: inbox.length
  });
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
    return res.type('text/html').send(
      '<h1>Sin QR disponible todavia</h1><p>Recarga en unos segundos.</p>');
  }
  try {
    const qrImage = await QRCode.toDataURL(currentQR);
    res.type('text/html').send(
      `<h1>Escanea este QR</h1><img src="${qrImage}" alt="QR WhatsApp" />`);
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
  if (!ready || !client) {
    return res.status(503).json({ error: 'WhatsApp no conectado (abre /qr)' });
  }
  try {
    const numberId = await client.getNumberId(digits);
    if (!numberId) {
      return res.status(404).json({ error: 'Numero no registrado en WhatsApp' });
    }
    rememberSend(digits, body);
    const sent = await client.sendMessage(numberId._serialized, body);
    const sentId = sent && sent.id ? sent.id._serialized : null;
    if (sentId) {
      sentIds.add(sentId);
      if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
    }
    res.json({ ok: true, id: sentId });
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
  saveInbox();
  res.json({ ok: true, removed: true });
});

app.post('/inbox/clear', requireKey, (req, res) => {
  inbox.length = 0;
  saveInbox();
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
  try {
    if (restartTimer) clearTimeout(restartTimer);
    if (client) await destroyInstance(client);
  } catch (error) {
    // sin sesion activa
  }
  process.exit(0);
}

void startClient();
