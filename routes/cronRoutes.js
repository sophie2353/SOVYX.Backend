// routes/cronRoutes.js
const express = require('express');
const router = express.Router();

// Mantiene tu ruta real dentro de routes/.
// Si moviste audienceStatusService.js a /services, cambia a '../services/audienceStatusService'
const audienceStatusService = require('./audienceStatusService');

let radarRunning = false;

/* ==========================================================================
   ENDPOINT DEL RADAR V4 (Llamado externamente cada 4 horas)
   GET /api/v1/cron/radar
   ========================================================================== */
router.get('/api/v1/cron/radar', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const cronSecret = (process.env.CRON_SECRET || '').trim();

    // Protección: si CRON_SECRET no existe en Render, bloquea en vez de aceptar "Bearer "
    if (!cronSecret) {
      console.error('🛑 [CRON V4] Falta la variable CRON_SECRET en Render.');
      return res.status(500).json({ success: false, error: 'CRON_SECRET no configurado' });
    }

    if (authHeader !== `Bearer ${cronSecret}`) {
      console.warn('⚠️ [CRON V4] Intento de acceso no autorizado al Radar.');
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    if (radarRunning) {
      console.log('⏭️ [CRON V4] El Radar ya está corriendo; se omite disparo duplicado.');
      return res.status(200).json({
        success: true,
        skipped: true,
        message: 'Radar ya en ejecución.'
      });
    }

    radarRunning = true;
    console.log('⏰ [CRON EXTERNO V4] Disparando Radar LinkedIn en segundo plano...');

    audienceStatusService
      .ejecutarChequeo()
      .catch((err) => {
        console.error('💥 [CRON V4] Error en ejecución del Radar:', err.message);
      })
      .finally(() => {
        radarRunning = false;
      });

    return res.status(200).json({
      success: true,
      version: 'V4',
      message: 'Radar LinkedIn V4 disparado correctamente en segundo plano.'
    });
  } catch (err) {
    radarRunning = false;
    console.error('💥 [CRON V4] Error en el endpoint:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
