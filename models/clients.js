const mongoose = require('mongoose');

const ClientSchema = new mongoose.Schema(
  {
    clientId: { type: String, required: true, unique: true, index: true },
    sessionId: { type: String, default: null },

    // =========================================================
    // ⚡ INFRAESTRUCTURA V4: LINKEDIN ADS
    // =========================================================
    linkedin: {
      provider: { type: String, default: 'LINKEDIN' },
      adAccountId: { type: String, default: null },
      organizationUrn: { type: String, default: null },
      accessToken: { type: String, default: null },
      lastCampaignId: { type: String, default: null },
      campaignUrn: { type: String, default: null },
      campaignGroupUrn: { type: String, default: null },
      segmentId: { type: String, default: null },
      segmentUrn: { type: String, default: null },
      audienceStatus: { type: String, default: 'BUILDING' }, // BUILDING | READY | FAILED
      matchedCount: { type: Number, default: 0 },
      version: { type: String, default: 'V4' },
      campaignExpiresAt: { type: Date, default: null },
      status: { type: String, default: 'PENDIENTE' },        // PENDIENTE | DRAFT | ACTIVE | PAUSED
      configuredAt: { type: Date, default: null }
    },

    // =========================================================
    // ⚡ INFRAESTRUCTURA V4: APOLLO.IO (Por si un cliente trae su propia key/filtros)
    // =========================================================
    apollo: {
      apiKey: { type: String, default: null },
      defaultFilters: { type: Object, default: {} },
      lastExtractedAt: { type: Date, default: null }
    },

    // Suscripción WebPush vinculada al clientId (el almacén principal de Push sigue en ClientPush)
    pushSubscription: {
      endpoint: { type: String },
      expirationTime: { type: Date, default: null },
      keys: {
        p256dh: { type: String },
        auth: { type: String }
      }
    },
    pushEnabled: { type: Boolean, default: false },

    createdAt: { type: Date, default: Date.now }
  },
  {
    timestamps: true
  }
);

module.exports = mongoose.models.Client || mongoose.model('Client', ClientSchema);
