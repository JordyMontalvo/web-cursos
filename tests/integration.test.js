const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const bcrypt = require('bcryptjs');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');
const Stripe = require('stripe');

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

// Configurar secretos de prueba en memoria para Stripe webhooks y evitar envío real de spam en tests
const TEST_WEBHOOK_SECRET = 'whsec_test_iatibet_' + crypto.randomBytes(12).toString('hex');
process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_dummy_for_webhook_verification';
process.env.ENABLE_EMAIL = 'false'; // No disparar emails reales a usuarios/ventas durante la suite

const app = require('../server');
const { prisma } = require('../lib/prisma');
const mailer = require('../lib/mailer');
const { generateSignedEmbedUrl, extractBunnyVideoInfo } = require('../lib/bunny');
const r2 = require('../lib/r2');

const TEST_EMAIL = `test_e2e_${Date.now()}@example.com`;
const TEST_PASSWORD = 'TestPassword_2026!';
const BUNNY_TEST_VID = 'ad57dddc-ed31-4555-a07a-9241dd915cd8';

let server;
let baseUrl;
let testUser;
let testAdmin;
let testEpisode;
let createdEventIds = [];
let createdOrderIds = [];
let stripeHelper;

function signStripeEvent(payloadObj) {
    const body = JSON.stringify(payloadObj);
    const sig = stripeHelper.webhooks.generateTestHeaderString({
        payload: body,
        secret: TEST_WEBHOOK_SECRET
    });
    return { body, sig };
}

before(async () => {
    stripeHelper = new Stripe(process.env.STRIPE_SECRET_KEY);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const passwordHash = await bcrypt.hash(TEST_PASSWORD, 10);
    testUser = await prisma.user.create({
        data: {
            name: 'Usuario E2E',
            email: TEST_EMAIL,
            passwordHash,
            role: 'user'
        }
    });

    const chapter = await prisma.chapter.findFirst();
    assert.ok(chapter, 'Debe existir al menos un capítulo migrado');
    testEpisode = await prisma.episode.create({
        data: {
            chapterId: chapter.id,
            title: 'Episodio Prueba Bunny',
            videoUrl: '',
            bunnyLibraryId: process.env.BUNNY_LIBRARY_ID || '848918',
            bunnyVideoId: BUNNY_TEST_VID,
            order: 999
        }
    });
});

after(async () => {
    if (testUser) {
        await prisma.payment.deleteMany({ where: { userId: testUser.id } });
        await prisma.subscription.deleteMany({ where: { userId: testUser.id } });
        await prisma.transaction.deleteMany({ where: { userId: testUser.id } });
        await prisma.userSession.deleteMany({ where: { userId: testUser.id } });
        await prisma.user.delete({ where: { id: testUser.id } }).catch(() => {});
    }
    if (testAdmin) {
        await prisma.userSession.deleteMany({ where: { userId: testAdmin.id } });
        await prisma.user.delete({ where: { id: testAdmin.id } }).catch(() => {});
    }
    if (testEpisode) {
        await prisma.episode.delete({ where: { id: testEpisode.id } }).catch(() => {});
    }
    if (createdEventIds.length) {
        await prisma.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { in: createdEventIds } } });
    }
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    await prisma.$disconnect();
});

