import { Client } from 'whatsapp-web.js';
import qrcode from 'qrcode-terminal';

const client = new Client({
    puppeteer: {
        executablePath: '/usr/bin/chromium',
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

client.on('qr', qr => {
    qrcode.generate(qr, { small: true });
console.log('🔑 QR string:', qr);
});

client.on('ready', () => {
    console.log('✅ Bot listo y conectado a WhatsApp');
});

client.on('message', message => {
    console.log(`📩 Mensaje recibido: ${message.body}`);
    // Aquí puedes añadir tu lógica para enviar a Cloudflare Worker/D1
});

client.initialize();
