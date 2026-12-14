# Anti View Once Bot (Cualquier Reacción) + Sub-Bots

Bot limpio en Node.js con Baileys enfocado en recuperar fotos/videos temporales (*View Once*) **al reaccionar con cualquier emoji**, enviándolos al DM del dueño de cada sesión, más gestión de Sub-Bots.

## 1. Dónde va tu número de Owner
Abre **`config.js`** y pon tu número en formato internacional (sin `+`, guiones ni espacios):

```javascript
const OWNER_NUMBER = process.env.OWNER_NUMBER || '573114961087';
```

## 2. Escanear el QR y tomar el control
1. Extrae el `.zip` y entra a la carpeta `antiviewonce-bot`.
2. Configura `OWNER_NUMBER` en `config.js`.
3. Instala dependencias e inicia:
   ```bash
   npm install
   npm start
   ```
4. Escanea el **código QR** desde tu WhatsApp en **Dispositivos vinculados > Vincular un dispositivo**.

## 3. Cómo funciona el Anti View Once
- Reacciona con **cualquier emoji** a una foto o video *View Once* (en chat privado o grupo) y te llegará directo a tu DM (`<OWNER_NUMBER>@s.whatsapp.net`).
- Si quitas la reacción, no se dispara nada.

## 4. Comandos de Sub-Bots
- `/autorizar <numero o @mencion>` — Autoriza a un usuario para vincular un Sub-Bot (solo owner).
- `/desautorizar <numero o @mencion>` — Quita autorización y borra la sesión del Sub-Bot (solo owner).
- `/listaserbots` — Lista números autorizados y su estado (solo owner).
- `/serbot` (o `/subbot`, `/code`) — Genera el código de 8 dígitos para vincular el Sub-Bot. Cuando su dueño reacciona con **cualquier emoji** a un *View Once*, le llega a su propio DM.
