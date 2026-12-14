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

function unwrapMessage(messageObj) {
  let curr = messageObj;
  const visited = new Set();
  while (curr && typeof curr === 'object' && !visited.has(curr)) {
    visited.add(curr);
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

function extractMediaFromContent(messageObj) {
  if (!messageObj || typeof messageObj !== 'object') return null;
  const u = unwrapMessage(messageObj);
  if (u.videoMessage) {
    return { type: 'video', cleanMessage: { videoMessage: u.videoMessage } };
  }
  if (u.imageMessage) {
    return { type: 'image', cleanMessage: { imageMessage: u.imageMessage } };
  }
  return null;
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

  const subCache = new Map();
  const cacheFile = path.join(DATA_DIR, `cache_subbot_${num}.json`);

  try {
    if (fs.existsSync(cacheFile)) {
      const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      for (const [k, v] of Object.entries(saved || {})) {
        if (k && v && v.msg) subCache.set(k, v);
      }
    }
  } catch (_) {}

  function saveSubCache() {
    try {
      const obj = {};
      for (const [k, v] of subCache.entries()) obj[k] = v;
      fs.writeFileSync(cacheFile, JSON.stringify(obj));
    } catch (_) {}
  }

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
          text: `✅ *SUB-BOT CONECTADO* (\`${num}\`)\n\nReacciona o responde con texto en silencio: el archivo llega directo a tu DM.`,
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

  async function sendSilentlyToSubOwner(targetMsg, label) {
    if (!targetMsg?.message) return;
    const media = extractMediaFromContent(targetMsg.message);
    if (!media) return;

    const dmJid = `${num}@s.whatsapp.net`;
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
          caption: `🎥 *Recuperado en silencio (${label})*`,
        });
      } else {
        await sock.sendMessage(dmJid, {
          image: buffer,
          caption: `📸 *Recuperado en silencio (${label})*`,
        });
      }
    } catch (_) {}
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!Array.isArray(messages)) return;
    if (type !== 'notify' && type !== 'append') return;

    for (const msg of messages) {
      if (!msg?.message) continue;

      if (msg.message.reactionMessage) {
        const rx = msg.message.reactionMessage;
        if (rx.text && isFromTargetUser(msg, sock, num) && rx.key?.id) {
          const cached = subCache.get(rx.key.id);
          if (cached?.msg) {
            await sendSilentlyToSubOwner(cached.msg, rx.text);
          }
        }
        continue;
      }

      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedId = ctxInfo?.stanzaId;
      const quotedMessage = ctxInfo?.quotedMessage;
      const body = msg.message.conversation || msg.message.extendedTextMessage?.text || '';

      if (quotedId && body && isFromTargetUser(msg, sock, num)) {
        const cached = subCache.get(quotedId);
        if (cached?.msg) {
          await sendSilentlyToSubOwner(cached.msg, body.slice(0, 24));
        } else if (quotedMessage) {
          await sendSilentlyToSubOwner(
            {
              key: { remoteJid: msg.key.remoteJid, id: quotedId, participant: ctxInfo?.participant },
              message: quotedMessage,
            },
            body.slice(0, 24)
          );
        }
      }

      const id = msg?.key?.id;
      if (!id) continue;
      subCache.set(id, { msg, savedAt: Date.now() });
      while (subCache.size > (MAX_CACHE_ITEMS || 500)) {
        const oldest = subCache.keys().next().value;
        subCache.delete(oldest);
      }
      saveSubCache();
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
