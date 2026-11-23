// routes/pay-webhook.js
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const Client = require('../models/clients');

const IPN_SECRET = process.env.NOW_IPN_SECRET || '';

function sortObject(obj) {
  return Object.keys(obj)
    .sort()
    .reduce((result, key) => {
      result[key] = (obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key]))
        ? sortObject(obj[key])
        : obj[key];
      return result;
    }, {});
}

/**
 * 1. POST: Recibe el Webhook IPN de NOWPayments, valida firma y activa al cliente
 */
router.post('/', async (req, res) => {
  try {
    const sigHeader = req.headers['x-nowpayments-sig'];
    const paymentData = req.body;

    if (!sigHeader) {
      console.warn('⚠️ [IPN WARNING] Petición recibida sin firma x-nowpayments-sig.');
      return res.status(400).json({ success: false, error: 'Firma IPN faltante' });
    }

    if (IPN_SECRET) {
      const sortedPayload = sortObject(paymentData);
      const hmac = crypto.createHmac('sha512', IPN_SECRET);
      hmac.update(JSON.stringify(sortedPayload));
      const calculatedSig = hmac.digest('hex');

      if (calculatedSig !== sigHeader) {
        console.error('❌ [IPN ERROR] Firma criptográfica inválida.');
        return res.status(401).json({ success: false, error: 'Firma IPN inválida' });
      }
    }

    const {
      payment_status,
      order_id,
      payment_id,
      customer_email,
      price_amount,
      pay_currency
    } = paymentData;

    console.log(`🔔 [IPN RECIBIDO] ID Pago: ${payment_id} | Estado: ${payment_status} | Order/Client: ${order_id}`);

    if (['finished', 'confirmed'].includes(payment_status)) {
      const resolvedClientId = order_id || `CLIENT-${payment_id || Date.now()}`;
      const query = order_id ? { clientId: order_id } : { 'meta.email': customer_email || resolvedClientId };

      const updatedClient = await Client.findOneAndUpdate(
        query,
        {
          $setOnInsert: { clientId: resolvedClientId },
          $set: {
            'meta.status': 'ACTIVE',
            'meta.configuredAt': new Date(),
            'meta.lastPaymentId': String(payment_id || Date.now()),
            'meta.lastPaymentAmount': price_amount || 50000,
            'meta.lastPaymentCurrency': (pay_currency || 'USDC').toUpperCase(),
            'meta.email': customer_email || undefined
          }
        },
        { new: true, upsert: true }
      );

      console.log(`✅ [IPN] Cliente ${updatedClient.clientId} activado y pago guardado en MongoDB.`);
    }

    return res.status(200).json({ success: true, message: 'IPN procesado correctamente' });
  } catch (err) {
    console.error('💥 [IPN CRITICAL ERROR]:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 2. GET: Devuelve los pagos confirmados en MongoDB para el Panel Admin (admin.js)
 */
router.get('/admin/payments', async (req, res) => {
  try {
    const activeClients = await Client.find({ 'meta.status': 'ACTIVE' })
      .sort({ 'meta.configuredAt': -1 })
      .limit(30)
      .lean();

    const payments = activeClients.map((c) => ({
      id: `PAY-${c.meta?.lastPaymentId || c._id}`,
      clientId: c.clientId || 'CLIENT-V4',
      amount: `$${Number(c.meta?.lastPaymentAmount || 50000).toLocaleString('en-US')} USDC`,
      network: c.meta?.lastPaymentCurrency || 'NOWPayments',
      status: 'CONFIRMADO',
      timestamp: c.meta?.configuredAt
        ? new Date(c.meta.configuredAt).toLocaleString('es-VE')
        : 'Confirmado'
    }));

    return res.status(200).json({ success: true, payments });
  } catch (err) {
    console.error('💥 [ADMIN PAYMENTS ERROR]:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
