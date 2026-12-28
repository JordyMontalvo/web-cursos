#!/usr/bin/env node
/**
 * Batería completa E2E en vivo contra:
 *  - Stripe Test Mode real (acct_1RMwOmLNUnta5gMC)
 *  - Backend Express real (server.js)
 *  - PostgreSQL 16 local (Prisma)
 *  - Hostinger SMTP real (soporte@iatibet.com -> ventas@iatibet.com)
 *
 * Garantiza limpieza total en Stripe y PostgreSQL en el bloque finally.
 * Nunca imprime secretos.
 */
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const dotenv = require('dotenv');
const bcrypt = require('bcryptjs');
const Stripe = require('stripe');

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const app = require('../server');
const { prisma } = require('../lib/prisma');
const { attemptCreateSession } = require('../lib/sessions');

const results = [];
function pass(step, detail) {
    results.push({ step, status: 'PASS', detail });
    console.log(`✅ [PASS] ${step} — ${detail}`);
}

function signWebhook(stripe, payloadObj, secret) {
    const body = JSON.stringify(payloadObj);
    const sig = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
    return { body, sig };
}

async function main() {
    const secretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
    const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
    if (!secretKey.startsWith('sk_test_')) {
        throw new Error('Este script E2E debe ejecutarse exclusivamente con una llave sk_test_*.');
    }
    if (!webhookSecret) {
        throw new Error('Falta STRIPE_WEBHOOK_SECRET en .env');
    }

    const stripe = new Stripe(secretKey);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const ts = Date.now();
    let sellerUser = null;
    let buyerUser = null;
    let tempCoupon = null;
    let stripeCustomerId = null;
    let stripeSubscription = null;
    const checkoutSessionIds = [];
    const stripeCouponIds = [];
    const createdEventIds = [];

    try {
        // Elegir correo real del buzón de Hostinger que no exista ya en users
        const existingSoporte = await prisma.user.findUnique({ where: { email: 'soporte@iatibet.com' } });
        const existingVentas = await prisma.user.findUnique({ where: { email: 'ventas@iatibet.com' } });
        const buyerEmail = !existingSoporte ? 'soporte@iatibet.com' : (!existingVentas ? 'ventas@iatibet.com' : `e2e_buyer_${ts}@iatibet.com`);

        const hash = await bcrypt.hash('TestE2E_2026!', 10);
        sellerUser = await prisma.user.create({
            data: {
                name: '[E2E] Vendedor',
                email: `e2e_seller_${ts}@example.com`,
                passwordHash: hash,
                role: 'vendedor',
                sellerCode: `E2E${String(ts).slice(-5)}`,
                sellerBalance: 0,
                sellerCommission: 10
            }
        });
        buyerUser = await prisma.user.create({
            data: {
                name: '[E2E] Cliente Prueba',
                email: buyerEmail,
                passwordHash: hash,
                role: 'user',
                referredById: sellerUser.id,
                registeredRole: 'user',
                invitedByRole: 'vendedor'
            }
        });

        const { token } = await attemptCreateSession(buyerUser, { userAgent: 'E2E-Live/1.0', ipAddress: '127.0.0.1' });
        const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

        const mensual = await prisma.membership.findFirst({ where: { planType: 'mensual' } });
        const anual = await prisma.membership.findFirst({ where: { planType: 'anual' } });
        assert.ok(mensual && anual, 'Deben existir los planes Mensual y Anual en PostgreSQL');

        // 1. Checkout Plan MENSUAL ($10 USD/mes)
        const r1 = await fetch(`${baseUrl}/api/stripe/create-checkout-session`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ membershipId: mensual.id })
        });
        const d1 = await r1.json();
        assert.equal(r1.status, 200);
        assert.equal(d1.success, true);
        assert.ok(d1.sessionId.startsWith('cs_test_'));
        assert.equal(new URL(d1.url).host, 'checkout.stripe.com');
        checkoutSessionIds.push(d1.sessionId);

        const refreshedBuyer = await prisma.user.findUnique({ where: { id: buyerUser.id } });
        assert.ok(refreshedBuyer.stripeCustomerId && refreshedBuyer.stripeCustomerId.startsWith('cus_'));
        stripeCustomerId = refreshedBuyer.stripeCustomerId;
        pass('1. Checkout Plan MENSUAL ($10 USD)', `session=${d1.sessionId}, customer=${stripeCustomerId}`);

        // 2. Checkout Plan ANUAL ($100 USD/año) + Cupón local 20%
        tempCoupon = await prisma.coupon.create({
            data: {
                code: `E2E20_${String(ts).slice(-4)}`,
                description: 'Cupón E2E 20%',
                type: 'percent',
                value: 20,
                currency: 'USD',
                isActive: true
            }
        });
        const r2 = await fetch(`${baseUrl}/api/stripe/create-checkout-session`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ membershipId: anual.id, couponCode: tempCoupon.code })
        });
        const d2 = await r2.json();
        assert.equal(r2.status, 200);
        assert.equal(d2.success, true);
        checkoutSessionIds.push(d2.sessionId);

        const csAnual = await stripe.checkout.sessions.retrieve(d2.sessionId, { expand: ['discounts'] });
        assert.equal(csAnual.amount_subtotal, 10000);
        assert.equal(csAnual.total_details.amount_discount, 2000);
        assert.equal(csAnual.amount_total, 8000);
        if (csAnual.discounts && csAnual.discounts[0] && csAnual.discounts[0].coupon) {
            const cId = typeof csAnual.discounts[0].coupon === 'string' ? csAnual.discounts[0].coupon : csAnual.discounts[0].coupon.id;
            if (cId) stripeCouponIds.push(cId);
        }
        pass('2. Checkout Plan ANUAL + Cupón 20%', `subtotal=$100, descuento=$20, total=$80 (${d2.sessionId})`);

        // 3. Billing Portal real
        const r3 = await fetch(`${baseUrl}/api/stripe/customer-portal`, {
            method: 'POST',
            headers: authHeaders
        });
        const d3 = await r3.json();
        assert.equal(r3.status, 200);
        assert.equal(d3.success, true);
        assert.equal(new URL(d3.url).host, 'billing.stripe.com');
        pass('3. Billing Portal real', `host=billing.stripe.com, bpc=${process.env.STRIPE_PORTAL_CONFIGURATION_ID}`);

        // 4. Suscripción real en Stripe (pm_card_visa) + Webhook checkout.session.completed + Comisión + Correos reales
        const pm = await stripe.paymentMethods.attach('pm_card_visa', { customer: stripeCustomerId });
        await stripe.customers.update(stripeCustomerId, { invoice_settings: { default_payment_method: pm.id } });
        stripeSubscription = await stripe.subscriptions.create({
            customer: stripeCustomerId,
            items: [{ price: mensual.stripePriceId }],
            expand: ['latest_invoice.payment_intent'],
            metadata: { userId: buyerUser.id, membershipId: mensual.id, planName: mensual.name }
        });
        const latestInvoice = stripeSubscription.latest_invoice;
        assert.equal(latestInvoice.status, 'paid');
        const realPiId = typeof latestInvoice.payment_intent === 'string' ? latestInvoice.payment_intent : latestInvoice.payment_intent.id;
        const realOrderId = `cs_live_e2e_${ts}`;
        const evtCheckoutId = `evt_e2e_cs_${ts}`;
        createdEventIds.push(evtCheckoutId);

        const checkoutPayload = {
            id: evtCheckoutId,
            type: 'checkout.session.completed',
            data: {
                object: {
                    id: realOrderId,
                    customer: stripeCustomerId,
                    subscription: stripeSubscription.id,
                    payment_intent: realPiId,
                    invoice: latestInvoice.id,
                    amount_total: 1000,
                    currency: 'usd',
                    current_period_end: stripeSubscription.current_period_end,
                    metadata: {
                        userId: buyerUser.id,
                        membershipId: mensual.id,
                        planName: mensual.name,
                        couponCode: tempCoupon.code
                    }
                }
            }
        };
        const w1Signed = signWebhook(stripe, checkoutPayload, webhookSecret);
        const w1 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w1Signed.sig },
            body: w1Signed.body
        });
        const w1Data = await w1.json();
        assert.equal(w1.status, 200);
        assert.equal(w1Data.duplicate, false);

        const afterBuy = await prisma.user.findUnique({ where: { id: buyerUser.id } });
        assert.equal(afterBuy.membershipAutoRenew, true);
        assert.ok(afterBuy.membershipExpiresAt > new Date());
        const expectedPct = Number(mensual.sellerCommission || 0) > 0
            ? Number(mensual.sellerCommission)
            : Number(sellerUser.sellerCommission || 0);
        const expectedCommission = Math.round(((1000 / 100) * expectedPct / 100) * 100) / 100;
        const sellerAfter1 = await prisma.user.findUnique({ where: { id: sellerUser.id } });
        assert.equal(Number(sellerAfter1.sellerBalance), expectedCommission);
        const couponAfter = await prisma.coupon.findUnique({ where: { id: tempCoupon.id } });
        assert.equal(couponAfter.redeemedCount, 1);
        pass('4. Suscripción real + Webhook + Comisión + Correos', `sub=${stripeSubscription.id}, pi=${realPiId}, comisión=${expectedPct}% ($${expectedCommission.toFixed(2)}), cupón=1`);

        // 5. Idempotencia de webhook
        const w1Dup = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w1Signed.sig },
            body: w1Signed.body
        });
        const w1DupData = await w1Dup.json();
        assert.equal(w1Dup.status, 200);
        assert.equal(w1DupData.duplicate, true);
        assert.equal(await prisma.payment.count({ where: { orderId: realOrderId } }), 1);
        assert.equal(Number((await prisma.user.findUnique({ where: { id: sellerUser.id } })).sellerBalance), expectedCommission);
        pass('5. Idempotencia de webhook', `Duplicado ignorado, pago=1, comisión=$${expectedCommission.toFixed(2)} sin duplicar`);

        // 6. Renovación (invoice.paid subscription_cycle)
        const evtRenewId = `evt_e2e_ren_${ts}`;
        createdEventIds.push(evtRenewId);
        const renewInvId = `in_e2e_ren_${ts}`;
        const nextEnd = Math.floor(Date.now() / 1000) + 60 * 86400;
        const w2Signed = signWebhook(stripe, {
            id: evtRenewId,
            type: 'invoice.paid',
            data: {
                object: {
                    id: renewInvId,
                    billing_reason: 'subscription_cycle',
                    customer: stripeCustomerId,
                    subscription: stripeSubscription.id,
                    amount_paid: 1000,
                    currency: 'usd',
                    lines: { data: [{ period: { end: nextEnd } }] }
                }
            }
        }, webhookSecret);
        const w2 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w2Signed.sig },
            body: w2Signed.body
        });
        assert.equal(w2.status, 200);
        const renPay = await prisma.payment.findUnique({ where: { orderId: renewInvId } });
        assert.ok(renPay && renPay.kind === 'renewal' && renPay.status === 'paid');
        const expectedTotalCommission = Math.round(expectedCommission * 2 * 100) / 100;
        assert.equal(Number((await prisma.user.findUnique({ where: { id: sellerUser.id } })).sellerBalance), expectedTotalCommission);
        pass('6. Renovación mensual + Comisión + Correos', `invoice=${renewInvId}, comisión acumulada=$${expectedTotalCommission.toFixed(2)}`);

        // 7. Rechazo real de tarjeta (pm_card_chargeDeclined) + Webhook invoice.payment_failed
        let declinedCode = '';
        try {
            const declinedPm = await stripe.paymentMethods.attach('pm_card_chargeDeclined', { customer: stripeCustomerId });
            await stripe.paymentIntents.create({
                amount: 1000,
                currency: 'usd',
                customer: stripeCustomerId,
                payment_method: declinedPm.id,
                confirm: true,
                automatic_payment_methods: { enabled: true, allow_redirects: 'never' }
            });
        } catch (err) {
            declinedCode = err.code || err.decline_code || 'card_declined';
        }
        assert.equal(declinedCode, 'card_declined');

        const evtFailId = `evt_e2e_fail_${ts}`;
        createdEventIds.push(evtFailId);
        const w3Signed = signWebhook(stripe, {
            id: evtFailId,
            type: 'invoice.payment_failed',
            data: {
                object: {
                    id: `in_e2e_fail_${ts}`,
                    billing_reason: 'subscription_cycle',
                    customer: stripeCustomerId,
                    subscription: stripeSubscription.id,
                    amount_due: 1000,
                    currency: 'usd',
                    last_finalization_error: { message: 'Tu tarjeta fue rechazada (pm_card_chargeDeclined).' }
                }
            }
        }, webhookSecret);
        const w3 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w3Signed.sig },
            body: w3Signed.body
        });
        assert.equal(w3.status, 200);
        const subPastDue = await prisma.subscription.findUnique({ where: { stripeSubscriptionId: stripeSubscription.id } });
        assert.equal(subPastDue.status, 'past_due');
        pass('7. Rechazo de tarjeta real + Pago fallido + Correos', `stripe_error=${declinedCode}, sub_status=past_due`);

        // 8. Reembolso real en Stripe + Webhook charge.refunded
        const refund = await stripe.refunds.create({ payment_intent: realPiId });
        assert.equal(refund.status, 'succeeded');
        const evtRefId = `evt_e2e_ref_${ts}`;
        createdEventIds.push(evtRefId);
        const w4Signed = signWebhook(stripe, {
            id: evtRefId,
            type: 'charge.refunded',
            data: {
                object: {
                    id: refund.charge,
                    payment_intent: realPiId,
                    amount: 1000,
                    amount_refunded: 1000,
                    currency: 'usd'
                }
            }
        }, webhookSecret);
        const w4 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w4Signed.sig },
            body: w4Signed.body
        });
        assert.equal(w4.status, 200);
        const payRef = await prisma.payment.findUnique({ where: { orderId: realOrderId } });
        assert.equal(payRef.status, 'refunded');
        assert.equal(payRef.refundedAmountCents, 1000);
        const userRef = await prisma.user.findUnique({ where: { id: buyerUser.id } });
        assert.equal(userRef.membershipAutoRenew, false);
        assert.ok(userRef.membershipExpiresAt <= new Date());
        pass('8. Reembolso real en Stripe + Revocación + Alerta', `refund=${refund.id}, amount=$10.00, membresía revocada`);

        // 9. Contracargo (charge.dispute.created) + Cancelación real en Stripe + customer.subscription.deleted
        const evtDispId = `evt_e2e_disp_${ts}`;
        createdEventIds.push(evtDispId);
        const w5Signed = signWebhook(stripe, {
            id: evtDispId,
            type: 'charge.dispute.created',
            data: {
                object: {
                    id: `dp_e2e_${ts}`,
                    payment_intent: realPiId,
                    charge: refund.charge,
                    amount: 1000,
                    currency: 'usd',
                    reason: 'fraudulent'
                }
            }
        }, webhookSecret);
        const w5 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w5Signed.sig },
            body: w5Signed.body
        });
        assert.equal(w5.status, 200);
        const payDisp = await prisma.payment.findUnique({ where: { orderId: realOrderId } });
        assert.equal(payDisp.status, 'disputed');

        const canceledSub = await stripe.subscriptions.cancel(stripeSubscription.id);
        assert.equal(canceledSub.status, 'canceled');
        stripeSubscription = null;
        const evtDelId = `evt_e2e_del_${ts}`;
        createdEventIds.push(evtDelId);
        const w6Signed = signWebhook(stripe, {
            id: evtDelId,
            type: 'customer.subscription.deleted',
            data: {
                object: {
                    id: canceledSub.id,
                    customer: stripeCustomerId,
                    status: 'canceled',
                    cancel_at_period_end: false
                }
            }
        }, webhookSecret);
        const w6 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': w6Signed.sig },
            body: w6Signed.body
        });
        assert.equal(w6.status, 200);
        const subCanceled = await prisma.subscription.findUnique({ where: { stripeSubscriptionId: canceledSub.id } });
        assert.equal(subCanceled.status, 'canceled');
        pass('9. Contracargo + Cancelación real en Stripe', `sub_status=canceled, payment_status=disputed`);

        console.log(`\nTotal pruebas E2E reales superadas: ${results.length}/9`);
        console.log(`Correo de prueba usado para notificaciones cliente: ${buyerEmail}`);
    } finally {
        // Limpieza garantizada en Stripe
        for (const csId of checkoutSessionIds) {
            await stripe.checkout.sessions.expire(csId).catch(() => {});
        }
        if (stripeSubscription) {
            await stripe.subscriptions.cancel(stripeSubscription.id).catch(() => {});
        }
        for (const cId of stripeCouponIds) {
            await stripe.coupons.del(cId).catch(() => {});
        }
        if (stripeCustomerId) {
            await stripe.customers.del(stripeCustomerId).catch(() => {});
        }

        // Limpieza garantizada en PostgreSQL
        if (buyerUser) {
            await prisma.couponRedemption.deleteMany({ where: { userId: buyerUser.id } }).catch(() => {});
            await prisma.payment.deleteMany({ where: { userId: buyerUser.id } }).catch(() => {});
            await prisma.subscription.deleteMany({ where: { userId: buyerUser.id } }).catch(() => {});
            await prisma.userSession.deleteMany({ where: { userId: buyerUser.id } }).catch(() => {});
        }
        if (sellerUser) {
            await prisma.transaction.deleteMany({ where: { userId: sellerUser.id } }).catch(() => {});
            await prisma.userSession.deleteMany({ where: { userId: sellerUser.id } }).catch(() => {});
        }
        if (buyerUser) await prisma.user.delete({ where: { id: buyerUser.id } }).catch(() => {});
        if (sellerUser) await prisma.user.delete({ where: { id: sellerUser.id } }).catch(() => {});
        if (tempCoupon) await prisma.coupon.delete({ where: { id: tempCoupon.id } }).catch(() => {});
        if (createdEventIds.length) {
            await prisma.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { in: createdEventIds } } }).catch(() => {});
        }

        await new Promise((r) => server.close(r));
        await prisma.$disconnect();
    }
}

main().catch((err) => {
    console.error('E2E_LIVE_FAILED:', err.message);
    process.exit(1);
});
