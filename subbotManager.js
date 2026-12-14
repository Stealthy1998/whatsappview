const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const { MAX_CACHE_ITEMS } = require('./config');

const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const ALLOWED_FILE = path.join(DATA_DIR, 'allowed_subbots.json');

const activeSessions = new Map(); // userNumber -> sock
const pairingInProgress = new Set(); // userNumber

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  if (!fs.existsSync(ALLOWED_FILE)) {
    fs.writeFileSync(ALLOWED_FILE, JSON.stringify({ allowed: [] }, null, 2));
  }
}

function cleanNumber(raw) {
  return String(raw || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function loadAllowedNumbers() {
  ensureDirs();
  try {
    const data = JSON.parse(fs.readFileSync(ALLOWED_FILE, 'utf8'));
    return Array.isArray(data.allowed) ? data.allowed.map(cleanNumber).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function saveAllowedNumbers(list) {
  ensureDirs();
  const unique = [...new Set(list.map(cleanNumber).filter(Boolean))];
  fs.writeFileSync(ALLOWED_FILE, JSON.stringify({ allowed: unique }, null, 2));
}

function authorizeSubBot(numberOrJid) {
  const num = cleanNumber(numberOrJid);
  if (!num) return { ok: false, reason: 'invalid' };
  const current = loadAllowedNumbers();
  if (current.includes(num)) return { ok: false, reason: 'already', number: num };
  current.push(num);
  saveAllowedNumbers(current);
  return { ok: true, number: num };
}

function revokeSubBotAuth(numberOrJid) {
  const num = cleanNumber(numberOrJid);
  if (!num) return { ok: false, reason: 'invalid' };
  const current = loadAllowedNumbers();
  if (!current.includes(num)) return { ok: false, reason: 'not_found', number: num };
  const filtered = current.filter((n) => n !== num);
  saveAllowedNumbers(filtered);
  return { ok: true, number: num };
}

function isAllowedForSubBot(numberOrJid, owners = []) {
  const num = cleanNumber(numberOrJid);
  if (!num) return false;
  const cleanOwners = owners.map(cleanNumber).filter(Boolean);
  if (cleanOwners.includes(num)) return true;
  return loadAllowedNumbers().includes(num);
}

function listAllowedSubBots() {
  return loadAllowedNumbers();
}

function extractViewOnceMedia(messageObj) {
  if (!messageObj) return null;

  const unwrapped =
    messageObj.viewOnceMessage?.message ||
    messageObj.viewOnceMessageV2?.message ||
    messageObj.viewOnceMessageV2Extension?.message ||
    messageObj.ephemeralMessage?.message ||
    messageObj;

  if (unwrapped.imageMessage?.viewOnce) {
    return { mediaMessage: unwrapped.imageMessage, type: 'image', fullMessage: { message: unwrapped } };
  }
  if (unwrapped.videoMessage?.viewOnce) {
    return { mediaMessage: unwrapped.videoMessage, type: 'video', fullMessage: { message: unwrapped } };
  }
  if (
    messageObj.viewOnceMessage?.message?.imageMessage ||
    messageObj.viewOnceMessageV2?.message?.imageMessage ||
    messageObj.viewOnceMessageV2Extension?.message?.imageMessage
  ) {
    return { mediaMessage: unwrapped.imageMessage, type: 'image', fullMessage: { message: unwrapped } };
  }
  if (
    messageObj.viewOnceMessage?.message?.videoMessage ||
    messageObj.viewOnceMessageV2?.message?.videoMessage ||
    messageObj.viewOnceMessageV2Extension?.message?.videoMessage
  ) {
    return { mediaMessage: unwrapped.videoMessage, type: 'video', fullMessage: { message: unwrapped } };
  }

  return null;
}

function hasDownloadableSource(mediaMessage) {
  if (!mediaMessage) return false;
  return Boolean(mediaMessage.url || mediaMessage.directPath);
}

function isFromTargetUser(msg, sock, targetNumber) {
  if (msg?.key?.fromMe) return true;

  const candidates = [
    msg?.key?.participant,
    msg?.key?.participantAlt,
    msg?.key?.remoteJid,
    msg?.key?.remoteJidAlt,
    sock?.user?.id,
    sock?.user?.lid,
  ].filter(Boolean);

  return candidates.some((jid) => cleanNumber(jid) === targetNumber);
}

async function stopSubBot(userId, deleteSession = false) {
  const num = cleanNumber(userId);
  const existing = activeSessions.get(num);
  if (existing) {
    try {
      existing.end(undefined);
    } catch (_) {}
    activeSessions.delete(num);
  }
  pairingInProgress.delete(num);

  if (deleteSession) {
    const sessionPath = path.join(SESSIONS_DIR, `subbot_${num}`);
    if (fs.existsSync(sessionPath)) {
      fs.rmSync(sessionPath, { recursive: true, force: true });
    }
  }
}

async function startSubBot(userId, mainSock = null, notifyChatId = null, owners = []) {
  const num = cleanNumber(userId);
  if (!num) return null;

  const sessionPath = path.join(SESSIONS_DIR, `subbot_${num}`);
  const hasSessionDir = fs.existsSync(sessionPath);
  if (!isAllowedForSubBot(num, owners) && !hasSessionDir) {
    if (mainSock && notifyChatId) {
      await mainSock.sendMessage(notifyChatId, {
        text: '🔒 *ACCESO RESTRINGIDO*\n\nTu numero no esta autorizado para vincular un Sub-Bot.',
      });
    }
    return null;
  }

  if (activeSessions.has(num) || pairingInProgress.has(num)) {
    if (mainSock && notifyChatId) {
      await mainSock.sendMessage(notifyChatId, {
        text: `⚠️ Ya existe una sesion o vinculacion activa para el sub-bot \`${num}\`.`,
      });
    }
    return activeSessions.get(num) || null;
  }

  ensureDirs();
  pairingInProgress.add(num);

  const subViewOnceCache = new Map();
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '120.0.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  let pairingRequested = false;

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (
      connection === 'connecting' &&
      !sock.authState.creds.registered &&
      mainSock &&
      notifyChatId &&
      !pairingRequested
    ) {
      pairingRequested = true;
      setTimeout(async () => {
        try {
          if (sock.authState.creds.registered) return;
          const code = await sock.requestPairingCode(num);
          const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;

          await mainSock.sendMessage(notifyChatId, {
            text:
              `🔑 *CODIGO DE VINCULACION SUB-BOT*\n\n` +
              `Numero: \`${num}\`\n` +
              `Codigo: *${formattedCode}*\n\n` +
              `1. Abre WhatsApp > Dispositivos vinculados.\n` +
              `2. Toca "Vincular con el numero de telefono".\n` +
              `3. Ingresa el codigo.`,
          });
        } catch (err) {
          pairingRequested = false;
          pairingInProgress.delete(num);
          if (mainSock && notifyChatId) {
            await mainSock.sendMessage(notifyChatId, {
              text: `❌ Error al generar codigo para \`${num}\`: ${err?.message || 'error'}`,
            });
          }
        }
      }, 4000);
    }

    if (connection === 'open') {
      pairingInProgress.delete(num);
      activeSessions.set(num, sock);

      if (mainSock && notifyChatId) {
        await mainSock.sendMessage(notifyChatId, {
          text: `✅ *SUB-BOT CONECTADO* (\`${num}\`)\n\nAnti View Once activo: reacciona con cualquier emoji a una foto o video temporal y te llegara a tu DM.`,
        });
      }
    } else if (connection === 'close') {
      pairingInProgress.delete(num);
      activeSessions.delete(num);

      const err = lastDisconnect?.error;
      const statusCode = err instanceof Boom ? err.output?.statusCode : err?.output?.statusCode;

      if (statusCode === DisconnectReason.loggedOut) {
        if (fs.existsSync(sessionPath)) {
          fs.rmSync(sessionPath, { recursive: true, force: true });
        }
        return;
      }

      if (isAllowedForSubBot(num, owners)) {
        setTimeout(() => {
          startSubBot(num, null, null, owners);
        }, 8000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg?.message) continue;

      if (msg.message.reactionMessage) {
        const reaction = msg.message.reactionMessage;
        const emoji = reaction.text;
        // Cualquier reaccion no vacia del dueno del sub-bot dispara el envio
        if (!emoji) continue;
        if (!isFromTargetUser(msg, sock, num)) continue;

        const targetId = reaction.key?.id;
        if (!targetId) continue;

        const cached = subViewOnceCache.get(targetId);
        if (!cached) continue;

        const dmJid = `${num}@s.whatsapp.net`;

        try {
          const buffer = await downloadMediaMessage(
            cached.msg,
            'buffer',
            {},
            {
              logger: pino({ level: 'silent' }),
              reuploadRequest: sock.updateMediaMessage,
            }
          );

          if (cached.extracted.type === 'video') {
            await sock.sendMessage(dmJid, {
              video: buffer,
              caption: `🎥 *View Once recuperado (${emoji})*`,
            });
          } else {
            await sock.sendMessage(dmJid, {
              image: buffer,
              caption: `📸 *Foto View Once recuperada (${emoji})*`,
            });
          }
        } catch (err) {
          await sock.sendMessage(dmJid, {
            text: `⚠️ Sub-Bot: no se pudo descargar el archivo temporal (${err?.message || 'error'}).`,
          });
        }
        continue;
      }

      const id = msg?.key?.id;
      if (!id) continue;
      const extracted = extractViewOnceMedia(msg.message);
      if (!extracted || !hasDownloadableSource(extracted.mediaMessage)) continue;

      subViewOnceCache.set(id, { msg, extracted, savedAt: Date.now() });
      if (subViewOnceCache.size > MAX_CACHE_ITEMS) {
        const oldestKey = subViewOnceCache.keys().next().value;
        subViewOnceCache.delete(oldestKey);
      }
    }
  });

  return sock;
}

function loadExistingSubBots(owners = []) {
  ensureDirs();
  const allowed = loadAllowedNumbers();
  const folders = fs.readdirSync(SESSIONS_DIR);

  for (const folder of folders) {
    if (!folder.startsWith('subbot_')) continue;
    const num = cleanNumber(folder.replace('subbot_', ''));
    if (!num) continue;
    if (!allowed.includes(num) && !owners.map(cleanNumber).includes(num)) continue;
    startSubBot(num, null, null, owners);
  }
}

module.exports = {
  cleanNumber,
  authorizeSubBot,
  revokeSubBotAuth,
  isAllowedForSubBot,
  listAllowedSubBots,
  startSubBot,
  stopSubBot,
  loadExistingSubBots,
  activeSessions,
};
