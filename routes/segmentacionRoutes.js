/**
 * SODIE V4 - Pre-procesador de Segmentación (routes/segmentacionRoutes.js)
 * Reemplaza el generador sintético de Meta por extracción real en Apollo + LinkedIn Matched Audiences.
 * Mantiene los endpoints /procesar y /estado/:clientId + lock de 72h para compatibilidad con frontend.
 */

const express = require('express');
const router = express.Router();
const Audiencia = require('../models/Audiencia');

const { extractHighTicketLeads, prepareHashedLeads } = require('./apolloRoutes');
const {
  createMatchedAudience,
  uploadHashedEmails,
  createCampaignGroup,
  createCampaignDraft
} = require('../services/linkedinService');
const campaignStorage = require('./campaignStorageService');

function normalizeClientId(id) {
  return String(id || '').trim().toUpperCase();
}

// Mapa rápido ISO -> nombre de país que espera Apollo en person_locations
const ISO_TO_APOLLO_COUNTRY = {
  US: 'United States',
  USA: 'United States',
  BR: 'Brazil',
  MX: 'Mexico',
  CO: 'Colombia',
  ES: 'Spain',
  AR: 'Argentina',
  CL: 'Chile',
  PE: 'Peru',
  CA: 'Canada',
  GB: 'United Kingdom',
  UK: 'United Kingdom'
};

// Opcional: si defines LINKEDIN_GEO_US, LINKEDIN_GEO_BR, etc. en Render (.env) las usa;
// si no, linkedinService toma LINKEDIN_DEFAULT_LOCATIONS. Confirma cada Geo URN en LinkedIn Portal.
function resolveLocationUrns(isoCodes = []) {
  const urns = isoCodes
    .map((code) => process.env[`LINKEDIN_GEO_${code}`])
    .filter(Boolean);
  return urns.length > 0 ? urns : undefined;
}

function normalizarPaises(paises, countries) {
  const inputPaises = paises || countries;
  let lista = [];

  if (Array.isArray(inputPaises) && inputPaises.length > 0) {
    lista = inputPaises.map((p) => String(p).trim()).filter(Boolean);
  } else if (typeof inputPaises === 'string' && inputPaises.trim() !== '') {
    lista = inputPaises.split(',').map((p) => String(p).trim()).filter(Boolean);
  }

  // Mantiene tu protección crítica: nunca colar 'US' por defecto si viene vacío
  if (lista.length === 0) {
    throw new Error('⚠️ El array de países llegó vacío. Debes enviar al menos un país desde el frontend.');
  }

  const isoCodes = lista.map((p) => p.toUpperCase());
  const apolloLocations = isoCodes.map((code) => ISO_TO_APOLLO_COUNTRY[code] || code);

  return { isoCodes, apolloLocations };
}

/* ==========================================================================
   POST /api/v1/segmentacion/procesar (y alias /guardar-4-datos)
   ========================================================================== */
