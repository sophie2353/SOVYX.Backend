// services/apolloService.js
const crypto = require('crypto');

const APOLLO_BASE_URL = process.env.APOLLO_BASE_URL || 'https://api.apollo.io/api/v1';

// Filtros High-Ticket por defecto (puedes sobreescribirlos por cliente en cada llamada)
const DEFAULT_HIGH_TICKET_FILTERS = {
  personTitles: [
    'CEO',
    'Founder',
    'Co-Founder',
    'Owner',
    'Managing Partner',
    'President',
    'Chief Revenue Officer',
    'VP of Sales'
  ],
  personLocations: ['United States', 'Brazil'],
  minRevenue: 1000000,   // $1M USD facturación anual
  maxRevenue: 10000000,  // $10M USD facturación anual
  employeeRanges: ['11,50', '51,200', '201,500'],
  emailStatuses: ['verified'],
  perPage: 100,
  maxLeads: 1000         // Recomendado >= 1000 para superar cómodo el mínimo de 300 matches en LinkedIn
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getApiKey(overrideKey) {
  const apiKey = overrideKey || process.env.APOLLO_API_KEY;
  if (!apiKey) {
    throw new Error('Falta APOLLO_API_KEY en variables de entorno o en la configuración del cliente.');
  }
  return apiKey;
}

/**
 * Extrae prospectos High-Ticket desde Apollo según filtros quirúrgicos.
 * @param {Object} customFilters - Sobreescribe los valores de DEFAULT_HIGH_TICKET_FILTERS
 * @param {Object} options - { apiKey } opcional si el cliente usa su propia cuenta
 */
async function extractHighTicketLeads(customFilters = {}, options = {}) {
  const apiKey = getApiKey(options.apiKey);
  const filters = { ...DEFAULT_HIGH_TICKET_FILTERS, ...customFilters };

  const collected = [];
  const totalPages = Math.ceil(filters.maxLeads / filters.perPage);

  for (let page = 1; page <= totalPages; page++) {
    const payload = {
      person_titles: filters.personTitles,
      person_locations: filters.personLocations,
      organization_num_employees_ranges: filters.employeeRanges,
      contact_email_status: filters.emailStatuses,
      revenue_range: {
        min: filters.minRevenue,
        max: filters.maxRevenue
      },
      per_page: filters.perPage,
      page
    };

    // Palabras clave opcionales de industria/nicho (ej: ['saas', 'b2b'])
    if (filters.keywords && filters.keywords.length > 0) {
      payload.q_organization_keyword_tags = filters.keywords;
    }

    const res = await fetch(`${APOLLO_BASE_URL}/mixed_people/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        'X-Api-Key': apiKey
      },
      body: JSON.stringify(payload)
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Error Apollo (${res.status}): ${rawText}`);
    }

    const data = rawText ? JSON.parse(rawText) : {};
    const people = data.people || [];

    if (people.length === 0) break;

    for (const person of people) {
      collected.push({
        apolloId: person.id,
        email: person.email || null,
        firstName: person.first_name || '',
        lastName: person.last_name || '',
        title: person.title || '',
        company: person.organization?.name || '',
        estimatedRevenue: person.organization?.estimated_annual_revenue || null,
        country: person.country || '',
        linkedinUrl: person.linkedin_url || ''
      });

      if (collected.length >= filters.maxLeads) break;
    }

    if (collected.length >= filters.maxLeads) break;
    await sleep(350); // Pausa corta para evitar rate-limits
  }

  console.log(`✅ Apollo extrajo ${collected.length} prospectos High-Ticket.`);
  return collected;
}

/**
 * Opcional: revela el correo corporativo si tu plan devuelve correos ocultos en /search.
 * Consume créditos de enriquecimiento de Apollo.
 */
async function revealEmailById(apolloId, options = {}) {
  const apiKey = getApiKey(options.apiKey);

  const res = await fetch(`${APOLLO_BASE_URL}/people/match`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      'X-Api-Key': apiKey
    },
    body: JSON.stringify({
      id: apolloId,
      reveal_personal_emails: false
    })
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Error Apollo Match (${res.status}): ${rawText}`);
  }

  const data = rawText ? JSON.parse(rawText) : {};
  return data.person?.email || null;
}

/**
 * Normaliza y genera hash SHA256 en minúsculas (formato exigido por LinkedIn Matched Audiences).
 */
function hashSHA256(value) {
  return crypto
    .createHash('sha256')
    .update(String(value).trim().toLowerCase())
    .digest('hex');
}

/**
 * Filtra correos válidos/no bloqueados y devuelve el lote hasheado listo para LinkedIn.
 */
function prepareHashedLeads(leads = []) {
  const seen = new Set();
  const hashedLeads = [];
  let discarded = 0;

  for (const lead of leads) {
    const email = (lead.email || '').trim().toLowerCase();

    // Descarta vacíos, sin @ o placeholders de correos sin desbloquear en Apollo
    if (!email || !email.includes('@') || email.includes('email_not_unlocked')) {
      discarded++;
      continue;
    }

    if (seen.has(email)) continue;
    seen.add(email);

    hashedLeads.push({
      emailHash: hashSHA256(email),
      firstName: lead.firstName || undefined,
      lastName: lead.lastName || undefined,
      company: lead.company || undefined,
      country: lead.country || undefined
    });
  }

  return {
    validCount: hashedLeads.length,
    discardedCount: discarded,
    hashedLeads
  };
}

module.exports = {
  DEFAULT_HIGH_TICKET_FILTERS,
  extractHighTicketLeads,
  revealEmailById,
  hashSHA256,
  prepareHashedLeads
};