describe('IATIBET Backend Integration Tests (PostgreSQL + Sessions + Bunny + Stripe + Mailer)', () => {
    test('GET /api/health confirms PostgreSQL connectivity', async () => {
        const res = await fetch(`${baseUrl}/api/health`);
        const data = await res.json();
        assert.equal(res.status, 200);
        assert.equal(data.status, 'ok');
        assert.equal(data.database, 'postgresql');
        assert.equal(data.maxConcurrentSessions, 3);
    });

    test('Migrated memberships link Stripe price IDs for Mensual, Anual & Trianual', async () => {
        const res = await fetch(`${baseUrl}/api/memberships`);
        const data = await res.json();
        assert.equal(res.status, 200);
        assert.equal(data.memberships.length, 3, 'Mensual, Anual y Trianual deben estar activos');
        const mensual = data.memberships.find((m) => m.planType === 'mensual');
        const anual = data.memberships.find((m) => m.planType === 'anual');
        const trianual = data.memberships.find((m) => m.planType === 'trianual');
        assert.ok(mensual && mensual.stripePriceId && mensual.price === 10);
        assert.ok(anual && anual.stripePriceId && anual.price === 100);
        assert.ok(trianual && trianual.stripePriceId && trianual.price === 180);
    });

    test('Strict 3 concurrent device session limit blocks 4th and allows revoking 1st', async () => {
        const tokens = [];
        for (let i = 1; i <= 3; i++) {
            const res = await fetch(`${baseUrl}/api/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'User-Agent': `Mozilla/5.0 Chrome/120.0 Device${i}` },
                body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD })
            });
            const data = await res.json();
            assert.equal(res.status, 200, `Login ${i} debe pasar`);
            assert.ok(data.token);
            tokens.push(data.token);
        }

        // 4to dispositivo debe bloquearse con 409
        const res4 = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Safari/17.0 iPhone' },
            body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD })
        });
        const data4 = await res4.json();
        assert.equal(res4.status, 409);
        assert.equal(data4.code, 'SESSION_LIMIT_REACHED');
        assert.equal(data4.activeSessions.length, 3);
        assert.ok(data4.sessionLimitToken);

        // Revocar la primera sesión e ingresar con el 4to dispositivo
        const sessionToRevoke = data4.activeSessions[0].id;
        const revRes = await fetch(`${baseUrl}/api/auth/sessions/revoke-and-login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Safari/17.0 iPhone' },
            body: JSON.stringify({ sessionLimitToken: data4.sessionLimitToken, sessionId: sessionToRevoke })
        });
        const revData = await revRes.json();
        assert.equal(revRes.status, 200);
        assert.ok(revData.token);

        // El token de la sesión 1 ahora debe ser rechazado con 401
        const oldCheck = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${tokens[0]}` }
        });
        const oldData = await oldCheck.json();
        assert.equal(oldCheck.status, 401);
        assert.equal(oldData.code, 'SESSION_REVOKED');

        // La sesión del 4to dispositivo sí funciona
        const newCheck = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${revData.token}` }
        });
        assert.equal(newCheck.status, 200);
        global.__testActiveToken = revData.token;
    });

    test('Bunny Stream playback requires auth & active membership, then returns signed URL', async () => {
        // Helper extraction
        assert.deepEqual(extractBunnyVideoInfo(BUNNY_TEST_VID), { libraryId: '848918', videoId: BUNNY_TEST_VID });
        assert.deepEqual(
            extractBunnyVideoInfo(`https://iframe.mediadelivery.net/embed/848918/${BUNNY_TEST_VID}`),
            { libraryId: '848918', videoId: BUNNY_TEST_VID }
        );

        // Sin auth -> 401
        const rNoAuth = await fetch(`${baseUrl}/api/episodes/${testEpisode.id}/play`);
        assert.equal(rNoAuth.status, 401);

        // Sin membresía -> 403
        const rNoMem = await fetch(`${baseUrl}/api/episodes/${testEpisode.id}/play`, {
            headers: { Authorization: `Bearer ${global.__testActiveToken}` }
        });
        const dNoMem = await rNoMem.json();
        assert.equal(rNoMem.status, 403);
        assert.equal(dNoMem.code, 'MEMBERSHIP_REQUIRED');

        // Activar membresía temporalmente al usuario de prueba y validar firma
        const mem = await prisma.membership.findFirst({ where: { planType: 'mensual' } });
        await prisma.user.update({
            where: { id: testUser.id },
            data: {
                activeMembershipId: mem.id,
                membershipPlan: mem.name,
                membershipExpiresAt: new Date(Date.now() + 86400000)
            }
        });

        const rOk = await fetch(`${baseUrl}/api/episodes/${testEpisode.id}/play`, {
            headers: { Authorization: `Bearer ${global.__testActiveToken}` }
        });
        const dOk = await rOk.json();
        assert.equal(rOk.status, 200);
        assert.equal(dOk.provider, 'bunny');
        assert.match(dOk.embedUrl, new RegExp(`iframe\\.mediadelivery\\.net/embed/848918/${BUNNY_TEST_VID}\\?token=[0-9a-f]{64}&expires=\\d+`));

        // Revertir membresía para probar activación vía webhook Stripe
        await prisma.user.update({
            where: { id: testUser.id },
            data: { activeMembershipId: null, membershipPlan: null, membershipExpiresAt: null }
        });
    });

    test('Stripe webhook rejects invalid signature and processes full lifecycle idempotently', async () => {
        // 1. Firma inválida -> 400
        const badRes = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=invalid' },
            body: JSON.stringify({ id: 'evt_bad', type: 'ping' })
        });
        assert.equal(badRes.status, 400);

        const mem = await prisma.membership.findFirst({ where: { planType: 'mensual' } });
        const cusId = `cus_test_${Date.now()}`;
        const subId = `sub_test_${Date.now()}`;
        const piId = `pi_test_${Date.now()}`;
        const chId = `ch_test_${Date.now()}`;
        const csId = `cs_test_${Date.now()}`;
        const evtCheckoutId = `evt_cs_${Date.now()}`;
        createdEventIds.push(evtCheckoutId);
        createdOrderIds.push(csId);

        // 2. checkout.session.completed -> activa membresía + crea subscription + payment
        const checkoutEvent = {
            id: evtCheckoutId,
            type: 'checkout.session.completed',
            data: {
                object: {
                    id: csId,
                    customer: cusId,
                    subscription: subId,
                    payment_intent: piId,
                    amount_total: 1000,
                    currency: 'usd',
                    metadata: { userId: testUser.id, membershipId: mem.id, planName: mem.name }
                }
            }
        };
        const signed1 = signStripeEvent(checkoutEvent);
        const w1 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed1.sig },
            body: signed1.body
        });
        const w1Data = await w1.json();
        assert.equal(w1.status, 200);
        assert.equal(w1Data.duplicate, false);

        const afterCheckoutUser = await prisma.user.findUnique({ where: { id: testUser.id } });
        assert.equal(afterCheckoutUser.stripeCustomerId, cusId);
        assert.equal(afterCheckoutUser.membershipAutoRenew, true);
        assert.ok(afterCheckoutUser.membershipExpiresAt > new Date());

        // 3. Reenviar mismo event.id -> idempotencia (duplicate: true)
        const w1Dup = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed1.sig },
            body: signed1.body
        });
        const w1DupData = await w1Dup.json();
        assert.equal(w1Dup.status, 200);
        assert.equal(w1DupData.duplicate, true);
        assert.equal(await prisma.payment.count({ where: { orderId: csId } }), 1);

        // 4. invoice.paid (renovación)
        const evtRenewId = `evt_inv_paid_${Date.now()}`;
        const invId = `in_test_${Date.now()}`;
        createdEventIds.push(evtRenewId);
        const nextPeriodEnd = Math.floor(Date.now() / 1000) + 60 * 86400;
        const signed2 = signStripeEvent({
            id: evtRenewId,
            type: 'invoice.paid',
            data: {
                object: {
                    id: invId,
                    billing_reason: 'subscription_cycle',
                    customer: cusId,
                    subscription: subId,
                    amount_paid: 1000,
                    currency: 'usd',
                    lines: { data: [{ period: { end: nextPeriodEnd } }] }
                }
            }
        });
        const w2 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed2.sig },
            body: signed2.body
        });
        assert.equal(w2.status, 200);
        const renewalPay = await prisma.payment.findUnique({ where: { orderId: invId } });
        assert.ok(renewalPay && renewalPay.kind === 'renewal' && renewalPay.status === 'paid');

        // 5. invoice.payment_failed
        const evtFailId = `evt_inv_fail_${Date.now()}`;
        createdEventIds.push(evtFailId);
        const signed3 = signStripeEvent({
            id: evtFailId,
            type: 'invoice.payment_failed',
            data: {
                object: {
                    id: `in_fail_${Date.now()}`,
                    billing_reason: 'subscription_cycle',
                    customer: cusId,
                    subscription: subId,
                    amount_due: 1000,
                    currency: 'usd'
                }
            }
        });
        const w3 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed3.sig },
            body: signed3.body
        });
        assert.equal(w3.status, 200);
        const subPastDue = await prisma.subscription.findUnique({ where: { stripeSubscriptionId: subId } });
        assert.equal(subPastDue.status, 'past_due');

        // 6. charge.refunded -> marca refunded y revoca membresía
        const evtRefundId = `evt_ref_${Date.now()}`;
        createdEventIds.push(evtRefundId);
        const signed4 = signStripeEvent({
            id: evtRefundId,
            type: 'charge.refunded',
            data: {
                object: {
                    id: chId,
                    payment_intent: piId,
                    amount: 1000,
                    amount_refunded: 1000,
                    currency: 'usd'
                }
            }
        });
        const w4 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed4.sig },
            body: signed4.body
        });
        assert.equal(w4.status, 200);
        const refundedPay = await prisma.payment.findUnique({ where: { orderId: csId } });
        assert.equal(refundedPay.status, 'refunded');
        const userAfterRefund = await prisma.user.findUnique({ where: { id: testUser.id } });
        assert.equal(userAfterRefund.membershipAutoRenew, false);
        assert.ok(userAfterRefund.membershipExpiresAt <= new Date());

        // 7. charge.dispute.created -> marca disputed
        const evtDispId = `evt_disp_${Date.now()}`;
        createdEventIds.push(evtDispId);
        const signed5 = signStripeEvent({
            id: evtDispId,
            type: 'charge.dispute.created',
            data: {
                object: {
                    id: `dp_test_${Date.now()}`,
                    payment_intent: piId,
                    charge: chId,
                    amount: 1000,
                    currency: 'usd',
                    reason: 'fraudulent'
                }
            }
        });
        const w5 = await fetch(`${baseUrl}/api/stripe/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed5.sig },
            body: signed5.body
        });
        assert.equal(w5.status, 200);
        const disputedPay = await prisma.payment.findUnique({ where: { orderId: csId } });
        assert.equal(disputedPay.status, 'disputed');
    });

    test('Mailer templates never expose plaintext passwords and target ventas@iatibet.com', () => {
        const welcome = mailer.buildWelcomeEmailContent({
            email: 'cliente@example.com',
            name: 'Ana',
            planName: 'Plan MENSUAL',
            setupPasswordUrl: 'https://series.iatibet.com/reset-password.html?token=abc&mode=welcome'
        });
        assert.ok(welcome.html.includes('reset-password.html?token=abc&amp;mode=welcome'));
        assert.ok(!/contrase[ñn]a:\s*[^<]/i.test(welcome.html));

        const renewal = mailer.buildRenewalEmailContent({
            name: 'Ana',
            planName: 'Plan MENSUAL',
            expiresAt: new Date(Date.now() + 30 * 86400000),
            amountFormatted: '$10.00 USD'
        });
        assert.ok(renewal.html.includes('Plan MENSUAL'));
        assert.ok(!renewal.html.includes('token='));

        const cfg = mailer.getEmailConfig();
        assert.equal(cfg.salesAlertEmail, 'ventas@iatibet.com');

        const signed = generateSignedEmbedUrl(BUNNY_TEST_VID, { libraryId: '848918', ttlSeconds: 300 });
        assert.ok(signed.embedUrl.includes(BUNNY_TEST_VID));
    });

    test('Cloudflare R2 normalizes keys/presigned URLs to r2:// in DB and resolves fresh presigned URLs on GET', async () => {
        const key1 = 'carteleras-privada-t01/t1-ep01-c01.jpeg';
        const key2 = 'carteleras-privada-t01/t1-ep01-c02.jpeg';
        assert.equal(r2.normalizeStoredImageRef(key1), `r2://${key1}`);

        const presigned1 = await r2.getPresignedReadUrl(key1, { ttlSeconds: 300 });
        assert.equal(r2.normalizeStoredImageRef(presigned1.url), `r2://${key1}`);
        assert.equal(r2.normalizeStoredImageRef('/images/default-course.jpg'), '/images/default-course.jpg');

        // Crear banner temporal con referencia R2 y verificar resolución en GET /api/banners
        const tempBanner = await prisma.banner.create({
            data: {
                title: 'Banner R2 Test',
                imageUrl: `r2://${key2}`,
                order: 999,
                isActive: true
            }
        });
        try {
            const res = await fetch(`${baseUrl}/api/banners`);
            const data = await res.json();
            assert.equal(res.status, 200);
            const found = data.banners.find((b) => b.id === tempBanner.id);
            assert.ok(found, 'Banner temporal debe aparecer en GET /api/banners');
            assert.ok(found.imageUrl.includes(key2));
            assert.ok(found.imageUrl.includes('X-Amz-Signature='), 'Debe devolver una Presigned URL');
        } finally {
            await prisma.banner.delete({ where: { id: tempBanner.id } }).catch(() => {});
        }
    });

    test('Legacy MongoDB ObjectId JWT without jti is rejected with 401 SESSION_EXPIRED (never 500)', async () => {
        const legacyToken = jwt.sign(
            { id: '6a7261394174148b0af14a2d', role: 'admin' },
            process.env.JWT_SECRET,
            { expiresIn: '1h' }
        );

        for (const endpoint of ['/api/auth/check-access', '/api/auth/me']) {
            const res = await fetch(`${baseUrl}${endpoint}`, {
                headers: { Authorization: `Bearer ${legacyToken}` }
            });
            const data = await res.json();
            assert.equal(res.status, 401, `${endpoint} debe responder 401 con JWT legado`);
            assert.equal(data.code, 'SESSION_EXPIRED');
        }
    });

    test('Course progress sync and check-access return hasMembership and progress', async () => {
        assert.ok(global.__testActiveToken, 'Debe existir un token activo de pruebas previas');
        const saveRes = await fetch(`${baseUrl}/api/auth/progress`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${global.__testActiveToken}`
            },
            body: JSON.stringify({
                courseId: 'test-course',
                progressData: { ep_0: true, lastEpisode: 0 }
            })
        });
        const saveData = await saveRes.json();
        assert.equal(saveRes.status, 200);
        assert.equal(saveData.success, true);
        assert.equal(saveData.progress['test-course'].ep_0, true);

        const getRes = await fetch(`${baseUrl}/api/auth/progress`, {
            headers: { Authorization: `Bearer ${global.__testActiveToken}` }
        });
        const getData = await getRes.json();
        assert.equal(getRes.status, 200);
        assert.equal(getData.progress['test-course'].ep_0, true);

        const accRes = await fetch(`${baseUrl}/api/auth/check-access`, {
            headers: { Authorization: `Bearer ${global.__testActiveToken}` }
        });
        const accData = await accRes.json();
        assert.equal(accRes.status, 200);
        assert.equal(typeof accData.hasMembership, 'boolean');
        assert.equal(typeof accData.hasAccess, 'boolean');
        assert.equal(accData.progress['test-course'].ep_0, true);
    });

    test('Admin user update and commissions endpoints work properly', async () => {
        const adminEmail = `test_admin_${Date.now()}@example.com`;
        const adminPass = 'AdminPass_2026!';
        const adminHash = await bcrypt.hash(adminPass, 10);
        testAdmin = await prisma.user.create({
            data: {
                name: 'Admin E2E',
                email: adminEmail,
                passwordHash: adminHash,
                role: 'admin'
            }
        });

        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: adminEmail, password: adminPass })
        });
        const loginData = await loginRes.json();
        assert.equal(loginRes.status, 200);
        const adminAuth = { Authorization: `Bearer ${loginData.token}`, 'Content-Type': 'application/json' };

        const updRes = await fetch(`${baseUrl}/api/admin/users/${testUser.id}`, {
            method: 'PUT',
            headers: adminAuth,
            body: JSON.stringify({ name: 'Usuario E2E Actualizado', country: 'Perú' })
        });
        const updData = await updRes.json();
        assert.equal(updRes.status, 200);
        assert.equal(updData.success, true);
        assert.equal(updData.user.name, 'Usuario E2E Actualizado');
        assert.equal(updData.user.country, 'Perú');

        const txRes = await fetch(`${baseUrl}/api/admin-users/transactions`, { headers: adminAuth });
        const txData = await txRes.json();
        assert.equal(txRes.status, 200);
        assert.equal(txData.success, true);
        assert.ok(Array.isArray(txData.transactions));

        const wdRes = await fetch(`${baseUrl}/api/admin-users/withdrawals`, { headers: adminAuth });
        const wdData = await wdRes.json();
        assert.equal(wdRes.status, 200);
        assert.equal(wdData.success, true);
        assert.ok(Array.isArray(wdData.withdrawals));
    });

    test('Webhook alias /api/webhooks/stripe handles checkout.session.expired, coupon alert & /pago-exitoso', async () => {
        const evtExpiredId = `evt_exp_${Date.now()}`;
        createdEventIds.push(evtExpiredId);
        const recoveryUrl = 'https://checkout.stripe.com/c/pay/recovery_test_123';
        const signed = signStripeEvent({
            id: evtExpiredId,
            type: 'checkout.session.expired',
            data: {
                object: {
                    id: `cs_exp_${Date.now()}`,
                    customer_details: { email: TEST_EMAIL, name: 'Usuario E2E' },
                    metadata: { userId: testUser.id, planName: 'Plan TRIANUAL' },
                    after_expiration: { recovery: { url: recoveryUrl } }
                }
            }
        });

        const r1 = await fetch(`${baseUrl}/api/webhooks/stripe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed.sig },
            body: signed.body
        });
        const d1 = await r1.json();
        assert.equal(r1.status, 200);
        assert.equal(d1.received, true);
        assert.equal(d1.duplicate, false);
        assert.equal(d1.handled, true);

        const r2 = await fetch(`${baseUrl}/api/webhooks/stripe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'stripe-signature': signed.sig },
            body: signed.body
        });
        const d2 = await r2.json();
        assert.equal(r2.status, 200);
        assert.equal(d2.duplicate, true);

        const cartMail = mailer.buildAbandonedCartEmailContent({
            name: 'Ana',
            planName: 'Plan TRIANUAL',
            recoveryUrl
        });
        assert.ok(cartMail.html.includes(recoveryUrl));

        const couponAlert = mailer.buildSalesAlertContent({
            eventType: 'new_subscription',
            customerEmail: 'ana@example.com',
            customerName: 'Ana',
            planName: 'Plan TRIANUAL',
            amountFormatted: '$162.00 USD',
            status: 'paid',
            stripeId: 'cs_123',
            couponCode: 'PROMO10',
            discountFormatted: '$18.00 USD'
        });
        assert.ok(couponAlert.html.includes('PROMO10'));
        assert.ok(couponAlert.html.includes('$18.00 USD'));

        const pagoRes = await fetch(`${baseUrl}/pago-exitoso`);
        assert.equal(pagoRes.status, 200);
    });
});
