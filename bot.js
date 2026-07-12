import pkg from "whatsapp-web.js";
const { Client, LocalAuth } = pkg;
import axios from "axios";
import qrcode from "qrcode-terminal";

// URL de tu Worker en Cloudflare
const WORKER_URL = "https://whatsapp-worker.alexisgioia520.workers.dev";

const client = new Client({
  authStrategy: new LocalAuth()
});

client.on("qr", (qr) => {
  qrcode.generate(qr, { small: true });
});

client.on("ready", () => {
  console.log("✅ Bot conectado a WhatsApp");

  // Cada 15 segundos consulta el outbox
  setInterval(async () => {
    try {
      const res = await axios.get(`${WORKER_URL}/outbox`);
      const outbound = res.data;

      for (const msg of outbound) {
        console.log("➡️ Enviando mensaje saliente:", msg);
        await client.sendMessage(msg.recipient, msg.body);

        // Borrar después de enviar
        await axios.post(`${WORKER_URL}/delete`, { id: msg.id });
      }
    } catch (err) {
      console.error("❌ Error consultando Worker:", err.message);
    }
  }, 15000);
});

// Guardar mensajes entrantes
client.on("message", async (msg) => {
  console.log(`📩 Mensaje recibido de ${msg.from}: ${msg.body}`);

  try {
    await axios.post(`${WORKER_URL}/message`, {
      body: msg.body,
      sender: msg.from
    });
    console.log("✅ Mensaje entrante guardado en Worker");
  } catch (error) {
    console.error("❌ Error al enviar al Worker:", error.message);
  }
});

client.initialize();
