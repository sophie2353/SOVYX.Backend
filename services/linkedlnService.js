// services/linkedinService.js
const LINKEDIN_BASE_URL = 'https://api.linkedin.com/rest';

// Helpers para aceptar tanto "12345" como "urn:li:sponsoredAccount:12345"
function extractNumericId(urnOrId) {
  if (!urnOrId) return '';
  const parts = String(urnOrId).split(':');
  return parts[parts.length - 1];
}

function toSponsoredAccountUrn(urnOrId) {
  const id = extractNumericId(urnOrId);
  return `urn:li:sponsoredAccount:${id}`;
}

function resolveCreds(creds = {}) {
  const accessToken = creds.accessToken || process.env.LINKEDIN_ACCESS_TOKEN;
  const adAccountId = extractNumericId(creds.adAccountId || process.env.LINKEDIN_AD_ACCOUNT_ID);
  const organizationUrn = creds.organizationUrn || process.env.LINKEDIN_ORGANIZATION_URN;
  const apiVersion = creds.apiVersion || process.env.LINKEDIN_API_VERSION || '202611';

  if (!accessToken) throw new Error('Falta LINKEDIN_ACCESS_TOKEN.');
  if (!adAccountId) throw new Error('Falta LINKEDIN_AD_ACCOUNT_ID.');

  return {
    accessToken,
    adAccountId,
    adAccountUrn: toSponsoredAccountUrn(adAccountId),
    organizationUrn,
    apiVersion
  };
}

/**
 * Cliente HTTP unificado para LinkedIn REST API.
 * Lee el texto primero para no tronar en respuestas 201 sin body (común en LinkedIn).
 */
