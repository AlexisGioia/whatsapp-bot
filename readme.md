# Bot de WhatsApp para MyOS (Railway)

Bot de WhatsApp basado en `whatsapp-web.js` (puppeteer + express). Es la **API
central**: cualquier dispositivo (MyOS Chat en el ESP32, curl, scripts) puede
enviar y recibir mensajes con solicitudes HTTP y la cabecera `x-api-key`.

```
WhatsApp <-> este bot (Railway, API central) <-HTTPS + x-api-key- MyOS Chat / curl
```

El Worker de `../whatsapp-worker` es un proxy opcional; no es necesario para
conectarse.

## Variables de entorno (Railway -> Variables)

| Variable | Descripcion |
|---|---|
| `API_KEY` | Obligatoria. Clave que deben enviar el Worker (`x-api-key`) y vos en `/qr?key=...`. |
| `PORT` | La asigna Railway; por defecto 3000. |
| `AUTH_PATH` | Carpeta de la sesion de WhatsApp (LocalAuth). Usa un volumen persistente, p. ej. `/data/.wwebjs_auth`. |
| `CHROME_PATH` | Ruta de Chromium; por defecto `/usr/bin/chromium` (ya instalado en el Dockerfile). |

En Railway: subir este repo como servicio con Dockerfile, agregar `API_KEY`, y
si se quiere conservar la vinculacion entre despliegues, montar un volumen en
`/data` y definir `AUTH_PATH=/data/.wwebjs_auth`.

## Vincular WhatsApp

1. Abrir `https://TU-DOMINIO.up.railway.app/qr?key=API_KEY` en el navegador.
2. Escanear el QR desde WhatsApp -> Dispositivos vinculados.
3. `GET /health` debe responder `{"ok":true,"ready":true,...}`.

Si Railway reinicia sin volumen persistente, hay que volver a escanear el QR.

## Endpoints

| Metodo | Ruta | Clave | Cuerpo / Respuesta |
|---|---|---|---|
| GET | `/` | no | Indice JSON con los endpoints |
| GET | `/health` | no | `{ ok, ready, hasQr, pendingIncoming }` |
| GET | `/qr` | si (`?key=` o `x-api-key`) | HTML con el QR |
| POST | `/send` | si | `{ "body": "...", "recipient": "5989..." }` -> envia por WhatsApp |
| GET | `/inbox` | si | hasta 3 entrantes pendientes: `[{ id, body, sender, timestamp }]` |
| POST | `/delete_in` | si | `{ "id": 1 }` -> confirma/elimina un entrante |
| POST | `/inbox/clear` | si | vacia la cola de entrantes |

La clave se envia en `x-api-key: API_KEY` o `Authorization: Bearer API_KEY`.

Notas:
- Remitentes `@lid`: el bot los resuelve al telefono real
  (`getContactLidAndPhone`/`getContact`) antes de guardarlos, para que MyOS no
  cree contactos duplicados. Los grupos y `status@broadcast` se ignoran.
- Los entrantes se guardan en memoria (maximo 100) y en `INBOX_FILE` (por
  defecto `inbox.json` junto a `AUTH_PATH`), de modo que sobreviven reinicios si
  `AUTH_PATH` esta en un volumen.
- Errores internos de whatsapp-web.js/puppeteer se registran sin tumbar el
  proceso; si el fallo es de WhatsApp Web, el cliente se destruye y recrea.
- `GET /inbox` devuelve como maximo 3 mensajes con el cuerpo recortado a 240
  caracteres para que la respuesta siempre quepa en el bufer de 4 KiB de MyOS.
- No subir `.wwebjs_auth/` al repositorio: contiene la sesion de WhatsApp.
