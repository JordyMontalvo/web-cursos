const crypto = require('crypto');
const Stripe = require('stripe');
const { prisma } = require('./prisma');
const logger = require('./logger');
const mailer = require('./mailer');
const { purchaseAttribution } = require('./salesAccounts');
const { normalizeCouponCode, evaluateCoupon } = require('./coupons');

let cachedClient = null;
let cachedKey = null;

function getStripeClient() {
    const key = (process.env.STRIPE_SECRET_KEY || '').trim();
    if (!key) {
        const err = new Error('STRIPE_SECRET_KEY no está configurado en el servidor.');
        err.status = 503;
        throw err;
    }
    if (!cachedClient || cachedKey !== key) {
        cachedClient = new Stripe(key);
        cachedKey = key;
    }
    return cachedClient;
}

function getAppUrl(fallbackOrigin) {
    return (process.env.APP_URL || fallbackOrigin || 'https://series.iatibet.com').replace(/\/$/, '');
}

function formatAmount(amountCents, currency = 'USD') {
    const sym = String(currency).toUpperCase() === 'USD' ? '$' : 'S/';
    const val = (Number(amountCents || 0) / 100).toFixed(2);
    return `${sym}${val} ${String(currency).toUpperCase()}`;
}

async function ensureStripeCustomer(user) {
    if (user.stripeCustomerId) return user.stripeCustomerId;
    const stripe = getStripeClient();
    const customer = await stripe.customers.create({
        email: user.email,
        name: `${user.name || ''} ${user.lastName || ''}`.trim() || user.email,
        metadata: { userId: user.id }
    });
    await prisma.user.update({
        where: { id: user.id },
        data: { stripeCustomerId: customer.id }
    });
    return customer.id;
}

