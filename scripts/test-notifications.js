#!/usr/bin/env node
/**
 * Prueba real de entrega de correos vía Hostinger SMTP:
 *  1. Bienvenida con enlace seguro (sin contraseña en texto plano) -> soporte@iatibet.com
 *  2. Confirmación de renovación (sin contraseña) -> soporte@iatibet.com
 *  3. Alerta de ventas (nueva suscripción de prueba) -> ventas@iatibet.com
 */
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const mailer = require('../lib/mailer');

async function main() {
    const cfg = mailer.getEmailConfig();
    if (!cfg.enabled || !cfg.user || !cfg.pass) {
        console.error('SMTP no está habilitado o faltan credenciales en .env');
        process.exit(1);
    }

    const baseUrl = (process.env.APP_URL || 'https://series.iatibet.com').replace(/\/$/, '');

    console.log(`Enviando pruebas SMTP vía ${cfg.host}:${cfg.port} como ${cfg.user}...`);

    const r1 = await mailer.sendWelcomeEmail({
        email: 'soporte@iatibet.com',
        name: '[PRUEBA] Suscriptor IATIBET',
        planName: 'Plan MENSUAL ($10.00 USD/mes)',
        setupPasswordUrl: `${baseUrl}/reset-password.html?token=prueba-sin-validez&mode=welcome`
    });
    console.log('1) Bienvenida -> soporte@iatibet.com:', r1.skipped ? 'OMITIDO' : `ENVIADO (${r1.messageId})`);

    const r2 = await mailer.sendRenewalConfirmationEmail({
        email: 'soporte@iatibet.com',
        name: '[PRUEBA] Suscriptor IATIBET',
        planName: 'Plan MENSUAL',
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        amountFormatted: '$10.00 USD'
    });
    console.log('2) Renovación -> soporte@iatibet.com:', r2.skipped ? 'OMITIDO' : `ENVIADO (${r2.messageId})`);

    const r3 = await mailer.sendSalesAlertEmail({
        eventType: 'new_subscription',
        customerEmail: 'prueba@iatibet.com',
        customerName: '[PRUEBA] Cliente Test Mode',
        planName: 'Plan MENSUAL ($10.00 USD/mes)',
        amountFormatted: '$10.00 USD',
        status: 'paid (PRUEBA)',
        stripeId: 'cs_test_verificacion_smtp'
    });
    console.log(`3) Alerta Ventas -> ${cfg.salesAlertEmail}:`, r3.skipped ? 'OMITIDO' : `ENVIADO (${r3.messageId})`);
}

main().catch((err) => {
    console.error('Error enviando correos de prueba:', err.code || err.name, err.message);
    process.exit(1);
});