router.post(['/procesar', '/guardar-4-datos'], async (req, res) => {
  try {
    const {
      clientId,
      paises,
      countries,
      edadMin,
      edadMax,
      value,
      nicho,
      // Opcionales V4
      minRevenue = 1000000,   // Dólares reales (NO multiplicar por 100)
      maxRevenue = 10000000,
      personTitles,
      keywords,
      maxLeads = 1000,
      dailyBudgetAmount,
      currencyCode,
      campaignName,
      apolloApiKey,
      crearBorrador = true    // Pasa false si solo quieres guardar config y probar Apollo
    } = req.body;

    if (!clientId) {
      return res.status(400).json({ ok: false, error: 'Falta clientId en el body.' });
    }

    const activeClientId = normalizeClientId(clientId);
    const claveColeccion = `Datos_${activeClientId}`;
    const { isoCodes, apolloLocations } = normalizarPaises(paises, countries);

    const ahora = new Date();
    const proximaRotacion = new Date(ahora.getTime() + (72 * 60 * 60 * 1000)); // +72 horas

    // 1. Guardar configuración del cliente en Audiencia
    const parametrosConfig = {
      paises: isoCodes,
      apolloLocations,
      edadMin: parseInt(edadMin) || 22,
      edadMax: parseInt(edadMax) || 55,
      value: parseFloat(value) || 0,
      nicho: nicho || 'b2b_high_ticket',
      minRevenue: Number(minRevenue) || 1000000,
      maxRevenue: Number(maxRevenue) || 10000000,
      maxLeads: Number(maxLeads) || 1000,
      updatedAt: ahora,
      nextRotationAt: proximaRotacion
    };

    await Audiencia.findOneAndUpdate(
      { clientId: activeClientId },
      {
        $set: {
          clientId: activeClientId,
          nombreDataset: claveColeccion,
          parametrosConfig,
          estado: 'EXTRAYENDO_APOLLO'
        }
      },
      { upsert: true, new: true }
    );

    // 2. Extraer prospectos REALES High-Ticket en Apollo
    const customFilters = {
      personLocations: apolloLocations,
      minRevenue: parametrosConfig.minRevenue,
      maxRevenue: parametrosConfig.maxRevenue,
      maxLeads: parametrosConfig.maxLeads
    };
    if (Array.isArray(personTitles) && personTitles.length > 0) {
      customFilters.personTitles = personTitles;
    }
    if (Array.isArray(keywords) && keywords.length > 0) {
      customFilters.keywords = keywords;
    } else if (nicho) {
      customFilters.keywords = [String(nicho).trim()];
    }

    const apolloOptions = apolloApiKey ? { apiKey: apolloApiKey } : {};
    const leads = await extractHighTicketLeads(customFilters, apolloOptions);
    const { validCount, discardedCount, hashedLeads } = prepareHashedLeads(leads);

    if (validCount === 0) {
      await Audiencia.updateOne(
        { clientId: activeClientId },
        { $set: { estado: 'SIN_CORREOS_VALIDOS' } }
      );
      return res.status(422).json({
        ok: false,
        error: 'Apollo no devolvió correos desbloqueados/válidos para esos filtros.',
        apolloLeadsExtracted: leads.length,
        discardedCount
      });
    }

    // Modo prueba: solo extraer/hashear sin crear nada en LinkedIn
    if (!crearBorrador) {
      await Audiencia.updateOne(
        { clientId: activeClientId },
        { $set: { estado: 'LISTO_PARA_SUBIR' } }
      );
      return res.json({
        ok: true,
        success: true,
        clientId: activeClientId,
        datasetKey: claveColeccion,
        totalRegistros: validCount,
        discardedEmails: discardedCount,
        rotationTimerHours: 72,
        nextRotationAt: proximaRotacion,
        message: `${validCount} correos reales extraídos y hasheados (modo solo config, sin subir a LinkedIn).`
      });
    }

    // 3. Subir audiencia real y crear borrador en LinkedIn
    const linkedinCreds = {
      accessToken: req.body?.linkedinAccessToken || req.headers['x-linkedin-token'] || undefined,
      adAccountId: req.body?.linkedinAdAccountId || req.headers['x-linkedin-account-id'] || undefined,
      organizationUrn: req.body?.linkedinOrganizationUrn || undefined
    };

    const audience = await createMatchedAudience(
      { name: `SODIE_${activeClientId}_${Date.now()}` },
      linkedinCreds
    );

    await uploadHashedEmails(
      { segmentId: audience.segmentId, hashedLeads },
      linkedinCreds
    );

    const group = await createCampaignGroup(
      { name: `SODIE_GROUP_${activeClientId}` },
      linkedinCreds
    );

    const draft = await createCampaignDraft(
      {
        name: campaignName || `SODIE_HIGH_TICKET_${activeClientId}`,
        campaignGroupUrn: group.campaignGroupUrn,
        segmentUrn: audience.segmentUrn,
        locationUrns: resolveLocationUrns(isoCodes),
        dailyBudgetAmount,
        currencyCode
      },
      linkedinCreds
    );

    // 4. Registrar en campaignStorage para que el Radar 4H la vigile automáticamente
    await campaignStorage.registrarCampaignId({
      clientId: activeClientId,
      campaignId: draft.campaignId,
      campaignUrn: draft.campaignUrn,
      campaignGroupUrn: group.campaignGroupUrn,
      customAudiences: [{ id: audience.segmentId, urn: audience.segmentUrn }],
      estadoIndexacion: 'PENDIENTE',
      tokenUsado: linkedinCreds.accessToken || null,
      adAccountId: linkedinCreds.adAccountId || null,
      version: 'V4',
      isAdmin: activeClientId === 'ADMIN'
    });

    await Audiencia.updateOne(
      { clientId: activeClientId },
      { $set: { estado: 'BUILDING_EN_LINKEDIN' } }
    );

    console.log(`🚀 [SEGMENTACION V4] ${validCount} correos SHA256 enviados a LinkedIn para ${activeClientId}.`);

    return res.json({
      ok: true,
      success: true,
      clientId: activeClientId,
      datasetKey: claveColeccion,
      totalRegistros: validCount,
      discardedEmails: discardedCount,
      rotationTimerHours: 72,
      nextRotationAt: proximaRotacion,
      linkedin: {
        segmentId: audience.segmentId,
        segmentUrn: audience.segmentUrn,
        campaignGroupUrn: group.campaignGroupUrn,
        campaignId: draft.campaignId,
        campaignUrn: draft.campaignUrn,
        audienceStatus: 'BUILDING',
        campaignStatus: draft.status
      },
      message: `${validCount} correos reales extraídos de Apollo e inyectados en LinkedIn. Audiencia en estado BUILDING (24-48h).`
    });
  } catch (error) {
    console.error('💥 Error en segmentación V4:', error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

router.get('/estado/:clientId', async (req, res) => {
  try {
    const activeClientId = normalizeClientId(req.params.clientId);
    const audiencia = await Audiencia.findOne({ clientId: activeClientId });

    if (!audiencia || !audiencia.parametrosConfig) {
      return res.json({ ok: true, configurable: true, message: 'Sin configuración previa' });
    }

    const ahora = new Date();
    const proximaRotacion = new Date(audiencia.parametrosConfig.nextRotationAt);
    const msecRestantes = proximaRotacion.getTime() - ahora.getTime();
    const horasRestantes = Math.max(0, (msecRestantes / (1000 * 60 * 60)).toFixed(2));

    return res.json({
      ok: true,
      clientId: activeClientId,
      config: audiencia.parametrosConfig,
      estadoIndexacion: audiencia.estadoIndexacion || null,
      audienceStatus: audiencia.linkedin?.audienceStatus || null,
      horasRestantes: parseFloat(horasRestantes),
      puedeActualizar: msecRestantes <= 0
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
