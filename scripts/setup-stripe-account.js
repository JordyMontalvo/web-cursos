#!/usr/bin/env node
/**
 * Script idempotente para aprovisionar/sincronizar en la cuenta Stripe activa (Test o Live):
 *  - Producto: "IATIBET ZUREON - Membresía"
 *  - Precios recurrentes: Plan MENSUAL ($10 USD/mes) y Plan ANUAL ($100 USD/año)
 *  - Webhook Endpoint: https://series.iatibet.com/api/stripe/webhook (7 eventos)
 *  - Billing Portal Configuration: "IATIBET ZUREON Portal de Suscripciones"
 *  - Actualiza .env y (con --sync-db) sincroniza memberships.stripePriceId en PostgreSQL.
 *
 * Nunca imprime secretos (sk_*, whsec_*).
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const Stripe = require('stripe');

const ENV_PATH = path.resolve(__dirname, '..', '.env');
dotenv.config({ path: ENV_PATH });

const PRODUCT_NAME = 'IATIBET ZUREON - Membresía';
const PORTAL_NAME = 'IATIBET ZUREON Portal de Suscripciones';
const WEBHOOK_EVENTS = [
    'checkout.session.completed',
    'checkout.session.expired',
    'invoice.paid',
    'invoice.payment_failed',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'charge.refunded',
    'charge.dispute.created'
];

function updateEnvKeys(updates) {
    const existing = fs.readFileSync(ENV_PATH, 'utf8');
    const lines = existing.split(/\r?\n/);
    const out = [];
    const seen = new Set();
    for (const l of lines) {
        const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (m && Object.prototype.hasOwnProperty.call(updates, m[1])) {
            out.push(`${m[1]}=${updates[m[1]]}`);
            seen.add(m[1]);
        } else {
            if (m) seen.add(m[1]);
            out.push(l);
        }
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    for (const [k, v] of Object.entries(updates)) {
        if (!seen.has(k)) out.push(`${k}=${v}`);
    }
    fs.writeFileSync(ENV_PATH, out.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
}

async function main() {
    const secretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
    if (!secretKey) {
        throw new Error('STRIPE_SECRET_KEY no está configurado en .env');
    }
    const mode = (secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_')) ? 'live' : 'test';
    const appUrl = (process.env.APP_URL || 'https://series.iatibet.com').replace(/\/+$/, '');
    const webhookUrl = `${appUrl}/api/stripe/webhook`;

    const stripe = new Stripe(secretKey);

    // 1. Verificar cuenta
    const acct = await stripe.accounts.retrieve();
    const displayName = (acct.settings && acct.settings.dashboard && acct.settings.dashboard.display_name)
        || (acct.business_profile && acct.business_profile.name)
        || acct.id;
    console.log(`Cuenta Stripe: ${acct.id} (${displayName}) [mode=${mode}]`);

    // 2. Buscar o crear producto
    const products = await stripe.products.list({ active: true, limit: 100 });
    let product = products.data.find((p) => p.name === PRODUCT_NAME);
    if (product) {
        console.log(`Producto existente: ${product.id} (${product.name})`);
    } else {
        product = await stripe.products.create({
            name: PRODUCT_NAME,
            description: 'Acceso completo a todos los cursos y episodios de IATIBET ZUREON.',
            active: true
        });
        console.log(`Producto creado: ${product.id} (${product.name})`);
    }

    // 3. Buscar o crear precios Mensual ($10) y Anual ($100)
    const prices = await stripe.prices.list({ product: product.id, active: true, limit: 100 });
    let priceMensual = prices.data.find((p) =>
        p.currency === 'usd' && p.unit_amount === 1000 && p.recurring && p.recurring.interval === 'month' && p.recurring.interval_count === 1
    );
    if (priceMensual) {
        console.log(`Precio MENSUAL existente: ${priceMensual.id}`);
    } else {
        priceMensual = await stripe.prices.create({
            product: product.id,
            unit_amount: 1000,
            currency: 'usd',
            recurring: { interval: 'month' },
            nickname: 'Plan MENSUAL',
            metadata: { planType: 'mensual' }
        });
        console.log(`Precio MENSUAL creado: ${priceMensual.id}`);
    }

    let priceAnual = prices.data.find((p) =>
        p.currency === 'usd' && p.unit_amount === 10000 && p.recurring && p.recurring.interval === 'year' && p.recurring.interval_count === 1
    );
    if (priceAnual) {
        console.log(`Precio ANUAL existente: ${priceAnual.id}`);
    } else {
        priceAnual = await stripe.prices.create({
            product: product.id,
            unit_amount: 10000,
            currency: 'usd',
            recurring: { interval: 'year' },
            nickname: 'Plan ANUAL',
            metadata: { planType: 'anual' }
        });
        console.log(`Precio ANUAL creado: ${priceAnual.id}`);
    }

    let priceTrianual = prices.data.find((p) =>
        p.currency === 'usd' && p.unit_amount === 18000 && p.recurring && p.recurring.interval === 'year' && p.recurring.interval_count === 3
    );
    if (priceTrianual) {
        console.log(`Precio TRIANUAL existente: ${priceTrianual.id}`);
    } else {
        priceTrianual = await stripe.prices.create({
            product: product.id,
            unit_amount: 18000,
            currency: 'usd',
            recurring: { interval: 'year', interval_count: 3 },
            nickname: 'Plan TRIANUAL',
            metadata: { planType: 'trianual' }
        });
        console.log(`Precio TRIANUAL creado: ${priceTrianual.id}`);
    }

    // 4. Buscar o crear Webhook Endpoint
    const webhooks = await stripe.webhookEndpoints.list({ limit: 100 });
    let webhook = webhooks.data.find((w) => w.url === webhookUrl);
    const envUpdates = {
        STRIPE_PRICE_MENSUAL: priceMensual.id,
        STRIPE_PRICE_ANUAL: priceAnual.id,
        STRIPE_PRICE_TRIANUAL: priceTrianual.id
    };
    if (webhook) {
        webhook = await stripe.webhookEndpoints.update(webhook.id, {
            enabled_events: WEBHOOK_EVENTS,
            disabled: false
        });
        console.log(`Webhook existente actualizado: ${webhook.id} (${webhook.url})`);
    } else {
        webhook = await stripe.webhookEndpoints.create({
            url: webhookUrl,
            description: 'IATIBET ZUREON - Suscripciones, renovaciones, pagos fallidos, reembolsos y contracargos',
            enabled_events: WEBHOOK_EVENTS
        });
        console.log(`Webhook creado: ${webhook.id} (${webhook.url})`);
        if (webhook.secret) {
            envUpdates.STRIPE_WEBHOOK_SECRET = webhook.secret;
            console.log('STRIPE_WEBHOOK_SECRET actualizado en .env (valor oculto)');
        }
    }

    // 5. Buscar o crear Billing Portal Configuration
    const portals = await stripe.billingPortal.configurations.list({ active: true, limit: 20 });
    let portal = portals.data.find((p) => p.name === PORTAL_NAME);
    const portalProductPrices = [priceMensual.id, priceAnual.id, priceTrianual.id];
    if (portal) {
        portal = await stripe.billingPortal.configurations.update(portal.id, {
            features: {
                subscription_update: {
                    enabled: true,
                    default_allowed_updates: ['price'],
                    proration_behavior: 'create_prorations',
                    products: [{ product: product.id, prices: portalProductPrices }]
                }
            }
        });
        console.log(`Billing Portal actualizado: ${portal.id}`);
    } else {
        portal = await stripe.billingPortal.configurations.create({
            name: PORTAL_NAME,
            default_return_url: `${appUrl}/perfil`,
            business_profile: {
                headline: 'Gestiona tu suscripción en IATIBET ZUREON',
                privacy_policy_url: `${appUrl}/legal.html?doc=cliente_privacidad`,
                terms_of_service_url: `${appUrl}/legal.html?doc=cliente_terminos`
            },
            features: {
                invoice_history: { enabled: true },
                payment_method_update: { enabled: true },
                subscription_cancel: { enabled: true, mode: 'at_period_end' },
                subscription_update: {
                    enabled: true,
                    default_allowed_updates: ['price'],
                    proration_behavior: 'create_prorations',
                    products: [{ product: product.id, prices: portalProductPrices }]
                }
            }
        });
        console.log(`Billing Portal creado: ${portal.id}`);
    }
    envUpdates.STRIPE_PORTAL_CONFIGURATION_ID = portal.id;

    updateEnvKeys(envUpdates);
    console.log('.env actualizado con IDs de Stripe (sin exponer secretos).');

    // 6. Sincronizar memberships en PostgreSQL si se solicita --sync-db
    if (process.argv.includes('--sync-db')) {
        const { PrismaClient } = require('@prisma/client');
        const prisma = new PrismaClient();
        try {
            const m1 = await prisma.membership.updateMany({
                where: { planType: 'mensual' },
                data: { stripePriceId: priceMensual.id, isActive: true }
            });
            const m2 = await prisma.membership.updateMany({
                where: { planType: 'anual' },
                data: { stripePriceId: priceAnual.id, isActive: true }
            });
            const m3 = await prisma.membership.updateMany({
                where: { planType: 'trianual' },
                data: {
                    stripePriceId: priceTrianual.id,
                    isActive: true,
                    price: 180,
                    currency: 'USD',
                    durationDays: 1095
                }
            });
            console.log(`PostgreSQL sincronizado: mensual=${m1.count}, anual=${m2.count}, trianual=${m3.count}`);
        } finally {
            await prisma.$disconnect();
        }
    }
}

main().catch((err) => {
    console.error('Error configurando Stripe:', err.type || err.name, err.message);
    process.exit(1);
});
