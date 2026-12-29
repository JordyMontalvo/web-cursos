const nodemailer = require('nodemailer');
const logger = require('./logger');

function getEmailConfig() {
    const user = (process.env.SMTP_USER || process.env.EMAIL_USER || '').trim();
    const pass = (process.env.SMTP_PASS || process.env.EMAIL_PASS || '').trim();
    const host = (process.env.SMTP_HOST || 'smtp.hostinger.com').trim();
    const port = Number(process.env.SMTP_PORT || 465);
    const secure = (process.env.SMTP_SECURE || '').toLowerCase() === 'false' ? false : port === 465;
    const enabled = (process.env.ENABLE_EMAIL || '').toLowerCase() === 'true';
    const from = process.env.EMAIL_FROM || (user ? `"IATIBET" <${user}>` : undefined);
    const salesAlertEmail = (process.env.SALES_ALERT_EMAIL || 'ventas@iatibet.com').trim();
    return { enabled, user, pass, host, port, secure, from, salesAlertEmail };
}

function getTransporter() {
    const cfg = getEmailConfig();
    if (!cfg.enabled || !cfg.user || !cfg.pass) return null;
    return nodemailer.createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: { user: cfg.user, pass: cfg.pass }
    });
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[ch]));
}

function wrapLayout(title, bodyHtml) {
    return `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 24px; color: #1f2937; max-width: 600px; margin: 0 auto; background-color: #f9fafb; border-radius: 12px; border: 1px solid #e5e7eb;">
            <div style="text-align: center; margin-bottom: 24px;">
                <h1 style="color: #6d28d9; margin: 0; font-size: 24px;">${escapeHtml(title)}</h1>
            </div>
            ${bodyHtml}
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 28px 0 16px;" />
            <p style="font-size: 12px; color: #6b7280; text-align: center; margin: 0;">
                IATIBET ZUREON · Soporte: soporte@iatibet.com
            </p>
        </div>
    `;
}

function buildWelcomeEmailContent({ email, name, setupPasswordUrl, planName }) {
    const safeName = escapeHtml(name || 'usuario');
    const safeEmail = escapeHtml(email);
    const planBlock = planName
        ? `<p style="font-size: 15px; margin: 0 0 16px;">Tu suscripción <strong>${escapeHtml(planName)}</strong> ya está activa.</p>`
        : '';
    const ctaBlock = setupPasswordUrl
        ? `
            <p style="font-size: 15px;">Para activar o actualizar tu acceso de forma segura, establece tu contraseña desde este enlace (válido por 24 horas):</p>
            <div style="text-align: center; margin: 24px 0;">
                <a href="${escapeHtml(setupPasswordUrl)}" style="background-color: #6d28d9; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">
                    Establecer mi contraseña
                </a>
            </div>
            <p style="font-size: 12px; color: #6b7280; word-break: break-all;">Si el botón no funciona, copia este enlace en tu navegador:<br>${escapeHtml(setupPasswordUrl)}</p>
        `
        : `<p style="font-size: 15px;">Ya puedes ingresar a la plataforma con tu correo y la contraseña que creaste al registrarte.</p>`;

    return {
        subject: '¡Bienvenido a IATIBET ZUREON!',
        html: wrapLayout('¡Bienvenido a IATIBET!', `
            <p style="font-size: 15px;">Hola <strong>${safeName}</strong>,</p>
            ${planBlock}
            <div style="background-color: #ffffff; padding: 16px; border-radius: 8px; border-left: 4px solid #6d28d9; margin: 16px 0;">
                <p style="margin: 0; font-size: 15px;"><strong>Correo de acceso:</strong> ${safeEmail}</p>
            </div>
            ${ctaBlock}
            <p style="font-size: 13px; color: #6b7280; margin-top: 20px;">Por seguridad, nunca enviamos contraseñas por correo electrónico.</p>
        `)
    };
}

