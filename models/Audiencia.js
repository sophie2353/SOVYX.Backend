const mongoose = require('mongoose');

const AudienciaSchema = new mongoose.Schema(
  {
    clientId: { type: String, required: true }, // Sin index: true automático para evitar colisiones al arrancar
    sessionId: { type: String, default: null },

    // Archivos (opcional si exportas CSV/JSON de respaldo)
    fileUrl: { type: String, default: null },
    fileName: { type: String, default: null },

    // Configuración de segmentación V4 (países, revenue, títulos, lock 72h)
    nombreDataset: { type: String, default: null },
    parametrosConfig: { type: Object, default: {} },
    segmentacion: { type: Object, default: {} },

    // Control de estado general
    estado: { type: String, default: 'PENDIENTE_CONFIRMACION' },

    // =========================================================
    // ⚡ CAMPOS PARA EL RADAR Y ORQUESTACIÓN APOLLO + LINKEDIN V4
    // =========================================================
    campaignIdPendiente: { type: String, default: null },
    customAudiencesPendientes: { type: Array, default: [] }, // [{ id: segmentId, urn: segmentUrn }]
    estadoIndexacion: { type: String, default: null },       // PENDIENTE | LISTO_PARA_ACTIVAR | ERROR_INDEXACION
    errorIndexacion: { type: String, default: null },
    matchedCount: { type: Number, default: 0 },
    tokenUsado: { type: String, default: null },
    indexadoEn: { type: Date, default: null },

    // Objetos anidados V4
    apollo: { type: Object, default: {} },
    linkedin: { type: Object, default: {} },

    createdAt: { type: Date, default: Date.now }
  },
  {
    timestamps: true,
    strict: false,   // Salvavidas activo en Render
    autoIndex: false // Evita reconstrucción de índices en caliente
  }
);

module.exports = mongoose.models.Audiencia || mongoose.model('Audiencia', AudienciaSchema);
