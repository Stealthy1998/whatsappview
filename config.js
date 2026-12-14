// ============================================================================
// CONFIGURACION PRINCIPAL DEL BOT (OWNER / NUMERO)
// ============================================================================
// Pon aqui tu numero de WhatsApp en formato internacional (sin '+' ni espacios).
// Ejemplo para Colombia: '573114961087'
const OWNER_NUMBER = process.env.OWNER_NUMBER || '573114961087';

// Si deseas agregar mas duenos adicionales, anadelos separados por coma:
const EXTRA_OWNERS = [];

const OWNERS = [...new Set([OWNER_NUMBER, ...EXTRA_OWNERS].filter(Boolean))];

// Prefijo para comandos de administracion y sub-bots
const PREFIX = '/';

// Limite de mensajes View Once guardados en memoria por instancia
const MAX_CACHE_ITEMS = 500;

module.exports = {
  OWNER_NUMBER,
  OWNERS,
  PREFIX,
  MAX_CACHE_ITEMS,
};
