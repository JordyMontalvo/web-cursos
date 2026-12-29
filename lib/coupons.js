// Reglas de cupones: las usan la validación previa y el cobro en Stripe.
const { prisma } = require('./prisma');

function normalizeCouponCode(code) {
    return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
}

function computeCouponDiscount(price, currency, coupon) {
    const value = Number(coupon.value || 0);
    if (coupon.type === 'percent') {
        const discount = Math.min(price, (price * Math.max(0, Math.min(100, value))) / 100);
        return { original: price, discount, final: Math.max(0, price - discount) };
    }
    if (coupon.currency && coupon.currency.toUpperCase() !== String(currency).toUpperCase()) return null;
    const discount = Math.min(price, Math.max(0, value));
    return { original: price, discount, final: Math.max(0, price - discount) };
}

// userId vacío = visitante sin cuenta: el límite por usuario se comprueba al cobrar.
async function evaluateCoupon({ code, membership, userId = null }) {
    const coupon = await prisma.coupon.findUnique({ where: { code: normalizeCouponCode(code) }, include: { memberships: true } });
    const fail = (message, status = 400) => ({ ok: false, status, message });
    if (!coupon || !coupon.isActive) return fail('Cupón inválido', 404);
    const now = Date.now();
    if (coupon.startsAt && now < new Date(coupon.startsAt).getTime()) return fail('Este cupón todavía no está vigente');
    if (coupon.endsAt && now > new Date(coupon.endsAt).getTime()) return fail('Este cupón ya venció');
    if (coupon.maxRedemptions > 0 && coupon.redeemedCount >= coupon.maxRedemptions) return fail('Cupón agotado');
    if (coupon.memberships.length && !coupon.memberships.some((m) => m.membershipId === membership.id)) {
        return fail('Cupón no aplica a este plan');
    }
    if (userId && coupon.perUserLimit > 0) {
        const used = await prisma.couponRedemption.count({ where: { couponId: coupon.id, userId, membershipId: membership.id } });
        if (used >= coupon.perUserLimit) return fail('Ya usaste este cupón el máximo de veces');
    }
    const calc = computeCouponDiscount(Number(membership.price || 0), membership.currency, coupon);
    if (!calc) return fail(`Este cupón está en ${coupon.currency} y el plan se cobra en ${membership.currency}`);
    return { ok: true, coupon, calc };
}

module.exports = { normalizeCouponCode, evaluateCoupon };
