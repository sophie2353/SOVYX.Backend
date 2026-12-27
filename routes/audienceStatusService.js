/**
 * SODIE V4 - Radar de Verificación de Audiencias LinkedIn (Cada 4 Horas)
 */
const mongoose = require('mongoose');
const webpush = require('web-push');
const campaignStorage = require('./campaignStorageService');
const { getSegmentStatus } = require('../services/linkedinService');

let vapidConfigured = false;
function ensureVapid() {
  if (vapidConfigured) return true;
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    console.warn('⚠️ [Radar 4H] Faltan VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY. Se omite el envío Push.');
    return false;
  }
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:soporte@sodie.app',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  vapidConfigured = true;
  return true;
}

const READY_STATUSES = new Set(['READY', 'ACTIVE']);
const FAILED_STATUSES = new Set(['FAILED', 'ERROR', 'INVALID', 'CANCELLED', 'ARCHIVED']);

const audienceStatusService = {
  async ejecutarChequeo() {
    console.log('⏰ [Radar 4H V4] Solicitando campañas pendientes a campaignStorage...');

    try {
      const pendientes = await campaignStorage.obtenerCampanasInactivas();

      if (!pendientes || pendientes.length === 0) {
        console.log('💤 [Radar 4H V4] Cero audiencias pendientes. No se consulta LinkedIn API.');
        return;
      }

      console.log(`📌 [Radar 4H V4] Procesando ${pendientes.length} audiencia(s) pendiente(s)...`);

      for (let i = 0; i < pendientes.length; i++) {
        const item = pendientes[i];
        const {
          clientId,
          campaignIdPendiente,
          customAudiencesPendientes,
          tokenUsado,
          linkedin
        } = item;

        const targetSegmentId = linkedin?.segmentId || customAudiencesPendientes?.[0]?.id;
        if (!targetSegmentId) {
          console.warn(`⚠️ [Radar 4H V4] Cliente ${clientId} sin segmentId registrado.`);
          continue;
        }

        try {
          const creds = {
            accessToken: tokenUsado || process.env.LINKEDIN_ACCESS_TOKEN,
            adAccountId: linkedin?.adAccountId || process.env.LINKEDIN_AD_ACCOUNT_ID
          };

          const seg = await getSegmentStatus(targetSegmentId, creds);
          const status = String(seg.status || 'UNKNOWN').toUpperCase();
          const matchedCount = Number(seg.matchedCount || 0);

          console.log(`🔍 [DIAGNÓSTICO LINKEDIN - ${clientId}]`);
          console.log(`   └─ Segment ID: ${targetSegmentId}`);
          console.log(`   └─ Status: ${status}`);
          console.log(`   └─ Matched Count: ${matchedCount} perfiles`);

          if (READY_STATUSES.has(status) || (matchedCount >= 300 && !FAILED_STATUSES.has(status) && status !== 'BUILDING')) {
            await this.enviarNotificacionPush({
              clientId,
              campaignId: campaignIdPendiente,
              alcance: matchedCount > 0 ? matchedCount : '300+'
            });
            await campaignStorage.marcarComoIndexada(clientId, campaignIdPendiente, matchedCount);
          } else if (FAILED_STATUSES.has(status)) {
            console.error(`🛑 [Radar 4H V4] Audiencia ${targetSegmentId} falló (${status}). Se saca del radar.`);
            await campaignStorage.marcarComoFallida(clientId, campaignIdPendiente, status);
          } else {
            console.log(`⏳ [Radar 4H V4] Estado actual: "${status}". Reintento en el próximo ciclo.`);
          }
        } catch (innerError) {
          console.error(`💥 Error consultando LinkedIn para ${clientId}:`, innerError.message);
        }

        // Throttling: pausa 30s SOLO si todavía queda otra campaña por consultar
        if (i < pendientes.length - 1) {
          console.log('⏳ [Radar Throttling] Pausando 30 segundos antes de la siguiente consulta...');
          await new Promise((resolve) => setTimeout(resolve, 30000));
        }
      }
    } catch (err) {
      console.error('💥 Error crítico en el radar V4 de 4 horas:', err.message);
    }
  },

  async enviarNotificacionPush({ clientId, campaignId, alcance }) {
    console.log(`🔔 [PUSH] Cliente: ${clientId} | Campaña: ${campaignId} | Matches LinkedIn: ${alcance}`);

    if (!ensureVapid()) return;

    // Ajusta 'Suscripcion' si tu webhook-client.js guarda las suscripciones bajo otro nombre de modelo
    const SuscripcionModel = mongoose.models.Suscripcion;
    if (!SuscripcionModel) {
      console.warn('⚠️ [PUSH] Modelo Suscripcion no registrado todavía en Mongoose. Revisa webhook-client.js.');
      return;
    }

    const userSub = await SuscripcionModel.findOne({ clientId });
    if (!userSub || !userSub.subscription) {
      console.warn(`⚠️ [PUSH] Sin suscripción activa para ${clientId}.`);
      return;
    }

    const payload = JSON.stringify({
      title: '🚀 ¡Audiencia SODIE V4 Lista!',
      body: `LinkedIn indexó tu audiencia [${clientId}] (${alcance} perfiles B2B). Ya puedes activar tu campaña.`,
      icon: '/assets/icon-sodie.png',
      data: { clientId, campaignId }
    });

    await webpush.sendNotification(userSub.subscription, payload);
    console.log(`✅ [PUSH ENVIADA] Notificación entregada a ${clientId}.`);
  }
};

module.exports = audienceStatusService;
