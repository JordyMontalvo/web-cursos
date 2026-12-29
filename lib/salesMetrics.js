// Métricas comerciales y Bono Mensual de Liderazgo (2 %, un solo nivel).
const { prisma } = require('./prisma');
const { userHasActiveMembership } = require('./serializers');
const { monthRange, getAccountSales } = require('./salesAccounts');
const { getBalance } = require('./commissions');

const BONUS_PCT = 2;
const money = (n) => Math.round(n * 100) / 100;
const total = (list) => money(list.reduce((sum, item) => sum + Number(item.amount || 0), 0));
const fullName = (u) => `${u?.name || ''} ${u?.lastName || ''}`.trim();
const bonusKey = (year, month, directorId) => `BONO-${year}-${String(month).padStart(2, '0')}-${directorId}`;

// Panel de vendedor o director: lo suyo y, si es director, lo de su equipo
async function getPanelMetrics(user) {
    const own = await getAccountSales([user.id]);
    const metrics = {
        salesCount: own.sales.length,
        salesTotal: total(own.sales),
        activeSubscribers: own.clients.filter(userHasActiveMembership).length,
        ...(await getBalance(user.id))
    };
    if (user.role !== 'director') return metrics;

    const sellers = await prisma.user.findMany({
        where: { referredById: user.id, role: 'vendedor' },
        select: { id: true, name: true, lastName: true }
    });
    const team = await getAccountSales(sellers.map((s) => s.id));
    const commissions = await prisma.transaction.findMany({
        where: { userId: user.id, type: 'commission' },
        select: { amount: true, sourceUserId: true }
    });
    const fromClients = (clients) => {
        const ids = new Set(clients.map((c) => c.id));
        return total(commissions.filter((c) => ids.has(c.sourceUserId)));
    };
    const names = Object.fromEntries(sellers.map((s) => [s.id, fullName(s)]));
    return {
        ...metrics,
        directCommissions: fromClients(own.clients),
        teamCommissions: fromClients(team.clients),
        teamSalesCount: team.sales.length,
        teamSalesTotal: total(team.sales),
        activity: [...own.sales, ...team.sales]
            .sort((a, b) => b.date - a.date)
            .slice(0, 8)
            .map((s) => ({ date: s.date, seller: names[s.ownerId] || 'Tú', plan: s.plan, amount: s.amount }))
    };
}

// Panel de la empresa para un mes
async function getCompanyMetrics(year, month) {
    const range = monthRange(year, month);
    const accounts = await prisma.user.findMany({
        where: { role: { in: ['vendedor', 'director'] } },
        select: { id: true, name: true, lastName: true, role: true, referredById: true, sellerBalance: true },
        orderBy: { createdAt: 'asc' }
    });
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const attributed = await getAccountSales(accounts.map((a) => a.id), range);
    const payments = await prisma.payment.findMany({
        where: { status: 'paid' },
        select: { amountCents: true, createdAt: true, membership: { select: { price: true } } }
    });
    const allSales = payments.map((p) => ({
        date: p.createdAt,
        amount: p.amountCents > 0 ? p.amountCents / 100 : Number(p.membership?.price || 0)
    }));
    const monthSales = allSales.filter((s) => s.date >= range.start && s.date <= range.end);
    const users = await prisma.user.findMany({
        where: { role: 'user' },
        select: { activeMembershipId: true, membershipExpiresAt: true, membershipPlan: true }
    });

    const salesOf = (ids) => attributed.sales.filter((s) => ids.includes(s.ownerId));
    const networkOf = (director) => [director.id, ...accounts.filter((a) => a.role === 'vendedor' && a.referredById === director.id).map((a) => a.id)];
    const row = (account, ids) => ({
        id: account.id,
        name: fullName(account),
        salesCount: salesOf(ids).length,
        salesTotal: total(salesOf(ids)),
        activeSubscribers: attributed.clients.filter((c) => ids.includes(c.referredById) && userHasActiveMembership(c)).length,
        balance: Number(account.sellerBalance || 0)
    });

    const directors = accounts.filter((a) => a.role === 'director');
    const credited = await prisma.transaction.findMany({
        where: { orderId: { in: directors.map((d) => bonusKey(range.year, range.month, d.id)) } },
        select: { orderId: true, amount: true }
    });
    const creditedBy = new Map(credited.map((t) => [t.orderId, Number(t.amount)]));
    const closed = range.end < new Date();

    const bonuses = directors
        .filter((d) => byId.get(d.referredById)?.role === 'director')
        .map((d) => {
            const volume = total(salesOf(networkOf(d)));
            const paid = creditedBy.get(bonusKey(range.year, range.month, d.id));
            return {
                directorId: d.id,
                directorName: fullName(d),
                mentorName: fullName(byId.get(d.referredById)),
                volume,
                bonus: paid ?? money(volume * BONUS_PCT / 100),
                credited: paid !== undefined
            };
        });

    return {
        year: range.year,
        month: range.month,
        closed,
        totals: {
            salesCount: allSales.length,
            salesTotal: total(allSales),
            monthSalesCount: monthSales.length,
            monthSalesTotal: total(monthSales),
            activeSubscribers: users.filter(userHasActiveMembership).length,
            projectedBonus: money(bonuses.reduce((sum, b) => sum + (b.credited ? 0 : b.bonus), 0))
        },
        sellers: accounts.filter((a) => a.role === 'vendedor').map((a) => row(a, [a.id])),
        directors: directors.map((d) => ({
            ...row(d, networkOf(d)),
            mentorId: byId.get(d.referredById)?.role === 'director' ? d.referredById : ''
        })),
        bonuses
    };
}

// Acredita el bono de un mes cerrado al director que recomendó; una sola vez por mes
async function creditLeadershipBonus(directorId, year, month) {
    const metrics = await getCompanyMetrics(year, month);
    if (metrics.year !== Number(year) || metrics.month !== Number(month)) return { error: 'Mes no válido.' };
    if (!metrics.closed) return { error: 'El bono se acredita cuando el mes ya terminó.' };
    const item = metrics.bonuses.find((b) => b.directorId === directorId);
    if (!item) return { error: 'Ese director no fue recomendado por otro director.' };
    if (item.credited) return { error: 'El bono de ese mes ya fue acreditado.' };
    if (item.bonus <= 0) return { error: 'No hubo ventas en ese mes.' };

    const director = await prisma.user.findUnique({ where: { id: directorId }, select: { referredById: true } });
    const orderId = bonusKey(metrics.year, metrics.month, directorId);
    const done = await prisma.$transaction(async (tx) => {
        // El candado evita acreditar dos veces con dos clics a la vez
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderId}))`;
        if (await tx.transaction.findFirst({ where: { orderId }, select: { id: true } })) return false;
        await tx.transaction.create({
            data: {
                userId: director.referredById,
                type: 'commission',
                amount: item.bonus,
                status: 'completed',
                orderId,
                description: `Bono Mensual de Liderazgo (2 %) · ${String(metrics.month).padStart(2, '0')}/${metrics.year} · red de ${item.directorName}`
            }
        });
        await tx.user.update({ where: { id: director.referredById }, data: { sellerBalance: { increment: item.bonus } } });
        return true;
    });
    return done ? { amount: item.bonus } : { error: 'El bono de ese mes ya fue acreditado.' };
}

module.exports = { getPanelMetrics, getCompanyMetrics, creditLeadershipBonus };
