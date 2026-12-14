const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');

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

const mainViewOnceCache = new Map();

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

function saveViewOnceIfValid(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;

  const extracted = extractViewOnceMedia(msg.message);
  if (!extracted || !hasDownloadableSource(extracted.mediaMessage)) return;

  mainViewOnceCache.set(id, { msg, extracted, savedAt: Date.now() });
  if (mainViewOnceCache.size > MAX_CACHE_ITEMS) {
    const oldestKey = mainViewOnceCache.keys().next().value;
    mainViewOnceCache.delete(oldestKey);
  }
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
    : (msg?.key?.participantAlt || msg?.key?.participant || msg?.key?.remoteJidAlt || msg?.key?.remoteJid);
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

async function handleMainReaction(reactionMsg, sock) {
  const reaction = reactionMsg?.message?.reactionMessage;
  if (!reaction) return;

  const emoji = reaction.text;
  // Cualquier emoji no vacio funciona; quitar reaccion (text == '') se ignora
  if (!emoji) return;

  // Solo si la reaccion es tuya (owner)
  if (!isOwnerMessage(reactionMsg, sock)) return;

  const targetId = reaction.key?.id;
  if (!targetId) return;

  const cached = mainViewOnceCache.get(targetId);
  if (!cached) return;

  const ownerNum = cleanNumber(OWNER_NUMBER) || cleanNumber(sock?.user?.id);
  const dmJid = `${ownerNum}@s.whatsapp.net`;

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
      text: `⚠️ No se pudo descargar el archivo temporal (${err?.message || 'error'}).`,
    });
  }
}

async function startBot() {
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
      console.log(`Bot principal conectado (${connectedNum || 'sin ID'}) -> Owner DM: ${cleanNumber(OWNER_NUMBER) || connectedNum}@s.whatsapp.net`);
      loadExistingSubBots(OWNERS);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg?.message) continue;

      if (msg.message.reactionMessage) {
        await handleMainReaction(msg, sock);
        continue;
      }

      saveViewOnceIfValid(msg);

      const body =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';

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
              : '❌ Indica un numero valido (ej: `/autorizar 573001234567`) o menciona a alguien.';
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

startBot();