async function createCheckoutSession({ user, membership, couponCode = '', originUrl = '' }) {
    const stripe = getStripeClient();
    if (!membership || !membership.isActive) {
        const err = new Error('El plan de membresía seleccionado no está disponible.');
        err.status = 400;
        throw err;
    }
    if (!membership.stripePriceId) {
        const err = new Error('Este plan aún no tiene un Price ID de Stripe configurado.');
        err.status = 400;
        throw err;
    }

    const cleanCode = normalizeCouponCode(couponCode);
    let localCoupon = null;
    if (cleanCode) {
        const result = await evaluateCoupon({ code: cleanCode, membership, userId: user.id });
        if (!result.ok) {
            const err = new Error(result.message);
            err.status = result.status;
            throw err;
        }
        localCoupon = result.coupon;
    }

    const customerId = await ensureStripeCustomer(user);
    const baseUrl = getAppUrl(originUrl);

    const params = {
        mode: 'subscription',
        customer: customerId,
        line_items: [{ price: membership.stripePriceId, quantity: 1 }],
        success_url: `${baseUrl}/pago-exitoso?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: (process.env.STRIPE_CANCEL_URL || 'https://iatibet.com/#membresias').trim(),
        metadata: {
            userId: user.id,
            membershipId: membership.id,
            planName: membership.name,
            couponCode: cleanCode
        },
        subscription_data: {
            metadata: {
                userId: user.id,
                membershipId: membership.id,
                planName: membership.name
            }
        }
    };

    // Cupón local válido: se crea un cupón puntual en Stripe y se pasa en `discounts`
    // (Stripe no permite usar `discounts` y `allow_promotion_codes` en la misma sesión).
    let appliedDiscount = false;
    if (localCoupon) {
        const couponParams = { duration: 'once', name: localCoupon.code };
        if (localCoupon.type === 'percent') {
            couponParams.percent_off = Math.max(1, Math.min(100, Number(localCoupon.value)));
        } else {
            couponParams.amount_off = Math.round(Number(localCoupon.value) * 100);
            couponParams.currency = String(localCoupon.currency || membership.currency || 'usd').toLowerCase();
        }
        const stripeCoupon = await stripe.coupons.create(couponParams);
        params.discounts = [{ coupon: stripeCoupon.id }];
        appliedDiscount = true;
    }

    if (!appliedDiscount) {
        params.allow_promotion_codes = true;
        params.after_expiration = {
            recovery: {
                enabled: true,
                allow_promotion_codes: true
            }
        };
    } else {
        params.after_expiration = {
            recovery: {
                enabled: true
            }
        };
    }

    const session = await stripe.checkout.sessions.create(params);
    return { sessionId: session.id, url: session.url };
}

async function createBillingPortalSession({ user, returnUrl = '' }) {
    const stripe = getStripeClient();
    if (!user.stripeCustomerId) {
        const err = new Error('No tienes una suscripción activa gestionada con Stripe.');
        err.status = 400;
        throw err;
    }
    const baseUrl = getAppUrl(returnUrl);
    const portalParams = {
        customer: user.stripeCustomerId,
        return_url: `${baseUrl}/perfil`
    };
    const configId = (process.env.STRIPE_PORTAL_CONFIGURATION_ID || '').trim();
    if (configId) portalParams.configuration = configId;
    const portal = await stripe.billingPortal.sessions.create(portalParams);
    return { url: portal.url };
}

async function issueWelcomePasswordToken(userId) {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await prisma.user.update({
        where: { id: userId },
        data: { resetPasswordToken: rawToken, resetPasswordExpires: expires }
    });
    return `${getAppUrl()}/reset-password.html?token=${rawToken}&mode=welcome`;
}

// Comisión del director por las ventas y renovaciones de su equipo de vendedores
const TEAM_COMMISSION_PCT = 5;

async function creditTeamCommission(tx, { seller, user, membership, amountCents, orderId, kind }) {
    if (seller.role !== 'vendedor' || !seller.referredById) return;
    const director = await tx.user.findUnique({ where: { id: seller.referredById }, select: { id: true, role: true } });
    const amount = Math.round(amountCents * TEAM_COMMISSION_PCT / 100) / 100;
    if (director?.role !== 'director' || amount <= 0) return;

    await tx.transaction.create({
        data: {
            userId: director.id,
            type: 'commission',
            amount,
            status: 'completed',
            description: `Comisión de equipo ${TEAM_COMMISSION_PCT}% (${kind === 'renewal' ? 'Renovación' : 'Suscripción'} ${membership.name})`,
            orderId: orderId || '',
            sourceUserId: user.id,
            membershipId: membership.id
        }
    });
    await tx.user.update({ where: { id: director.id }, data: { sellerBalance: { increment: amount } } });
}

async function creditSellerCommission(tx, { user, membership, amountCents, orderId, kind }) {
    const attr = await purchaseAttribution(user);
    if (!attr.salesOwnerId || !membership) return attr;
    const owner = await tx.user.findUnique({ where: { id: attr.salesOwnerId } });
    if (!owner || !['vendedor', 'director'].includes(owner.role)) return attr;

    await creditTeamCommission(tx, { seller: owner, user, membership, amountCents, orderId, kind });

    const pct = Number(membership.sellerCommission || 0) > 0
        ? Number(membership.sellerCommission)
        : Number(owner.sellerCommission || 0);
    if (pct <= 0 || amountCents <= 0) return attr;

    const commissionAmount = Math.round(((amountCents / 100) * pct / 100) * 100) / 100;
    if (commissionAmount <= 0) return attr;

    await tx.transaction.create({
        data: {
            userId: owner.id,
            type: 'commission',
            amount: commissionAmount,
            status: 'completed',
            description: `Comisión ${pct}% (${kind === 'renewal' ? 'Renovación' : 'Suscripción'} ${membership.name})`,
            orderId: orderId || '',
            sourceUserId: user.id,
            membershipId: membership.id
        }
    });

    await tx.user.update({
        where: { id: owner.id },
        data: { sellerBalance: { increment: commissionAmount } }
    });

    return attr;
}

async function findMembershipByPriceOrId({ membershipId, stripePriceId }) {
    if (membershipId) {
        const byId = await prisma.membership.findUnique({ where: { id: membershipId } }).catch(() => null);
        if (byId) return byId;
    }
    if (stripePriceId) {
        return prisma.membership.findUnique({ where: { stripePriceId } });
    }
    return null;
}

async function processStripeEvent(event) {
    const type = event.type;
    const obj = event.data && event.data.object ? event.data.object : {};

    // 1. Nueva suscripción completada vía Checkout
    if (type === 'checkout.session.completed') {
        const metadata = obj.metadata || {};
        const userId = metadata.userId;
        const stripeCustomerId = typeof obj.customer === 'string' ? obj.customer : (obj.customer && obj.customer.id) || null;
        const stripeSubId = typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription && obj.subscription.id) || null;
        const amountCents = Number(obj.amount_total || 0);
        const currency = String(obj.currency || 'usd').toUpperCase();
        const paymentIntentId = typeof obj.payment_intent === 'string' ? obj.payment_intent : null;

        let user = userId ? await prisma.user.findUnique({ where: { id: userId } }).catch(() => null) : null;
        if (!user && stripeCustomerId) {
            user = await prisma.user.findUnique({ where: { stripeCustomerId } });
        }
        if (!user && obj.customer_details && obj.customer_details.email) {
            user = await prisma.user.findUnique({ where: { email: obj.customer_details.email.toLowerCase() } });
        }
        if (!user) {
            logger.warn('stripe_checkout_user_not_found', { eventId: event.id });
            return { handled: false, reason: 'user_not_found' };
        }

        const membership = await findMembershipByPriceOrId({
            membershipId: metadata.membershipId,
            stripePriceId: metadata.stripePriceId
        });

        const durationDays = membership ? Number(membership.durationDays || 30) : 30;
        const now = new Date();
        const expiresAt = obj.current_period_end
            ? new Date(Number(obj.current_period_end) * 1000)
            : new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);

        const orderId = obj.id || `stripe_cs_${event.id}`;

        await prisma.$transaction(async (tx) => {
            let subRec = null;
            if (stripeSubId) {
                subRec = await tx.subscription.upsert({
                    where: { stripeSubscriptionId: stripeSubId },
                    update: {
                        userId: user.id,
                        membershipId: membership ? membership.id : null,
                        stripeCustomerId,
                        status: 'active',
                        currentPeriodStart: now,
                        currentPeriodEnd: expiresAt,
                        cancelAtPeriodEnd: false,
                        canceledAt: null
                    },
                    create: {
                        userId: user.id,
                        membershipId: membership ? membership.id : null,
                        provider: 'stripe',
                        stripeSubscriptionId: stripeSubId,
                        stripeCustomerId,
                        status: 'active',
                        currentPeriodStart: now,
                        currentPeriodEnd: expiresAt
                    }
                });
            }

            await tx.user.update({
                where: { id: user.id },
                data: {
                    stripeCustomerId: stripeCustomerId || user.stripeCustomerId,
                    activeMembershipId: membership ? membership.id : user.activeMembershipId,
                    membershipPlan: membership ? membership.name : (metadata.planName || user.membershipPlan),
                    membershipExpiresAt: expiresAt,
                    membershipAutoRenew: true,
                    membershipCanceledAt: null,
                    membershipCancelReason: ''
                }
            });

            const attr = await creditSellerCommission(tx, {
                user,
                membership,
                amountCents,
                orderId,
                kind: 'checkout'
            });

            await tx.payment.upsert({
                where: { orderId },
                update: { status: 'paid', amountCents, currency },
                create: {
                    orderId,
                    userId: user.id,
                    membershipId: membership ? membership.id : null,
                    subscriptionId: subRec ? subRec.id : null,
                    provider: 'stripe',
                    kind: 'checkout',
                    status: 'paid',
                    amountCents,
                    currency,
                    stripePaymentIntentId: paymentIntentId,
                    stripeInvoiceId: typeof obj.invoice === 'string' ? obj.invoice : null,
                    salesOwnerId: attr.salesOwnerId,
                    salesOwnerRole: attr.salesOwnerRole,
                    teamDirectorId: attr.teamDirectorId,
                    raw: event
                }
            });

            if (metadata.couponCode && membership) {
                const coupon = await tx.coupon.findUnique({ where: { code: String(metadata.couponCode).toUpperCase() } });
                if (coupon) {
                    const already = await tx.couponRedemption.findUnique({ where: { orderId } });
                    if (!already) {
                        await tx.couponRedemption.create({
                            data: {
                                couponId: coupon.id,
                                userId: user.id,
                                membershipId: membership.id,
                                orderId
                            }
                        });
                        await tx.coupon.update({
                            where: { id: coupon.id },
                            data: { redeemedCount: { increment: 1 } }
                        });
                    }
                }
            }
        });

        // Enviar correo de bienvenida con enlace seguro (sin contraseña en texto plano) y alerta a ventas@iatibet.com
        const setupPasswordUrl = await issueWelcomePasswordToken(user.id);
        await mailer.sendWelcomeEmail({
            email: user.email,
            name: user.name,
            planName: membership ? membership.name : (metadata.planName || 'Membresía IATIBET'),
            setupPasswordUrl
        }).catch((err) => logger.error('stripe_welcome_email_failed', { error: err.message }));

        const discountCents = Number((obj.total_details && obj.total_details.amount_discount) || 0);
        await mailer.sendSalesAlertEmail({
            eventType: 'new_subscription',
            customerEmail: user.email,
            customerName: `${user.name} ${user.lastName || ''}`.trim(),
            planName: membership ? membership.name : (metadata.planName || 'Membresía'),
            amountFormatted: formatAmount(amountCents, currency),
            status: 'paid',
            stripeId: obj.id || event.id,
            couponCode: metadata.couponCode || '',
            discountFormatted: discountCents > 0 ? formatAmount(discountCents, currency) : ''
        }).catch((err) => logger.error('stripe_sales_alert_failed', { error: err.message }));

        return { handled: true };
    }

    // 1b. Sesión de Checkout expirada -> recuperación de carrito abandonado
    if (type === 'checkout.session.expired') {
        const metadata = obj.metadata || {};
        const userId = metadata.userId;
        const stripeCustomerId = typeof obj.customer === 'string' ? obj.customer : (obj.customer && obj.customer.id) || null;

        let user = userId ? await prisma.user.findUnique({ where: { id: userId } }).catch(() => null) : null;
        if (!user && stripeCustomerId) {
            user = await prisma.user.findUnique({ where: { stripeCustomerId } });
        }
        if (!user && obj.customer_details && obj.customer_details.email) {
            user = await prisma.user.findUnique({ where: { email: String(obj.customer_details.email).toLowerCase() } });
        }

        const customerEmail = (user && user.email) || (obj.customer_details && obj.customer_details.email) || '';
        const customerName = (user && user.name) || (obj.customer_details && obj.customer_details.name) || '';
        const planName = metadata.planName || 'Membresía IATIBET';
        const recoveryUrl = (obj.after_expiration && obj.after_expiration.recovery && obj.after_expiration.recovery.url)
            || `${getAppUrl()}/membresia`;

        if (customerEmail) {
            await mailer.sendAbandonedCartEmail({
                email: customerEmail,
                name: customerName,
                planName,
                recoveryUrl
            }).catch((err) => logger.error('stripe_abandoned_cart_email_failed', { error: err.message }));
        }

        logger.info('stripe_checkout_expired_recovery', {
            eventId: event.id,
            hasRecoveryUrl: Boolean(obj.after_expiration && obj.after_expiration.recovery && obj.after_expiration.recovery.url)
        });
        return { handled: true };
    }

    // 2. Renovación automática exitosa (invoice.paid)
    if (type === 'invoice.paid') {
        if (obj.billing_reason === 'subscription_create') {
            return { handled: true, note: 'initial_invoice_handled_by_checkout' };
        }
        const stripeCustomerId = typeof obj.customer === 'string' ? obj.customer : null;
        const stripeSubId = typeof obj.subscription === 'string' ? obj.subscription : null;
        const amountCents = Number(obj.amount_paid || 0);
        const currency = String(obj.currency || 'usd').toUpperCase();
        const orderId = obj.id || `stripe_inv_${event.id}`;

        let user = stripeCustomerId
            ? await prisma.user.findUnique({ where: { stripeCustomerId } })
            : null;
        if (!user && obj.customer_email) {
            user = await prisma.user.findUnique({ where: { email: String(obj.customer_email).toLowerCase() } });
        }
        if (!user) return { handled: false, reason: 'user_not_found' };

        const subRec = stripeSubId
            ? await prisma.subscription.findUnique({ where: { stripeSubscriptionId: stripeSubId }, include: { membership: true } })
            : null;
        const membership = (subRec && subRec.membership) || (user.activeMembershipId
            ? await prisma.membership.findUnique({ where: { id: user.activeMembershipId } })
            : null);

        const linePeriodEnd = obj.lines && obj.lines.data && obj.lines.data[0] && obj.lines.data[0].period
            ? obj.lines.data[0].period.end
            : null;
        const durationDays = membership ? Number(membership.durationDays || 30) : 30;
        const newExpiresAt = linePeriodEnd
            ? new Date(Number(linePeriodEnd) * 1000)
            : new Date(Math.max(Date.now(), user.membershipExpiresAt ? new Date(user.membershipExpiresAt).getTime() : 0) + durationDays * 24 * 60 * 60 * 1000);

        await prisma.$transaction(async (tx) => {
            if (subRec) {
                await tx.subscription.update({
                    where: { id: subRec.id },
                    data: { status: 'active', currentPeriodEnd: newExpiresAt }
                });
            }
            await tx.user.update({
                where: { id: user.id },
                data: {
                    membershipExpiresAt: newExpiresAt,
                    membershipAutoRenew: true
                }
            });
            const attr = await creditSellerCommission(tx, {
                user,
                membership,
                amountCents,
                orderId,
                kind: 'renewal'
            });
            await tx.payment.upsert({
                where: { orderId },
                update: { status: 'paid', amountCents, currency },
                create: {
                    orderId,
                    userId: user.id,
                    membershipId: membership ? membership.id : null,
                    subscriptionId: subRec ? subRec.id : null,
                    provider: 'stripe',
                    kind: 'renewal',
                    status: 'paid',
                    amountCents,
                    currency,
                    stripePaymentIntentId: typeof obj.payment_intent === 'string' ? obj.payment_intent : null,
                    stripeInvoiceId: obj.id || null,
                    stripeChargeId: typeof obj.charge === 'string' ? obj.charge : null,
                    salesOwnerId: attr.salesOwnerId,
                    salesOwnerRole: attr.salesOwnerRole,
                    teamDirectorId: attr.teamDirectorId,
                    raw: event
                }
            });
        });

        await mailer.sendRenewalConfirmationEmail({
            email: user.email,
            name: user.name,
            planName: membership ? membership.name : (user.membershipPlan || 'Membresía'),
            expiresAt: newExpiresAt,
            amountFormatted: formatAmount(amountCents, currency)
        }).catch((err) => logger.error('stripe_renewal_email_failed', { error: err.message }));

        await mailer.sendSalesAlertEmail({
            eventType: 'renewal',
            customerEmail: user.email,
            customerName: `${user.name} ${user.lastName || ''}`.trim(),
            planName: membership ? membership.name : (user.membershipPlan || 'Membresía'),
            amountFormatted: formatAmount(amountCents, currency),
            status: 'paid',
            stripeId: obj.id || event.id
        }).catch((err) => logger.error('stripe_sales_alert_failed', { error: err.message }));

        return { handled: true };
    }

    // 3. Pago o renovación fallida
    if (type === 'invoice.payment_failed') {
        const stripeCustomerId = typeof obj.customer === 'string' ? obj.customer : null;
        const stripeSubId = typeof obj.subscription === 'string' ? obj.subscription : null;
        const amountCents = Number(obj.amount_due || 0);
        const currency = String(obj.currency || 'usd').toUpperCase();
        const orderId = obj.id ? `fail_${obj.id}_${event.id.slice(-6)}` : `stripe_fail_${event.id}`;

        let user = stripeCustomerId
            ? await prisma.user.findUnique({ where: { stripeCustomerId } })
            : null;
        if (!user && obj.customer_email) {
            user = await prisma.user.findUnique({ where: { email: String(obj.customer_email).toLowerCase() } });
        }

        if (stripeSubId) {
            await prisma.subscription.updateMany({
                where: { stripeSubscriptionId: stripeSubId },
                data: { status: 'past_due' }
            });
        }

        if (user) {
            const subRec = stripeSubId
                ? await prisma.subscription.findUnique({ where: { stripeSubscriptionId: stripeSubId } })
                : null;
            await prisma.payment.upsert({
                where: { orderId },
                update: { status: 'failed' },
                create: {
                    orderId,
                    userId: user.id,
                    membershipId: subRec ? subRec.membershipId : user.activeMembershipId,
                    subscriptionId: subRec ? subRec.id : null,
                    provider: 'stripe',
                    kind: obj.billing_reason === 'subscription_cycle' ? 'renewal' : 'checkout',
                    status: 'failed',
                    amountCents,
                    currency,
                    stripeInvoiceId: obj.id || null,
                    raw: event
                }
            });
        }

        if (user && user.email) {
            await mailer.sendPaymentFailedCustomerEmail({
                email: user.email,
                name: user.name,
                planName: user.membershipPlan || 'Membresía IATIBET',
                portalUrl: `${getAppUrl()}/perfil`
            }).catch((err) => logger.error('stripe_payment_failed_customer_email_error', { error: err.message }));
        }

        await mailer.sendSalesAlertEmail({
            eventType: 'payment_failed',
            customerEmail: (user && user.email) || obj.customer_email || '',
            customerName: user ? `${user.name} ${user.lastName || ''}`.trim() : '',
            planName: (user && user.membershipPlan) || '',
            amountFormatted: formatAmount(amountCents, currency),
            status: 'failed',
            reason: obj.last_finalization_error && obj.last_finalization_error.message || 'Tarjeta rechazada o fondos insuficientes',
            stripeId: obj.id || event.id
        }).catch((err) => logger.error('stripe_sales_alert_failed', { error: err.message }));

        return { handled: true };
    }

    // 4. Actualización / cancelación de suscripción
    if (type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
        const stripeSubId = obj.id;
        const stripeCustomerId = typeof obj.customer === 'string' ? obj.customer : null;
        const status = type === 'customer.subscription.deleted' ? 'canceled' : String(obj.status || 'active');
        const periodEnd = obj.current_period_end ? new Date(Number(obj.current_period_end) * 1000) : null;
        const cancelAtPeriodEnd = Boolean(obj.cancel_at_period_end);

        if (stripeSubId) {
            await prisma.subscription.updateMany({
                where: { stripeSubscriptionId: stripeSubId },
                data: {
                    status,
                    currentPeriodEnd: periodEnd || undefined,
                    cancelAtPeriodEnd,
                    canceledAt: status === 'canceled' ? new Date() : null
                }
            });
        }

        if (stripeCustomerId) {
            const user = await prisma.user.findUnique({ where: { stripeCustomerId } });
            if (user) {
                await prisma.user.update({
                    where: { id: user.id },
                    data: {
                        membershipAutoRenew: status === 'active' && !cancelAtPeriodEnd,
                        membershipExpiresAt: periodEnd || user.membershipExpiresAt,
                        membershipCanceledAt: (status === 'canceled' || cancelAtPeriodEnd) ? new Date() : null
                    }
                });
            }
        }
        return { handled: true };
    }

    // 5. Reembolso / Devolución
    if (type === 'charge.refunded') {
        const paymentIntentId = typeof obj.payment_intent === 'string' ? obj.payment_intent : null;
        const chargeId = obj.id || null;
        const amountRefunded = Number(obj.amount_refunded || 0);
        const amountTotal = Number(obj.amount || 0);
        const currency = String(obj.currency || 'usd').toUpperCase();
        const isFullRefund = amountTotal > 0 && amountRefunded >= amountTotal;

        let payment = paymentIntentId
            ? await prisma.payment.findUnique({ where: { stripePaymentIntentId: paymentIntentId }, include: { user: true, membership: true } })
            : null;
        if (!payment && chargeId) {
            payment = await prisma.payment.findFirst({ where: { stripeChargeId: chargeId }, include: { user: true, membership: true } });
        }

        if (payment) {
            await prisma.$transaction(async (tx) => {
                await tx.payment.update({
                    where: { id: payment.id },
                    data: {
                        status: 'refunded',
                        refundedAmountCents: amountRefunded,
                        stripeChargeId: chargeId || payment.stripeChargeId
                    }
                });
                if (isFullRefund && payment.userId) {
                    await tx.user.update({
                        where: { id: payment.userId },
                        data: {
                            membershipExpiresAt: new Date(),
                            membershipAutoRenew: false,
                            membershipCanceledAt: new Date(),
                            membershipCancelReason: 'refund'
                        }
                    });
                }
            });
        }

        await mailer.sendSalesAlertEmail({
            eventType: 'refund',
            customerEmail: (payment && payment.user && payment.user.email) || (obj.billing_details && obj.billing_details.email) || '',
            customerName: payment && payment.user ? `${payment.user.name} ${payment.user.lastName || ''}`.trim() : '',
            planName: payment && payment.membership ? payment.membership.name : '',
            amountFormatted: formatAmount(amountRefunded, currency),
            status: isFullRefund ? 'refunded_full' : 'refunded_partial',
            stripeId: chargeId || event.id
        }).catch((err) => logger.error('stripe_sales_alert_failed', { error: err.message }));

        return { handled: true };
    }

    // 6. Contracargo / Disputa
    if (type === 'charge.dispute.created') {
        const paymentIntentId = typeof obj.payment_intent === 'string' ? obj.payment_intent : null;
        const chargeId = typeof obj.charge === 'string' ? obj.charge : null;
        const amountCents = Number(obj.amount || 0);
        const currency = String(obj.currency || 'usd').toUpperCase();

        let payment = paymentIntentId
            ? await prisma.payment.findUnique({ where: { stripePaymentIntentId: paymentIntentId }, include: { user: true, membership: true } })
            : null;
        if (!payment && chargeId) {
            payment = await prisma.payment.findFirst({ where: { stripeChargeId: chargeId }, include: { user: true, membership: true } });
        }

        if (payment) {
            await prisma.$transaction(async (tx) => {
                await tx.payment.update({
                    where: { id: payment.id },
                    data: { status: 'disputed' }
                });
                if (payment.userId) {
                    await tx.user.update({
                        where: { id: payment.userId },
                        data: {
                            membershipExpiresAt: new Date(),
                            membershipAutoRenew: false,
                            membershipCanceledAt: new Date(),
                            membershipCancelReason: 'dispute'
                        }
                    });
                }
            });
        }

        await mailer.sendSalesAlertEmail({
            eventType: 'dispute',
            customerEmail: (payment && payment.user && payment.user.email) || '',
            customerName: payment && payment.user ? `${payment.user.name} ${payment.user.lastName || ''}`.trim() : '',
            planName: payment && payment.membership ? payment.membership.name : '',
            amountFormatted: formatAmount(amountCents, currency),
            status: 'disputed',
            reason: obj.reason || 'Disputa abierta por el titular de la tarjeta',
            stripeId: obj.id || event.id
        }).catch((err) => logger.error('stripe_sales_alert_failed', { error: err.message }));

        return { handled: true };
    }

    return { handled: false, reason: 'ignored_event_type' };
}

/**
 * Valida la firma Stripe-Signature y garantiza idempotencia mediante stripe_webhook_events.
 */
async function handleStripeWebhook(rawBody, signature) {
    const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
        const err = new Error('STRIPE_WEBHOOK_SECRET no está configurado.');
        err.status = 503;
        throw err;
    }

    const stripe = getStripeClient();
    let event;
    try {
        event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch (err) {
        logger.warn('stripe_webhook_invalid_signature', { message: err.message });
        const bad = new Error(`Firma de webhook inválida: ${err.message}`);
        bad.status = 400;
        throw bad;
    }

    // Idempotencia: si este stripeEventId ya fue procesado, devolver duplicate: true
    const existing = await prisma.stripeWebhookEvent.findUnique({
        where: { stripeEventId: event.id }
    });
    if (existing && existing.status === 'processed') {
        logger.info('stripe_webhook_duplicate_ignored', { eventId: event.id, eventType: event.type });
        return { received: true, duplicate: true, eventId: event.id };
    }

    try {
        const result = await processStripeEvent(event);
        await prisma.stripeWebhookEvent.upsert({
            where: { stripeEventId: event.id },
            update: { status: 'processed', errorMessage: null, payload: event },
            create: {
                stripeEventId: event.id,
                eventType: event.type,
                status: 'processed',
                payload: event
            }
        });
        logger.info('stripe_webhook_processed', { eventId: event.id, eventType: event.type, handled: result.handled });
        return { received: true, duplicate: false, eventId: event.id, ...result };
    } catch (err) {
        await prisma.stripeWebhookEvent.upsert({
            where: { stripeEventId: event.id },
            update: { status: 'failed', errorMessage: err.message, payload: event },
            create: {
                stripeEventId: event.id,
                eventType: event.type,
                status: 'failed',
                payload: event,
                errorMessage: err.message
            }
        }).catch(() => {});
        logger.error('stripe_webhook_processing_error', { eventId: event.id, eventType: event.type, message: err.message });
        throw err;
    }
}

module.exports = {
    getStripeClient,
    formatAmount,
    createCheckoutSession,
    createBillingPortalSession,
    processStripeEvent,
    handleStripeWebhook
};
