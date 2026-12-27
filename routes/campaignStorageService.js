/**
 * SODIE V4 - Servicio de Almacenamiento y Control de Campañas (services/campaignStorageService.js)
 * Gestiona caché en memoria, persistencia en MongoDB y estados de indexación LinkedIn para el Radar de 4 horas.
 */

const Client = require('../models/clients');
const Audiencia = require('../models/Audiencia');

const activeCampaignsCache = new Map();

/**
 * Registra el campaignId / URNs de LinkedIn recién creados y deja la audiencia en PENDIENTE para el Radar 4H.
 */
async function registrarCampaignId({
  clientId,
  campaignId,
  campaignUrn = null,
  campaignGroupUrn = null,
  customAudiences = [], // [{ id: segmentId, urn: segmentUrn }]
  estadoIndexacion = 'PENDIENTE',
  tokenUsado = null,
  adAccountId = null,
  version = 'V4',
  isAdmin = false
}) {
  const cleanClientId = isAdmin ? 'ADMIN' : String(clientId).trim().toUpperCase();
  const key = `ID_CAMPAIGN_${cleanClientId}`;
  const now = Date.now();
  const expiresAt = now + (72 * 60 * 60 * 1000); // 72 horas de ciclo

  const primarySegment = customAudiences[0] || {};
  const linkedinData = {
    provider: 'LINKEDIN',
    lastCampaignId: campaignId,
    campaignUrn,
    campaignGroupUrn,
    segmentId: primarySegment.id || null,
    segmentUrn: primarySegment.urn || null,
    adAccountId,
    audienceStatus: 'BUILDING',
    version,
    campaignExpiresAt: new Date(expiresAt),
    status: 'DRAFT'
  };

  const campaignData = {
    key,
    clientId: cleanClientId,
    campaignId,
    campaignUrn,
    campaignGroupUrn,
    customAudiences,
    estadoIndexacion,
    tokenUsado,
    adAccountId,
    version,
    createdAt: now,
    expiresAt
  };

  activeCampaignsCache.set(key, campaignData);

  try {
    // Mantiene los campos raíz que ya lee tu radar/dashboard + bloque linkedin V4
    await Audiencia.findOneAndUpdate(
      { clientId: cleanClientId },
      {
        $set: {
          clientId: cleanClientId,
          campaignIdPendiente: campaignId,
          customAudiencesPendientes: customAudiences,
          estadoIndexacion,
          tokenUsado,
          linkedin: linkedinData
        }
      },
      { upsert: true, new: true }
    );

    // Persiste siempre en Client (incluyendo ADMIN) para sobrevivir reinicios en Render
    await Client.findOneAndUpdate(
      { clientId: cleanClientId },
      { $set: { linkedin: linkedinData } },
      { upsert: true }
    );
  } catch (err) {
    console.error(`⚠️ Error al guardar campaign_id V4 en DB para ${key}:`, err.message);
  }

  return campaignData;
}

/**
 * Obtiene el campaignId vigente (caché -> Client -> Audiencia fallback).
 */
async function obtenerCampaignIdVigente(clientId, isAdmin = false) {
  const cleanClientId = isAdmin ? 'ADMIN' : String(clientId).trim().toUpperCase();
  const key = `ID_CAMPAIGN_${cleanClientId}`;
  const now = Date.now();

  let data = activeCampaignsCache.get(key);

  if (!data) {
    const clientDoc = await Client.findOne({ clientId: cleanClientId });
    if (clientDoc && clientDoc.linkedin?.lastCampaignId) {
      const exp = new Date(clientDoc.linkedin.campaignExpiresAt).getTime();
      if (exp > now) {
        data = {
          key,
          clientId: cleanClientId,
          campaignId: clientDoc.linkedin.lastCampaignId,
          campaignUrn: clientDoc.linkedin.campaignUrn || null,
          version: clientDoc.linkedin.version || 'V4',
          expiresAt: exp
        };
        activeCampaignsCache.set(key, data);
      }
    }
  }

  if (data) {
    if (now >= data.expiresAt) {
      activeCampaignsCache.delete(key);
      await Client.updateOne({ clientId: cleanClientId }, { $unset: { 'linkedin.lastCampaignId': 1 } });
      return null;
    }
    return data.campaignId;
  }

  return null;
}

/**
 * Obtiene únicamente las campañas que siguen PENDIENTES de indexación en LinkedIn.
 */
async function obtenerCampanasInactivas() {
  try {
    const pendientes = await Audiencia.find({ estadoIndexacion: 'PENDIENTE' });
    return pendientes || [];
  } catch (err) {
    console.error('⚠️ Error al consultar campañas inactivas en DB:', err.message);
    return [];
  }
}

/**
 * Marca la audiencia como LISTA cuando LinkedIn pasa el DMP Segment a READY.
 */
async function marcarComoIndexada(clientId, campaignId, matchedCount = 0) {
  try {
    const cleanClientId = String(clientId).trim().toUpperCase();

    await Client.updateOne(
      { clientId: cleanClientId },
      {
        $set: {
          'linkedin.audienceStatus': 'READY',
          'linkedin.matchedCount': matchedCount
        }
      }
    );

    return await Audiencia.findOneAndUpdate(
      { clientId: cleanClientId, campaignIdPendiente: campaignId },
      {
        $set: {
          estadoIndexacion: 'LISTO_PARA_ACTIVAR',
          indexadoEn: new Date(),
          'linkedin.audienceStatus': 'READY',
          'linkedin.matchedCount': matchedCount
        }
      },
      { new: true }
    );
  } catch (err) {
    console.error(`⚠️ Error al marcar como indexada la campaña ${campaignId} para ${clientId}:`, err.message);
    return null;
  }
}

/**
 * Saca del radar una audiencia si LinkedIn reporta error definitivo.
 */
async function marcarComoFallida(clientId, campaignId, motivo = 'FAILED') {
  try {
    const cleanClientId = String(clientId).trim().toUpperCase();

    return await Audiencia.findOneAndUpdate(
      { clientId: cleanClientId, campaignIdPendiente: campaignId },
      {
        $set: {
          estadoIndexacion: 'ERROR_INDEXACION',
          errorIndexacion: motivo,
          'linkedin.audienceStatus': motivo
        }
      },
      { new: true }
    );
  } catch (err) {
    console.error(`⚠️ Error al marcar como fallida la campaña ${campaignId}:`, err.message);
    return null;
  }
}

module.exports = {
  registrarCampaignId,
  obtenerCampaignIdVigente,
  obtenerCampanasInactivas,
  marcarComoIndexada,
  marcarComoFallida
};
