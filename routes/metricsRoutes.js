// routes/metricsRoutes.js
const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const Client = require('../models/clients');

const ALLOWED_ORIGINS = new Set([
  'https://sodie.app',
  'https://www.sodie.app',
  'https://api.sodie.app'
]);

// Almacena los clientes SSE conectados: { id, res }
let sseClients = [];

async function getSlotsSnapshot() {
  const totalSlots = Number(process.env.TOTAL_SLOTS) || 10;
  try {
    // Cuenta clientes reales con campaña V4 registrada (excluye ADMIN)
    const ocupados = await Client.countDocuments({
      clientId: { $ne: 'ADMIN' },
      'linkedin.lastCampaignId': { $ne: null }
    });
    return {
      totalSlots,
      ocupados,
      disponibles: Math.max(0, totalSlots - ocupados)
    };
  } catch (err) {
    console.warn('⚠️ [SSE V4] No se pudo consultar cupos en BD:', err.message);
    return { totalSlots, ocupados: 0, disponibles: totalSlots };
  }
}

/**
 * GET /api/v1/metrics/sse
 * Canal Server-Sent Events para métricas, cupos y estado de audiencias V4 en vivo
 */
router.get('/v1/metrics/sse', async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  // Headers obligatorios para SSE + evitar buffering en proxies (Render / Nginx)
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const slots = await getSlotsSnapshot();
  const initialPayload = JSON.stringify({
    type: 'CONNECTED',
    version: 'V4',
    ...slots,
    timestamp: Date.now()
  });
  res.write(`data: ${initialPayload}\n\n`);

  const connectionId = crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  sseClients.push({ id: connectionId, res });

  // Heartbeat cada 25s para que Render no cierre la conexión inactiva
  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients = sseClients.filter((c) => c.id !== connectionId);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients = sseClients.filter((c) => c.id !== connectionId);
  });
});

/**
 * Transmite eventos en vivo a todos los clientes conectados.
 * Ej: broadcastMetricUpdate({ type: 'AUDIENCE_READY', clientId, campaignId, matchedCount })
 *     broadcastMetricUpdate({ disponibles: 2, timestamp: Date.now() })
 */
function broadcastMetricUpdate(data) {
  const payload = JSON.stringify({
    ...data,
    timestamp: data.timestamp || Date.now()
  });

  const deadIds = [];
  sseClients.forEach((client) => {
    try {
      client.res.write(`data: ${payload}\n\n`);
    } catch {
      deadIds.push(client.id);
    }
  });

  if (deadIds.length > 0) {
    sseClients = sseClients.filter((c) => !deadIds.includes(c.id));
  }
}

module.exports = {
  router,
  broadcastMetricUpdate
};