function buildRenewalEmailContent({ name, planName, expiresAt, amountFormatted }) {
    const safeName = escapeHtml(name || 'suscriptor');
    const expText = expiresAt ? new Date(expiresAt).toLocaleDateString('es-PE', { year: 'numeric', month: 'long', day: 'numeric' }) : 'próximo periodo';
    return {
        subject: 'Confirmación de renovación — IATIBET ZUREON',
        html: wrapLayout('Suscripción renovada', `
            <p style="font-size: 15px;">Hola <strong>${safeName}</strong>,</p>
            <p style="font-size: 15px;">Tu suscripción ha sido renovada exitosamente. Estos son los detalles:</p>
            <div style="background-color: #ffffff; padding: 16px; border-radius: 8px; border-left: 4px solid #10b981; margin: 16px 0;">
                <p style="margin: 0 0 6px; font-size: 15px;"><strong>Plan:</strong> ${escapeHtml(planName || 'Membresía IATIBET')}</p>
                ${amountFormatted ? `<p style="margin: 0 0 6px; font-size: 15px;"><strong>Monto cobrado:</strong> ${escapeHtml(amountFormatted)}</p>` : ''}
                <p style="margin: 0; font-size: 15px;"><strong>Vigencia hasta:</strong> ${escapeHtml(expText)}</p>
            </div>
            <p style="font-size: 14px; color: #4b5563;">Puedes seguir accediendo a todas tus series con tu sesión y contraseña actuales.</p>
        `)
    };
}

function buildPaymentFailedCustomerEmailContent({ name, planName, portalUrl }) {
    const safeName = escapeHtml(name || 'suscriptor');
    const safePlan = escapeHtml(planName || 'Membresía IATIBET');
    const cta = portalUrl
        ? `
            <div style="text-align: center; margin: 24px 0;">
                <a href="${escapeHtml(portalUrl)}" style="background-color: #ef4444; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">
                    Actualizar método de pago
                </a>
            </div>
        `
        : '';
    return {
        subject: 'Acción requerida: problema con tu pago — IATIBET ZUREON',
        html: wrapLayout('Problema con tu pago', `
            <p style="font-size: 15px;">Hola <strong>${safeName}</strong>,</p>
            <p style="font-size: 15px;">No pudimos procesar el cobro de tu plan <strong>${safePlan}</strong>. Esto suele ocurrir por fondos insuficientes, tarjeta vencida o bloqueo del banco.</p>
            <p style="font-size: 15px;">Por favor actualiza tu tarjeta para mantener activo tu acceso a las series.</p>
            ${cta}
            <p style="font-size: 13px; color: #6b7280;">Si ya actualizaste tu método de pago o necesitas ayuda, responde a soporte@iatibet.com.</p>
        `)
    };
}

function buildSalesAlertContent({ eventType, customerEmail, customerName, planName, amountFormatted, status, reason, stripeId, couponCode, discountFormatted }) {
    const titles = {
        new_subscription: 'Nueva suscripción pagada',
        renewal: 'Renovación de suscripción exitosa',
        payment_failed: 'Pago o renovación fallida',
        refund: 'Reembolso / devolución procesada',
        dispute: 'Contracargo / disputa abierta'
    };
    const title = titles[eventType] || `Evento de pago: ${eventType}`;
    const accent = ['payment_failed', 'refund', 'dispute'].includes(eventType) ? '#ef4444' : '#10b981';
    const couponLine = (couponCode || discountFormatted)
        ? `<p style="margin: 0 0 6px; font-size: 14px;"><strong>Cupón / Descuento:</strong> ${escapeHtml([couponCode, discountFormatted].filter(Boolean).join(' · '))}</p>`
        : '';

    return {
        subject: `[IATIBET Ventas] ${title}`,
        html: wrapLayout(title, `
            <div style="background-color: #ffffff; padding: 16px; border-radius: 8px; border-left: 4px solid ${accent}; margin: 16px 0;">
                <p style="margin: 0 0 6px; font-size: 14px;"><strong>Evento:</strong> ${escapeHtml(title)}</p>
                <p style="margin: 0 0 6px; font-size: 14px;"><strong>Cliente:</strong> ${escapeHtml(customerName || '—')} (${escapeHtml(customerEmail || '—')})</p>
                <p style="margin: 0 0 6px; font-size: 14px;"><strong>Plan:</strong> ${escapeHtml(planName || '—')}</p>
                ${couponLine}
                ${amountFormatted ? `<p style="margin: 0 0 6px; font-size: 14px;"><strong>Monto:</strong> ${escapeHtml(amountFormatted)}</p>` : ''}
                ${status ? `<p style="margin: 0 0 6px; font-size: 14px;"><strong>Estado:</strong> ${escapeHtml(status)}</p>` : ''}
                ${reason ? `<p style="margin: 0 0 6px; font-size: 14px;"><strong>Motivo / Detalle:</strong> ${escapeHtml(reason)}</p>` : ''}
                ${stripeId ? `<p style="margin: 0; font-size: 13px; color: #6b7280;"><strong>Referencia Stripe:</strong> ${escapeHtml(stripeId)}</p>` : ''}
            </div>
            <p style="font-size: 12px; color: #6b7280;">Fecha UTC: ${new Date().toISOString()}</p>
        `)
    };
}

