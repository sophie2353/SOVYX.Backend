/**
 * SODIE V4 - Radar de Verificación de Audiencias LinkedIn (Cada 4 Horas)
 * Reutiliza sendPushNotification de routes/pushRoutes.js (ClientPush + VAPID saneado).
 */
const campaignStorage = require('./campaignStorageService');
const { getSegmentStatus } = require('../services/linkedinService');
const { sendPushNotification } = require('./webhook-client');
const { broadcastMetricUpdate } = require('./metricsRoutes');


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

          if (
            READY_STATUSES.has(status) ||
            (matchedCount >= 300 && !FAILED_STATUSES.has(status) && status !== 'BUILDING')
          ) {
            await this.enviarNotificacionPush({
              clientId,
              campaignId: campaignIdPendiente,
              alcance: matchedCount > 0 ? matchedCount : '300+'
            });

            await campaignStorage.marcarComoIndexada(clientId, campaignIdPendiente, matchedCount);

            broadcastMetricUpdate({
              type: 'AUDIENCE_READY',
              clientId,
              campaignId: campaignIdPendiente,
              matchedCount
            });
          } else if (FAILED_STATUSES.has(status)) {
            console.error(`🛑 [Radar 4H V4] Audiencia ${targetSegmentId} falló (${status}). Se saca del radar.`);
            await campaignStorage.marcarComoFallida(clientId, campaignIdPendiente, status);
          } else {
            console.log(`⏳ [Radar 4H V4] Estado actual: "${status}". Reintento en el próximo ciclo.`);
          }
        } catch (innerError) {
          console.error(`💥 Error consultando LinkedIn para ${clientId}:`, innerError.message);
        }

        // Throttling: pausa 30s solo si queda otra campaña por revisar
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
    console.log(`🔔 [PUSH V4] Cliente: ${clientId} | Campaña: ${campaignId} | Matches LinkedIn: ${alcance}`);
    return await sendPushNotification(
      clientId,
      '🚀 ¡Audiencia SODIE V4 Lista!',
      `LinkedIn indexó tu audiencia [${clientId}] (${alcance} perfiles B2B). Ya puedes activar tu campaña.`,
      { clientId, campaignId, alcance, type: 'AUDIENCE_READY_V4' }
    );
  }
};

module.exports = audienceStatusService;
