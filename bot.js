import { Client } from 'whatsapp-web.js';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import express from 'express';

const client = new Client({
    puppeteer: {
        executablePath: '/usr/bin/chromium',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

let currentQR = null;

// Evento QR: guarda la cadena y muestra en consola
client.on('qr', qr => {
    currentQR = qr;
    console.log('🔑 Nuevo QR recibido');
    qrcode.generate(qr, { small: true }); // ASCII en consola
});

// Evento ready
client.on('ready', () => {
    console.log('✅ Bot listo y conectado a WhatsApp');
});

// Mensajes entrantes
client.on('message', message => {
    console.log(`📩 Mensaje recibido: ${message.body}`);
});

client.initialize();

// --- Servidor Express para visualizar QR ---
const app = express();

app.get('/qr', async (req, res) => {
    if (!currentQR) {
        return res.send('No hay QR disponible todavía');
    }
    const qrImage = await QRCode.toDataURL(currentQR);
    res.send(`<h1>Escanea este QR</h1><img src="${qrImage}" />`);
});

app.listen(3000, () => console.log('🌐 Endpoint QR en http://localhost:3000/qr'));
