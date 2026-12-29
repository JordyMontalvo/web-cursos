// Tabla oficial de comisiones, periodo de garantía, saldos y reversiones (un solo nivel).
const { prisma } = require('./prisma');
const { purchaseAttribution } = require('./salesAccounts');

// Porcentajes oficiales: «new» = primera compra, «upgrade» = de Mensual a Anual/Trianual
const RATES = {
    vendedor: {
        mensual: { new: 50, renewal: 0 },
        anual: { new: 30, upgrade: 30, renewal: 5 },
        trianual: { new: 30, upgrade: 30, renewal: 5 }
    },
    director: {
        mensual: { new: 30, renewal: 5 },
        anual: { new: 30, upgrade: 30, renewal: 5 },
        trianual: { new: 30, upgrade: 30, renewal: 5 }
    }
};
const TEAM_PCT = 5;
const HOLD_DAYS = Math.max(0, Number(process.env.COMMISSION_HOLD_DAYS ?? 7) || 0);
const LABELS = { new: 'Venta nueva', upgrade: 'Upgrade', renewal: 'Renovación' };

const money = (n) => Math.round(Number(n) * 100) / 100;
const planOf = (membership) => {
    const days = Number(membership?.durationDays || 30);
    return days <= 45 ? 'mensual' : days <= 400 ? 'anual' : 'trianual';
};

// Se decide por el historial de pagos del cliente, no por cómo llegó el cobro
async function saleType(tx, { userId, plan, orderId }) {
    const previous = await tx.payment.findMany({
        where: { userId, status: 'paid', amountCents: { gt: 0 }, NOT: { orderId } },
        select: { membership: { select: { durationDays: true } } }
    });
    if (!previous.length) return 'new';
    return plan !== 'mensual' && previous.every((p) => planOf(p.membership) === 'mensual') ? 'upgrade' : 'renewal';
}

async function addCommission(tx, { ownerId, pct, label, user, membership, amountCents, orderId }) {
    const amount = money(amountCents * pct / 10000);
    if (amount <= 0) return;
    await tx.transaction.create({
        data: {
            userId: ownerId, type: 'commission', amount, status: 'completed',
            description: `${label} ${pct}% · ${membership.name}`,
            orderId: orderId || '', sourceUserId: user.id, membershipId: membership.id
        }
    });
    await tx.user.update({ where: { id: ownerId }, data: { sellerBalance: { increment: amount } } });
}

// Se llama dentro de la transacción del pago, antes de guardarlo
async function creditSellerCommission(tx, { user, membership, amountCents, orderId }) {
    const attr = await purchaseAttribution(user);
    if (!attr.salesOwnerId || !membership || amountCents <= 0) return attr;
    const owner = await tx.user.findUnique({ where: { id: attr.salesOwnerId } });
    if (!owner || !RATES[owner.role]) return attr;

    const plan = planOf(membership);
    const type = await saleType(tx, { userId: user.id, plan, orderId });
    const base = { user, membership, amountCents, orderId };
    await addCommission(tx, { ...base, ownerId: owner.id, pct: RATES[owner.role][plan][type] || 0, label: LABELS[type] });

    if (owner.role === 'vendedor' && owner.referredById) {
        const director = await tx.user.findUnique({ where: { id: owner.referredById }, select: { id: true, role: true } });
        if (director?.role === 'director') {
            await addCommission(tx, { ...base, ownerId: director.id, pct: TEAM_PCT, label: `Comisión de equipo (${LABELS[type]})` });
        }
    }
    return attr;
}

// Descuenta las comisiones de un pago devuelto o disputado. fraction: parte devuelta (0 a 1), acumulada
async function reverseCommissions(tx, payment, fraction, reason) {
    if (!payment?.orderId || !(fraction > 0)) return;
    const rows = await tx.transaction.findMany({ where: { orderId: payment.orderId, type: { in: ['commission', 'reversal'] } } });
    for (const commission of rows.filter((r) => r.type === 'commission')) {
        const done = rows.filter((r) => r.type === 'reversal' && r.userId === commission.userId).reduce((s, r) => s + Number(r.amount), 0);
        const amount = money(Number(commission.amount) * Math.min(1, fraction) - done);
        if (amount <= 0) continue;
        await tx.transaction.create({
            data: {
                userId: commission.userId, type: 'reversal', amount, status: 'completed',
                description: `${reason} · ${commission.description}`,
                orderId: commission.orderId, sourceUserId: commission.sourceUserId, membershipId: commission.membershipId
            }
        });
        await tx.user.update({ where: { id: commission.userId }, data: { sellerBalance: { decrement: amount } } });
    }
}

const holdSince = () => new Date(Date.now() - HOLD_DAYS * 24 * 60 * 60 * 1000);
// El bono ya pasó por la aprobación del cierre de mes: no se retiene
const isHeld = (t) => t.type === 'commission' && t.createdAt > holdSince() && !String(t.orderId || '').startsWith('BONO-');

// balance = todo lo ganado sin pagar; held = en garantía; requested = retiros pedidos; available = lo que se puede pagar
async function getBalance(userId, client = prisma) {
    const user = await client.user.findUnique({ where: { id: userId }, select: { sellerBalance: true } });
    const balance = Number(user?.sellerBalance || 0);
    const recent = (await client.transaction.findMany({ where: { userId, type: 'commission', createdAt: { gt: holdSince() } } })).filter(isHeld);
    const orderIds = recent.map((t) => t.orderId).filter(Boolean);
    const reversed = orderIds.length
        ? await client.transaction.findMany({ where: { userId, type: 'reversal', orderId: { in: orderIds } } })
        : [];
    const sum = (list) => list.reduce((s, t) => s + Number(t.amount), 0);
    const held = money(Math.max(0, sum(recent) - sum(reversed)));
    const pending = await client.transaction.findMany({ where: { userId, type: 'withdrawal', status: 'pending' } });
    const requested = money(sum(pending));
    return { balance, held, requested, available: money(Math.max(0, balance - held - requested)), holdDays: HOLD_DAYS };
}

// Candado por cuenta: dos solicitudes o pagos a la vez no pueden gastar el mismo saldo
const lockAccount = (tx, userId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'saldo-' + userId}))`;

module.exports = { RATES, TEAM_PCT, HOLD_DAYS, creditSellerCommission, reverseCommissions, getBalance, isHeld, lockAccount };