async function linkedinRequest(url, { method = 'GET', body, token, apiVersion, extraHeaders = {} }) {
  const headers = {
    'Authorization': `Bearer ${token}`,
    'LinkedIn-Version': apiVersion,
    'X-Restli-Protocol-Version': '2.0.0',
    'Content-Type': 'application/json',
    ...extraHeaders
  };

  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Error LinkedIn ${method} ${url} (${res.status}): ${rawText}`);
  }

  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { raw: rawText };
    }
  }

  return {
    status: res.status,
    restliId: res.headers.get('x-restli-id'),
    data
  };
}

/**
 * 1. Crea el segmento vacío (Matched Audience / DMP Segment).
 */
async function createMatchedAudience({ name, description = 'SODIE V4 High-Ticket Audience' }, creds = {}) {
  const { accessToken, adAccountUrn, apiVersion } = resolveCreds(creds);

  const payload = {
    account: adAccountUrn,
    name,
    description,
    type: 'USER',
    sourcePlatform: 'LIST_UPLOAD'
  };

  const result = await linkedinRequest(`${LINKEDIN_BASE_URL}/dmpSegments`, {
    method: 'POST',
    body: payload,
    token: accessToken,
    apiVersion
  });

  const segmentId = result.restliId || (result.data && result.data.id);
  if (!segmentId) {
    throw new Error('LinkedIn creó el segmento pero no devolvió segmentId en x-restli-id ni en body.');
  }

  const segmentUrn = `urn:li:dmpSegment:${extractNumericId(segmentId)}`;
  console.log(`✅ Audiencia DMP creada en LinkedIn: ${segmentUrn}`);
  return { segmentId: String(extractNumericId(segmentId)), segmentUrn };
}

/**
 * 2. Empuja los correos hasheados (SHA256) al segmento en lotes.
 */
async function uploadHashedEmails({ segmentId, hashedLeads, batchSize = 500 }, creds = {}) {
  const { accessToken, apiVersion } = resolveCreds(creds);
  const cleanSegmentId = extractNumericId(segmentId);

  if (!hashedLeads || hashedLeads.length === 0) {
    throw new Error('No hay correos hasheados válidos para subir a LinkedIn.');
  }

  let totalSent = 0;

  for (let i = 0; i < hashedLeads.length; i += batchSize) {
    const chunk = hashedLeads.slice(i, i + batchSize);
    const elements = chunk.map((item) => ({
      action: 'ADD',
      userIds: [
        {
          idType: 'SHA256_EMAIL',
          idValue: item.emailHash
        }
      ],
      ...(item.firstName ? { firstName: item.firstName } : {}),
      ...(item.lastName ? { lastName: item.lastName } : {}),
      ...(item.company ? { company: item.company } : {}),
      ...(item.country ? { country: item.country } : {})
    }));

    await linkedinRequest(`${LINKEDIN_BASE_URL}/dmpSegments/${cleanSegmentId}/users`, {
      method: 'POST',
      body: { elements },
      token: accessToken,
      apiVersion,
      extraHeaders: { 'X-RestLi-Method': 'BATCH_CREATE' }
    });

    totalSent += chunk.length;
  }

  console.log(`🚀 ${totalSent} perfiles SHA256 enviados al segmento ${cleanSegmentId} (Estado: BUILDING).`);
  return { segmentId: cleanSegmentId, totalSent, audienceStatus: 'BUILDING' };
}

/**
 * 3. Crea el Campaign Group contenedor en modo DRAFT.
 */
async function createCampaignGroup({ name, status = 'DRAFT' }, creds = {}) {
  const { accessToken, adAccountId, adAccountUrn, apiVersion } = resolveCreds(creds);

  const payload = {
    account: adAccountUrn,
    name,
    status,
    runSchedule: {
      start: Date.now()
    }
  };

  const result = await linkedinRequest(`${LINKEDIN_BASE_URL}/adAccounts/${adAccountId}/adCampaignGroups`, {
    method: 'POST',
    body: payload,
    token: accessToken,
    apiVersion
  });

  const groupId = result.restliId || (result.data && result.data.id);
  const campaignGroupUrn = `urn:li:sponsoredCampaignGroup:${extractNumericId(groupId)}`;
  console.log(`✅ Campaign Group creado: ${campaignGroupUrn}`);
  return { campaignGroupId: String(extractNumericId(groupId)), campaignGroupUrn };
}

/**
 * 4. Crea el borrador de Campaña apuntando al segmento DMP recién creado.
 */
async function createCampaignDraft(
  {
    name,
    campaignGroupUrn,
    segmentUrn,
    locationUrns,
    dailyBudgetAmount,
    currencyCode,
    objectiveType = 'WEBSITE_VISITS',
    costType = 'CPC',
    locale = { country: 'US', language: 'en' }
  },
  creds = {}
) {
  const { accessToken, adAccountId, adAccountUrn, apiVersion } = resolveCreds(creds);

  const envLocations = (process.env.LINKEDIN_DEFAULT_LOCATIONS || 'urn:li:geo:103644278')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  const resolvedLocations = locationUrns && locationUrns.length > 0 ? locationUrns : envLocations;
  const resolvedBudget = String(dailyBudgetAmount || process.env.LINKEDIN_DEFAULT_DAILY_BUDGET || '50');
  const resolvedCurrency = currencyCode || process.env.LINKEDIN_DEFAULT_CURRENCY || 'USD';

  const payload = {
    account: adAccountUrn,
    campaignGroup: campaignGroupUrn,
    name,
    status: 'DRAFT',
    type: 'SPONSORED_UPDATES',
    objectiveType,
    costType,
    dailyBudget: {
      amount: resolvedBudget,
      currencyCode: resolvedCurrency
    },
    locale,
    runSchedule: {
      start: Date.now()
    },
    targetingCriteria: {
      include: {
        and: [
          {
            or: {
              'urn:li:adTargetingFacet:audienceMatchingSegments': [segmentUrn]
            }
          },
          {
            or: {
              'urn:li:adTargetingFacet:locations': resolvedLocations
            }
          }
        ]
      }
    }
  };

  const result = await linkedinRequest(`${LINKEDIN_BASE_URL}/adAccounts/${adAccountId}/adCampaigns`, {
    method: 'POST',
    body: payload,
    token: accessToken,
    apiVersion
  });

  const campaignId = result.restliId || (result.data && result.data.id);
  const campaignUrn = `urn:li:sponsoredCampaign:${extractNumericId(campaignId)}`;
  console.log(`🎉 Borrador de campaña creado en LinkedIn: ${campaignUrn}`);
  return { campaignId: String(extractNumericId(campaignId)), campaignUrn, status: 'DRAFT' };
}

/**
 * 5. Consulta estado de la audiencia (ideal para tu cron: BUILDING -> READY).
 */
async function getSegmentStatus(segmentId, creds = {}) {
  const { accessToken, apiVersion } = resolveCreds(creds);
  const cleanSegmentId = extractNumericId(segmentId);

  const result = await linkedinRequest(`${LINKEDIN_BASE_URL}/dmpSegments/${cleanSegmentId}`, {
    method: 'GET',
    token: accessToken,
    apiVersion
  });

  return {
    segmentId: cleanSegmentId,
    status: result.data?.status || 'UNKNOWN',
    matchedCount: result.data?.userCount || 0,
    raw: result.data
  };
}

/**
 * 6. Consulta estado actual de la campaña.
 */
async function getCampaignStatus(campaignIdOrUrn, creds = {}) {
  const { accessToken, adAccountId, apiVersion } = resolveCreds(creds);
  const campaignId = extractNumericId(campaignIdOrUrn);

  const result = await linkedinRequest(
    `${LINKEDIN_BASE_URL}/adAccounts/${adAccountId}/adCampaigns/${campaignId}`,
    {
      method: 'GET',
      token: accessToken,
      apiVersion
    }
  );

  return {
    campaignId,
    status: result.data?.status || 'UNKNOWN',
    raw: result.data
  };
}

/**
 * 7. Métricas limpias para el panel de SODIE (Impresiones, Clics, Gasto).
 * Nota: se arma la query manual porque LinkedIn Rest.li rompe si se codifican '(' ')' ':'.
 */
async function getCampaignMetrics({ campaignUrn, startYear, startMonth, startDay, endYear, endMonth, endDay }, creds = {}) {
  const { accessToken, apiVersion } = resolveCreds(creds);

  const now = new Date();
  const sYear = startYear || now.getUTCFullYear();
  const sMonth = startMonth || now.getUTCMonth() + 1;
  const sDay = startDay || 1;
  const eYear = endYear || now.getUTCFullYear();
  const eMonth = endMonth || now.getUTCMonth() + 1;
  const eDay = endDay || now.getUTCDate();

  const encodedCampaign = encodeURIComponent(campaignUrn);
  const query =
    `q=analytics` +
    `&pivot=CAMPAIGN` +
    `&timeGranularity=ALL` +
    `&dateRange=(start:(year:${sYear},month:${sMonth},day:${sDay}),end:(year:${eYear},month:${eMonth},day:${eDay}))` +
    `&campaigns=List(${encodedCampaign})` +
    `&fields=impressions,clicks,costInUsd`;

  const result = await linkedinRequest(`${LINKEDIN_BASE_URL}/adAnalytics?${query}`, {
    method: 'GET',
    token: accessToken,
    apiVersion
  });

  const stats = result.data?.elements?.[0] || { impressions: 0, clicks: 0, costInUsd: '0' };
  return {
    impressions: stats.impressions || 0,
    clicks: stats.clicks || 0,
    costInUsd: Number(stats.costInUsd || 0),
    raw: result.data
  };
}

module.exports = {
  createMatchedAudience,
  uploadHashedEmails,
  createCampaignGroup,
  createCampaignDraft,
  getSegmentStatus,
  getCampaignStatus,
  getCampaignMetrics
};
