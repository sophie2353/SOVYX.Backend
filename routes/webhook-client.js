// routes/pushRoutes.js
const express = require('express');
const router = express.Router();
const webpush = require('web-push');
const ClientPush = require('../models/ClientPush');

// Limpia espacios, saltos de línea y signos '=' al final de las llaves VAPID en Render
function cleanVapidKey(key) {
  if (!key) return '';
  return String(key)
    .trim()
    .replace(/[\r\n\t]/g, '')
    .replace(/=+$/, '');
}

// webhook-client.js

const VAPID_PUBLIC_KEY = cleanVapidKey(process.env.VAPID_PUBLIC_KEY || '');
const VAPID_PRIVATE_KEY = cleanVapidKey(process.env.VAPID_PRIVATE_KEY || '');
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:soporte@sodie.app').trim();
let vapidReady = false;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    vapidReady = true;
    console.log('✅ [VAPID V4] Configuración de Notificaciones Push activada.');
  } catch (err) {
    console.error('⚠️ [VAPID V4] Error al configurar VAPID:', err.message);
  }
}

/**
 * Exponer la llave pública VAPID al frontend
 */
router.get('/vapid-public-key', (req, res) => {
  return res.json({ publicKey: VAPID_PUBLIC_KEY });
});

/**
 * Guarda o actualiza la suscripción push usando la nomenclatura push_CLIENT-#XX
 */
router.post('/save-subscription', async (req, res) => {
  try {
    const { clientId, subscription } = req.body;
    const cleanId = String(clientId || 'CLIENT-#01').trim().toUpperCase();
    const pushDocumentId = `push_${cleanId}`;

    if (!subscription || !subscription.endpoint) {
      return res.status(400).json({ success: false, error: 'Suscripción inválida' });
    }

    await ClientPush.findOneAndUpdate(
      { pushId: pushDocumentId },
      {
        $set: {
          pushId: pushDocumentId,
          clientId: cleanId,
          pushSubscription: subscription,
          pushEnabled: true
        }
      },
      { upsert: true, new: true }
    );

    return res.json({
      success: true,
      message: `Suscripción WebPush guardada exitosamente como ${pushDocumentId}`
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Helper reutilizable (también lo importa audienceStatusService para avisar cuando LinkedIn pasa a READY)
 */
const sendPushNotification = async (clientId, title, body, data = {}) => {
  try {
    const cleanId = String(clientId).trim().toUpperCase();
    const pushDocumentId = `push_${cleanId}`;

    const pushRecord = await ClientPush.findOne({ pushId: pushDocumentId });

    if (!pushRecord || !pushRecord.pushSubscription) {
      console.warn(`⚠️ [PUSH V4] No se encontró el registro ${pushDocumentId} para notificar.`);
      return false;
    }

    const payload = JSON.stringify({
      title,
      body,
      icon: '/icon-192x192.png',
      data
    });

    if (vapidReady) {
      await webpush.sendNotification(pushRecord.pushSubscription, payload);

      await ClientPush.findOneAndUpdate(
        { pushId: pushDocumentId },
        { $set: { lastNotificationSentAt: new Date() } }
      );

      console.log(`✅ [PUSH V4 ENVIADO] A ${pushDocumentId}`);
      return true;
    }

    console.log(`📱 [PUSH V4 SIMULADO] ${pushDocumentId} -> ${title}`);
    return true;
  } catch (err) {
    console.error('💥 [PUSH V4] Error enviando notificación:', err.message);
    return false;
  }
};

/**
 * CICLO DE 3 DÍAS (72 HORAS)
 */
router.post('/timer/push-72h', async (req, res) => {
  try {
    const { clientId, userId, timerId } = req.body;
    const targetId = clientId || userId || 'CLIENT-#01';

    const sent = await sendPushNotification(
      targetId,
      '⏳ Ciclo de 72h Activo (SODIE V4)',
      'Tu ventana de 72 horas para rotar la segmentación de Apollo o verificar tu audiencia en LinkedIn está activa.',
      { timerId, type: 'CYCLE_72H_UPDATE' }
    );

    return res.status(200).json({
      success: true,
      sent,
      message: sent
        ? 'Notificación push del ciclo de 72h enviada correctamente.'
        : 'No se encontró suscripción activa o falló el envío.'
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * CICLO DE DÍA 7 (Plazo Máximo)
 */
router.post('/timer/push-day7', async (req, res) => {
  try {
    const { clientId, userId, timerId } = req.body;
    const targetId = clientId || userId || 'CLIENT-#01';

    const sent = await sendPushNotification(
      targetId,
      '🚨 Alerta Día 7 (Plazo Vencido)',
      'El plazo de 7 días ha finalizado. Actualiza tu segmentación o valida tu campaña de LinkedIn para continuar.',
      { timerId, type: 'DEADLINE_DAY_7' }
    );

    return res.status(200).json({
      success: true,
      sent,
      message: sent
        ? 'Notificación push del Día 7 enviada correctamente.'
        : 'No se encontró suscripción activa o falló el envío.'
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Adjuntamos el helper al router para que funcione tanto con app.use/safeUse como con destructuring
router.sendPushNotification = sendPushNotification;
module.exports = router;
