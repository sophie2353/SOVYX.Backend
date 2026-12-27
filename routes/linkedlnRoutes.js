// routes/linkedlnRoutes.js
const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const campaignStorage = require('./campaignStorageService');

const { extractHighTicketLeads, prepareHashedLeads } = require('./apolloRoutes');
const {
  createMatchedAudience,
  uploadHashedEmails,
  createCampaignGroup,
  createCampaignDraft,
  getSegmentStatus,
  getCampaignStatus,
  getCampaignMetrics
} = require('../services/linkedinService');

// 1. Esquema MongoDB para guardar los URNs V4 de cada cliente
const CampanaV4Schema = new mongoose.Schema({
  clientId: { type: String, required: true, index: true },
  nombre: { type: String, required: true },

  // Datos de Apollo
  apolloLeadsExtracted: { type: Number, default: 0 },
  validEmailsSent: { type: Number, default: 0 },
  discardedEmails: { type: Number, default: 0 },
  filters: { type: Object, default: {} },

  // URNs / IDs de LinkedIn
  segmentId: { type: String, required: true },
  segmentUrn: { type: String, required: true },
  audienceStatus: { type: String, default: 'BUILDING' }, // BUILDING -> READY
  matchedCount: { type: Number, default: 0 },

  campaignGroupId: { type: String, required: true },
  campaignGroupUrn: { type: String, required: true },

  campaignId: { type: String, required: true, index: true },
  campaignUrn: { type: String, required: true },
  campaignStatus: { type: String, default: 'DRAFT' },

  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

const CampanaV4 = mongoose.models.CampanaV4 || mongoose.model('CampanaV4', CampanaV4Schema);

// Helper: permite pasar credenciales de un cliente por body/headers o usar las del .env (tu campaña propia)
function resolveRequestCreds(req) {
  return {
    accessToken: req.body?.linkedinAccessToken || req.headers['x-linkedin-token'] || undefined,
    adAccountId: req.body?.linkedinAdAccountId || req.headers['x-linkedin-account-id'] || undefined,
    organizationUrn: req.body?.linkedinOrganizationUrn || undefined
  };
}

// 2. ENDPOINT PRINCIPAL: POST /borrador/v4
// Extrae leads High-Ticket en Apollo -> Hashea SHA256 -> Crea Matched Audience -> Sube hashes -> Crea Campaign Group + Borrador -> Guarda en MongoDB
router.post('/borrador/v4', async (req, res) => {
  try {
    const {
      clientId,
      campaignName,
      maxLeads = 1000,
      filters = {},
      dailyBudgetAmount,
      currencyCode,
      locationUrns,
      objectiveType,
      costType,
      locale,
      apolloApiKey
    } = req.body;

    if (!clientId) {
      return res.status(400).json({ error: 'Falta clientId en el body.' });
    }

    const linkedinCreds = resolveRequestCreds(req);
    const apolloOptions = apolloApiKey ? { apiKey: apolloApiKey } : {};

    // Paso 1: Extraer prospectos High-Ticket desde Apollo
    const leads = await extractHighTicketLeads(
      { ...filters, maxLeads },
      apolloOptions
    );

    // Paso 2: Filtrar válidos y hashear en SHA256
    const { validCount, discardedCount, hashedLeads } = prepareHashedLeads(leads);

    if (validCount === 0) {
      return res.status(422).json({
        error: 'Apollo no devolvió correos desbloqueados/válidos para enviar a LinkedIn.',
        apolloLeadsExtracted: leads.length,
        discardedCount
      });
    }

    // Paso 3: Crear Matched Audience (DMP Segment) y subir hashes
    const audienceName = `SODIE_${clientId}_${Date.now()}`;
    const audience = await createMatchedAudience({ name: audienceName }, linkedinCreds);

    await uploadHashedEmails(
      { segmentId: audience.segmentId, hashedLeads },
      linkedinCreds
    );

    // Paso 4: Crear Campaign Group y Borrador de Campaña
    const group = await createCampaignGroup(
      { name: `SODIE_GROUP_${clientId}` },
      linkedinCreds
    );

    const finalCampaignName = campaignName || `SODIE_HIGH_TICKET_${clientId}`;
    const draft = await createCampaignDraft(
      {
        name: finalCampaignName,
        campaignGroupUrn: group.campaignGroupUrn,
        segmentUrn: audience.segmentUrn,
        locationUrns,
        dailyBudgetAmount,
        currencyCode,
        objectiveType,
        costType,
        locale
      },
      linkedinCreds
    );

    // Paso 5: Persistir todo en MongoDB
    const registro = await CampanaV4.create(await campaignStorage.registrarCampaignId)({
// justo después de CampanaV4.create(...)
  clientId,
  campaignId: draft.campaignId,
  campaignUrn: draft.campaignUrn,
  campaignGroupUrn: group.campaignGroupUrn,
  customAudiences: [{ id: audience.segmentId, urn: audience.segmentUrn }],
  estadoIndexacion: 'PENDIENTE',
  tokenUsado: linkedinCreds.accessToken || null,
  adAccountId: linkedinCreds.adAccountId || null,
  version: 'V4',
  isAdmin: String(clientId).trim().toUpperCase() === 'ADMIN'
});

    res.status(201).json({
      success: true,
      message: 'Borrador V4 creado. LinkedIn está procesando la audiencia (24-48h).',
      data: {
        id: registro._id,
        clientId,
        validEmailsSent: validCount,
        discardedEmails: discardedCount,
        segmentId: audience.segmentId,
        segmentUrn: audience.segmentUrn,
        audienceStatus: 'BUILDING',
        campaignGroupUrn: group.campaignGroupUrn,
        campaignId: draft.campaignId,
        campaignUrn: draft.campaignUrn,
        campaignStatus: draft.status
      }
    });
  } catch (error) {
    console.error('💥 Error en POST /borrador/v4:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// 3. Consultar estado de audiencia + campaña en vivo (actualiza MongoDB)
router.get('/estado/:campaignId', async (req, res) => {
  try {
    const registro = await CampanaV4.findOne({ campaignId: req.params.campaignId });
    if (!registro) {
      return res.status(404).json({ error: 'Campaña V4 no encontrada en BD.' });
    }

    const creds = resolveRequestCreds(req);
    const [segment, campaign] = await Promise.all([
      getSegmentStatus(registro.segmentId, creds),
      getCampaignStatus(registro.campaignId, creds)
    ]);

    registro.audienceStatus = segment.status;
    registro.matchedCount = segment.matchedCount;
    registro.campaignStatus = campaign.status;
    registro.updatedAt = new Date();
    await registro.save();

    res.json({
      success: true,
      campaignId: registro.campaignId,
      audienceStatus: segment.status,
      matchedCount: segment.matchedCount,
      campaignStatus: campaign.status
    });
  } catch (error) {
    console.error('💥 Error en GET /estado/:campaignId:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 4. Métricas limpias para el panel de SODIE
router.get('/metricas/:campaignId', async (req, res) => {
  try {
    const registro = await CampanaV4.findOne({ campaignId: req.params.campaignId });
    if (!registro) {
      return res.status(404).json({ error: 'Campaña V4 no encontrada en BD.' });
    }

    const creds = resolveRequestCreds(req);
    const { startYear, startMonth, startDay, endYear, endMonth, endDay } = req.query;

    const metrics = await getCampaignMetrics(
      {
        campaignUrn: registro.campaignUrn,
        startYear: startYear ? Number(startYear) : undefined,
        startMonth: startMonth ? Number(startMonth) : undefined,
        startDay: startDay ? Number(startDay) : undefined,
        endYear: endYear ? Number(endYear) : undefined,
        endMonth: endMonth ? Number(endMonth) : undefined,
        endDay: endDay ? Number(endDay) : undefined
      },
      creds
    );

    res.json({
      success: true,
      campaignId: registro.campaignId,
      impressions: metrics.impressions,
      clicks: metrics.clicks,
      costInUsd: metrics.costInUsd
    });
  } catch (error) {
    console.error('💥 Error en GET /metricas/:campaignId:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 5. Listar borradores/campañas V4 guardadas para un cliente
router.get('/cliente/:clientId', async (req, res) => {
  try {
    const campanas = await CampanaV4.find({ clientId: req.params.clientId }).sort({ createdAt: -1 });
    res.json({ success: true, total: campanas.length, campanas });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = { router, CampanaV4 };
