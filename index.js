const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const {
  OWNER_NUMBER,
  OWNERS,
  PREFIX,
  MAX_CACHE_ITEMS,
} = require('./config');

const {
  cleanNumber,
  authorizeSubBot,
  revokeSubBotAuth,
  isAllowedForSubBot,
  listAllowedSubBots,
  startSubBot,
  stopSubBot,
  loadExistingSubBots,
  activeSessions,
} = require('./subbotManager');

const DATA_DIR = path.join(__dirname, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'messages_cache.json');
const messageCache = new Map();

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function trimCache() {
  const max = MAX_CACHE_ITEMS || 500;
  while (messageCache.size > max) {
    const firstKey = messageCache.keys().next().value;
    messageCache.delete(firstKey);
  }
}

function loadCacheFromDisk() {
  ensureDataDir();
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (data && typeof data === 'object') {
      for (const [id, item] of Object.entries(data)) {
        if (id && item && item.msg) messageCache.set(id, item);
      }
      trimCache();
    }
  } catch (_) {}
}

function saveCacheToDisk() {
  ensureDataDir();
  try {
    const obj = {};
    for (const [k, v] of messageCache.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(CACHE_FILE, JSON.stringify(obj));
  } catch (_) {}
}

function unwrapMessage(msgContent) {
  let curr = msgContent;
  const seen = new Set();
  while (curr && typeof curr === 'object' && !seen.has(curr)) {
    seen.add(curr);
    curr =
      curr.viewOnceMessage?.message ||
      curr.viewOnceMessageV2?.message ||
      curr.viewOnceMessageV2Extension?.message ||
      curr.ephemeralMessage?.message ||
      curr.documentWithCaptionMessage?.message ||
      null;
  }
  return curr || {};
}

function extractMediaFromContent(msgContent) {
  if (!msgContent || typeof msgContent !== 'object') return null;
  const u = unwrapMessage(msgContent);
  if (u.videoMessage) {
    return { type: 'video', cleanMessage: { videoMessage: u.videoMessage } };
  }
  if (u.imageMessage) {
    return { type: 'image', cleanMessage: { imageMessage: u.imageMessage } };
  }
  return null;
}

function saveAnyMessage(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;

  messageCache.set(id, {
    msg,
    savedAt: Date.now(),
  });
  trimCache();
  saveCacheToDisk();
}

function isOwnerMessage(msg, sock) {
  if (msg?.key?.fromMe) return true;
  const candidates = [
    msg?.key?.participant,
    msg?.key?.participantAlt,
    msg?.key?.remoteJid,
    msg?.key?.remoteJidAlt,
    sock?.user?.id,
    sock?.user?.lid,
  ].filter(Boolean);
  return candidates.some((jid) => OWNERS.includes(cleanNumber(jid)));
}

function getSenderNumber(msg, sock) {
  const raw = msg?.key?.fromMe
    ? sock?.user?.id
    : msg?.key?.participantAlt || msg?.key?.participant || msg?.key?.remoteJidAlt || msg?.key?.remoteJid;
  return cleanNumber(raw);
}

function resolveTargetNumber(msg, args) {
  const mentioned = msg?.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
  if (mentioned) return cleanNumber(mentioned);
  const quotedParticipant = msg?.message?.extendedTextMessage?.contextInfo?.participant;
  if (args.length === 0 && quotedParticipant) return cleanNumber(quotedParticipant);
  if (args[0]) return cleanNumber(args[0]);
  return '';
}

// Envio estrictamente silencioso al DM del owner (sin responder en el chat/grupo)
async function recoverSilentlyToOwnerDM(targetMsg, triggerLabel, sock) {
  if (!targetMsg?.message) return;
  const media = extractMediaFromContent(targetMsg.message);
  if (!media) return;

  const ownerNum = cleanNumber(OWNER_NUMBER) || cleanNumber(sock?.user?.id);
  const dmJid = `${ownerNum}@s.whatsapp.net`;
  const downloadPayload = { key: targetMsg.key, message: media.cleanMessage };

  try {
    const buffer = await downloadMediaMessage(
      downloadPayload,
      'buffer',
      {},
      {
        logger: pino({ level: 'silent' }),
        reuploadRequest: sock.updateMediaMessage,
      }
    );

    if (media.type === 'video') {
      await sock.sendMessage(dmJid, {
        video: buffer,
        caption: `🎥 *Recuperado en silencio (${triggerLabel})*`,
      });
    } else {
      await sock.sendMessage(dmJid, {
        image: buffer,
        caption: `📸 *Recuperado en silencio (${triggerLabel})*`,
      });
    }
  } catch (_) {}
}

async function startBot() {
  loadCacheFromDisk();
  const { state, saveCreds } = await useMultiFileAuthState('./auth');

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '120.0.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n--- ESCANEA ESTE CODIGO QR EN WHATSAPP ---\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode !== DisconnectReason.loggedOut) {
        startBot();
      }
    } else if (connection === 'open') {
      const connectedNum = cleanNumber(sock?.user?.id);
      console.log(
        `Bot conectado (${connectedNum || 'listo'}) -> DM silencioso: ${cleanNumber(OWNER_NUMBER) || connectedNum}@s.whatsapp.net | Cache: ${messageCache.size}`
      );
      loadExistingSubBots(OWNERS);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!Array.isArray(messages)) return;
    if (type !== 'notify' && type !== 'append') return;

    for (const msg of messages) {
      if (!msg?.message) continue;

      // 1) Reaccion con cualquier emoji del owner -> envio silencioso a su DM
      if (msg.message.reactionMessage) {
        const rx = msg.message.reactionMessage;
        const targetId = rx.key?.id;
        if (rx.text && isOwnerMessage(msg, sock) && targetId) {
          const cached = messageCache.get(targetId);
          if (cached?.msg) {
            await recoverSilentlyToOwnerDM(cached.msg, rx.text, sock);
          }
        }
        continue;
      }

      // 2) Respuesta con texto citando el mensaje -> envio silencioso a su DM
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedId = ctxInfo?.stanzaId;
      const quotedMessage = ctxInfo?.quotedMessage;
      const body = msg.message.conversation || msg.message.extendedTextMessage?.text || '';

      if (quotedId && body && isOwnerMessage(msg, sock)) {
        const cached = messageCache.get(quotedId);
        if (cached?.msg) {
          await recoverSilentlyToOwnerDM(cached.msg, body.slice(0, 24), sock);
        } else if (quotedMessage) {
          await recoverSilentlyToOwnerDM(
            {
              key: { remoteJid: msg.key.remoteJid, id: quotedId, participant: ctxInfo?.participant },
              message: quotedMessage,
            },
            body.slice(0, 24),
            sock
          );
        }
      }

      // 3) Guardar todo mensaje entrante/saliente en memoria y disco
      saveAnyMessage(msg);

      if (!body.startsWith(PREFIX)) continue;

      const args = body.slice(PREFIX.length).trim().split(/\s+/);
      const command = (args.shift() || '').toLowerCase();
      const from = msg.key.remoteJid;
      const senderNum = getSenderNumber(msg, sock);
      const isOwner = isOwnerMessage(msg, sock);

      if (command === 'autorizar') {
        if (!isOwner) {
          await sock.sendMessage(from, { text: '❌ Solo el dueno puede autorizar sub-bots.' }, { quoted: msg });
          continue;
        }
        const targetNum = resolveTargetNumber(msg, args);
        const res = authorizeSubBot(targetNum);
        if (!res.ok) {
          const msgText =
            res.reason === 'already'
              ? `ℹ️ El numero \`${res.number}\` ya estaba autorizado.`
              : '❌ Indica un numero valido o menciona a alguien.';
          await sock.sendMessage(from, { text: msgText }, { quoted: msg });
          continue;
        }
        await sock.sendMessage(
          from,
          { text: `✅ Sub-Bot autorizado para \`${res.number}\`. Ya puede usar \`${PREFIX}serbot\`.` },
          { quoted: msg }
        );
        continue;
      }

      if (command === 'desautorizar') {
        if (!isOwner) {
          await sock.sendMessage(from, { text: '❌ Solo el dueno puede desautorizar sub-bots.' }, { quoted: msg });
          continue;
        }
        const targetNum = resolveTargetNumber(msg, args);
        const res = revokeSubBotAuth(targetNum);
        if (!res.ok) {
          const msgText =
            res.reason === 'not_found'
              ? `ℹ️ El numero \`${res.number}\` no estaba en la lista de autorizados.`
              : '❌ Indica un numero valido o menciona a alguien.';
          await sock.sendMessage(from, { text: msgText }, { quoted: msg });
          continue;
        }
        await stopSubBot(res.number, true);
        await sock.sendMessage(
          from,
          { text: `🗑️ Autorizacion revocada y sesion cerrada para \`${res.number}\`.` },
          { quoted: msg }
        );
        continue;
      }

      if (command === 'listaserbots') {
        if (!isOwner) {
          await sock.sendMessage(from, { text: '❌ Solo el dueno puede ver la lista de sub-bots.' }, { quoted: msg });
          continue;
        }
        const allowed = listAllowedSubBots();
        if (allowed.length === 0) {
          await sock.sendMessage(from, { text: '📋 No hay sub-bots autorizados actualmente.' }, { quoted: msg });
          continue;
        }
        const lines = allowed.map((num) => {
          const stateLabel = activeSessions.has(num) ? '🟢 Activo' : '⚪ Sin sesion activa';
          return `• \`${num}\` — ${stateLabel}`;
        });
        await sock.sendMessage(
          from,
          { text: `📋 *SUB-BOTS AUTORIZADOS*\n\n${lines.join('\n')}` },
          { quoted: msg }
        );
        continue;
      }

      if (['serbot', 'subbot', 'code'].includes(command)) {
        if (!isAllowedForSubBot(senderNum, OWNERS)) {
          await sock.sendMessage(
            from,
            { text: '🔒 *ACCESO RESTRINGIDO*\n\nNo estas autorizado para vincular un Sub-Bot.' },
            { quoted: msg }
          );
          continue;
        }

        const requestedNum = args[0] ? cleanNumber(args[0]) : senderNum;
        if (!isOwner && requestedNum !== senderNum) {
          await sock.sendMessage(
            from,
            { text: '❌ Solo puedes vincular tu propio numero como sub-bot.' },
            { quoted: msg }
          );
          continue;
        }

        await sock.sendMessage(from, { text: `⏳ Iniciando sub-bot para \`${requestedNum}\`...` }, { quoted: msg });
        await startSubBot(requestedNum, sock, from, OWNERS);
      }
    }
  });
}

process.on('uncaughtException', (e) => console.error('UNCAUGHT:', e));
process.on('unhandledRejection', (e) => console.error('UNHANDLED:', e));

startBot();