function buildAbandonedCartEmailContent({ name, planName, recoveryUrl }) {
    const safeName = escapeHtml(name || 'usuario');
    const safePlan = escapeHtml(planName || 'Membresía IATIBET');
    const safeUrl = escapeHtml(recoveryUrl || 'https://series.iatibet.com/membresia');
    return {
        subject: 'Completa tu suscripción en IATIBET ZUREON',
        html: wrapLayout('¡Tu acceso te está esperando!', `
            <p style="font-size: 15px;">Hola <strong>${safeName}</strong>,</p>
            <p style="font-size: 15px;">Notamos que no completaste el pago de tu suscripción <strong>${safePlan}</strong>. Aún puedes retomarlo en un solo clic:</p>
            <div style="text-align: center; margin: 24px 0;">
                <a href="${safeUrl}" style="background-color: #6d28d9; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">
                    Completar mi suscripción
                </a>
            </div>
            <p style="font-size: 12px; color: #6b7280; word-break: break-all;">Si el botón no funciona, copia este enlace en tu navegador:<br>${safeUrl}</p>
            <p style="font-size: 13px; color: #6b7280; margin-top: 20px;">Si tuviste algún problema con tu tarjeta o tienes dudas, escríbenos a soporte@iatibet.com.</p>
        `)
    };
}

async function sendMail({ to, subject, html, meta = {} }) {
    const cfg = getEmailConfig();
    const transporter = getTransporter();
    if (!transporter) {
        logger.warn('email_skipped_not_configured', { event: meta.event, to_domain: String(to || '').split('@')[1] || '' });
        return { skipped: true };
    }
    const info = await transporter.sendMail({ from: cfg.from, to, subject, html });
    logger.info('email_sent', { event: meta.event, messageId: info.messageId });
    return { skipped: false, messageId: info.messageId };
}

async function sendWelcomeEmail(params) {
    const content = buildWelcomeEmailContent(params);
    return sendMail({ to: params.email, ...content, meta: { event: 'welcome' } });
}

async function sendRenewalConfirmationEmail(params) {
    const content = buildRenewalEmailContent(params);
    return sendMail({ to: params.email, ...content, meta: { event: 'renewal_confirmation' } });
}

async function sendPasswordResetEmail({ email, name, resetUrl }) {
    const html = wrapLayout('Recuperación de Contraseña', `
        <p style="font-size: 15px;">Hola <strong>${escapeHtml(name || 'usuario')}</strong>,</p>
        <p style="font-size: 15px;">Recibimos una solicitud para restablecer tu contraseña. Haz clic en el botón (válido por 1 hora):</p>
        <div style="text-align: center; margin: 24px 0;">
            <a href="${escapeHtml(resetUrl)}" style="background-color: #6d28d9; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: 600; display: inline-block;">
                Restablecer contraseña
            </a>
        </div>
        <p style="font-size: 13px; color: #6b7280;">Si no realizaste esta solicitud, puedes ignorar este correo.</p>
    `);
    return sendMail({ to: email, subject: 'Recuperación de Contraseña — IATIBET', html, meta: { event: 'password_reset' } });
}

async function sendPaymentFailedCustomerEmail(params) {
    const content = buildPaymentFailedCustomerEmailContent(params);
    return sendMail({ to: params.email, ...content, meta: { event: 'payment_failed_customer' } });
}

async function sendSalesAlertEmail(params) {
    const cfg = getEmailConfig();
    const content = buildSalesAlertContent(params);
    return sendMail({ to: cfg.salesAlertEmail, ...content, meta: { event: `sales_alert_${params.eventType}` } });
}

async function sendAbandonedCartEmail(params) {
    const content = buildAbandonedCartEmailContent(params);
    return sendMail({ to: params.email, ...content, meta: { event: 'abandoned_cart_recovery' } });
}

module.exports = {
    getEmailConfig,
    getTransporter,
    buildWelcomeEmailContent,
    buildRenewalEmailContent,
    buildPaymentFailedCustomerEmailContent,
    buildSalesAlertContent,
    buildAbandonedCartEmailContent,
    sendWelcomeEmail,
    sendRenewalConfirmationEmail,
    sendPaymentFailedCustomerEmail,
    sendPasswordResetEmail,
    sendSalesAlertEmail,
    sendAbandonedCartEmail
};
