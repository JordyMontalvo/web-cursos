// Lógica compartida de cuentas comerciales (vendedores y directores de ventas) — Prisma/PostgreSQL.
const bcrypt = require('bcryptjs');
const { prisma } = require('./prisma');
const { userHasActiveMembership } = require('./serializers');

const CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIRECTOR_CONTRACT_VERSION = '1.0';
const DOCUMENT_TYPES = ['DNI', 'Cédula', 'Pasaporte'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INVITE_RULES = {
    vendedor: ['admin', 'director'],
    director: ['admin', 'director'],
    user: ['admin', 'director', 'vendedor']
};
const ROLE_NAMES = { admin: 'la empresa', director: 'un director', vendedor: 'un vendedor' };

const ROLE_PERMISSIONS = {
    admin: ['sales.panel', 'sales.own', 'company.manage'],
    director: ['sales.panel', 'sales.own', 'team.view', 'directors.view'],
    vendedor: ['sales.panel', 'sales.own'],
    user: []
};

function hasPermission(role, permission) {
    return (ROLE_PERMISSIONS[role] || []).includes(permission);
}

function teamDirectorOf(owner) {
    if (!owner) return null;
    if (owner.role === 'director') return owner.id;
    if (owner.role === 'vendedor') return owner.teamDirectorId || null;
    return null;
}

async function resolveRelation(ref, role) {
    const allowed = INVITE_RULES[role] || INVITE_RULES.user;
    let inviter = null;
    const code = ref ? String(ref).trim() : '';

    if (code) {
        const owner = await prisma.user.findUnique({
            where: { sellerCode: code },
            select: { id: true, role: true, teamDirectorId: true }
        });
        if (owner && allowed.includes(owner.role)) {
            inviter = owner;
        } else if (owner && role !== 'user') {
            const what = role === 'director' ? 'directores' : 'vendedores';
            return { error: `Este enlace no permite invitar ${what}: pertenece a ${ROLE_NAMES[owner.role] || 'otra cuenta'}.` };
        }
    }

    if (!inviter) {
        inviter = await prisma.user.findFirst({
            where: { role: 'admin' },
            select: { id: true, role: true, teamDirectorId: true }
        });
    }

    return {
        referredById: inviter ? inviter.id : null,
        invitedByRole: inviter ? inviter.role : null,
        registeredRole: role,
        teamDirectorId: teamDirectorOf(inviter)
    };
}

async function companyRelation(role = 'user') {
    return resolveRelation(null, role);
}

async function purchaseAttribution(client) {
    const ownerId = client && (client.referredById || client.referredBy);
    if (!ownerId) return { salesOwnerId: null, salesOwnerRole: null, teamDirectorId: null };
    const owner = await prisma.user.findUnique({
        where: { id: ownerId },
        select: { id: true, role: true, teamDirectorId: true }
    });
    if (!owner) return { salesOwnerId: ownerId, salesOwnerRole: null, teamDirectorId: null };
    return {
        salesOwnerId: owner.id,
        salesOwnerRole: ['admin', 'director', 'vendedor'].includes(owner.role) ? owner.role : null,
        teamDirectorId: teamDirectorOf(owner)
    };
}

async function generateUniqueCode(prefix) {
    for (let attempt = 0; attempt < 20; attempt++) {
        let rand = '';
        for (let i = 0; i < 6; i++) {
            rand += CODE_CHARS.charAt(Math.floor(Math.random() * CODE_CHARS.length));
        }
        const code = `${prefix}${rand}`;
        const existing = await prisma.user.findUnique({ where: { sellerCode: code }, select: { id: true } });
        if (!existing) return code;
    }
    throw new Error('No se pudo generar un código único');
}

async function registerDirector(body) {
    const {
        name, lastName, email, password, country, phone, address,
        documentType, documentNumber, ref, termsAccepted, contractAccepted, contractVersion
    } = body || {};

    const required = [name, lastName, email, password, country, phone, address, documentType, documentNumber];
    if (required.some((v) => !v || !String(v).trim())) {
        return { status: 400, body: { success: false, message: 'Todos los campos personales y de contacto son requeridos.' } };
    }
    if (String(password).length < 6) {
        return { status: 400, body: { success: false, message: 'La contraseña debe tener al menos 6 caracteres.' } };
    }
    if (!/^\+\d{1,4}[\s-]?[\d\s-]{6,20}$/.test(String(phone).trim())) {
        return { status: 400, body: { success: false, message: 'El celular debe incluir el prefijo internacional (ej. +51 987654321).' } };
    }
    if (!DOCUMENT_TYPES.includes(documentType)) {
        return { status: 400, body: { success: false, message: 'Tipo de documento no válido.' } };
    }
    if (!termsAccepted || !contractAccepted) {
        return { status: 400, body: { success: false, message: 'Debes leer y aceptar los Términos y Condiciones y el Contrato del Director.' } };
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const exists = await prisma.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } });
    if (exists) {
        return { status: 409, body: { success: false, message: 'Este correo electrónico ya está registrado.' } };
    }

    const relation = await resolveRelation(ref, 'director');
    if (relation.error) return { status: 403, body: { success: false, message: relation.error } };

    const passwordHash = await bcrypt.hash(String(password), 12);
    const now = new Date();
    const user = await prisma.user.create({
        data: {
            name: String(name).trim(),
            lastName: String(lastName).trim(),
            email: normalizedEmail,
            passwordHash,
            country: String(country).trim(),
            phone: String(phone).trim(),
            address: String(address).trim(),
            documentType,
            documentNumber: String(documentNumber).trim(),
            role: 'director',
            sellerCode: await generateUniqueCode('TD'),
            referredById: relation.referredById,
            invitedByRole: relation.invitedByRole,
            teamDirectorId: relation.teamDirectorId,
            registeredRole: relation.registeredRole,
            termsAccepted: true,
            termsAcceptedAt: now,
            termsVersion: '1.0',
            contractVersion: contractVersion || DIRECTOR_CONTRACT_VERSION,
            contractAcceptedAt: now,
            sellerBalance: 0,
            sellerCommission: 10
        }
    });
    return { user };
}

function monthRange(year, month) {
    const now = new Date();
    const y = Number(year);
    const m = Number(month);
    const isValid = Number.isInteger(y) && y >= 2000 && y <= 2100 && Number.isInteger(m) && m >= 1 && m <= 12;
    const finalYear = isValid ? y : now.getFullYear();
    const finalMonth = isValid ? m : (now.getMonth() + 1);
    const start = new Date(finalYear, finalMonth - 1, 1, 0, 0, 0, 0);
    const end = new Date(finalYear, finalMonth, 0, 23, 59, 59, 999);
    return { year: finalYear, month: finalMonth, start, end };
}

function planKeyOf(plan) {
    const s = String(plan || '').toLowerCase();
    if (s.includes('trianual') || s.includes('trienal')) return 'trianual';
    if (s.includes('anual')) return 'anual';
    if (s.includes('mensual')) return 'mensual';
    return 'otro';
}

async function getPriceMap() {
    const priceMap = { mensual: 10, anual: 100, trianual: 180 };
    const list = await prisma.membership.findMany();
    list.forEach((m) => {
        if (m.planType) priceMap[String(m.planType).toLowerCase()] = Number(m.price);
    });
    return priceMap;
}

async function getAccountSales(ownerIds, range) {
    const validOwnerIds = Array.isArray(ownerIds) ? ownerIds.filter(Boolean) : [];
    if (!validOwnerIds.length) return { clients: [], sales: [] };

    const clients = await prisma.user.findMany({
        where: { referredById: { in: validOwnerIds }, role: 'user' },
        select: {
            id: true, name: true, lastName: true, email: true, phone: true, country: true,
            referredById: true, createdAt: true, membershipPlan: true,
            activeMembershipId: true, membershipExpiresAt: true
        },
        orderBy: { createdAt: 'desc' }
    });

    const clientIds = clients.map((c) => c.id);
    const clientMap = new Map(clients.map((c) => [c.id, c]));

    const where = {
        status: 'paid',
        OR: [
            { salesOwnerId: { in: validOwnerIds } },
            ...(clientIds.length ? [{ salesOwnerId: null, userId: { in: clientIds } }] : [])
        ]
    };
    if (range && range.start && range.end) {
        where.createdAt = { gte: range.start, lte: range.end };
    }

    const payments = await prisma.payment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: { membership: true }
    });

    const missingClientIds = [...new Set(payments.map((p) => p.userId).filter((id) => id && !clientMap.has(id)))];
    if (missingClientIds.length) {
        const extra = await prisma.user.findMany({
            where: { id: { in: missingClientIds } },
            select: {
                id: true, name: true, lastName: true, email: true, phone: true, country: true,
                referredById: true, createdAt: true, membershipPlan: true,
                activeMembershipId: true, membershipExpiresAt: true
            }
        });
        extra.forEach((c) => clientMap.set(c.id, c));
    }

    const priceMap = await getPriceMap();

    const sales = payments.map((p) => {
        const client = clientMap.get(p.userId) || {};
        const membership = p.membership;
        const plan = (membership && membership.name) || client.membershipPlan || 'Membresía';
        const planKey = (membership && membership.planType) ? String(membership.planType).toLowerCase() : planKeyOf(plan);
        const amount = p.amountCents > 0 ? p.amountCents / 100 : (membership ? Number(membership.price) : (priceMap[planKey] || 0));

        return {
            paymentId: p.id,
            orderId: p.orderId || ('ORD-' + p.id.slice(-6).toUpperCase()),
            ownerId: String(p.salesOwnerId || client.referredById || ''),
            clientId: p.userId,
            clientName: `${client.name || 'Cliente'} ${client.lastName || ''}`.trim(),
            clientEmail: client.email || '',
            plan,
            planKey,
            amount,
            currency: p.currency || (membership && membership.currency) || 'USD',
            kind: p.kind || 'checkout',
            date: p.createdAt,
            status: 'Confirmada'
        };
    });

    return { clients, sales };
}

async function getOwnClients(ownerId) {
    const { clients, sales } = await getAccountSales([ownerId]);
    return clients.map((c) => ({
        _id: c.id,
        id: c.id,
        name: c.name,
        lastName: c.lastName || '',
        email: c.email,
        phone: c.phone || '',
        country: c.country || '',
        createdAt: c.createdAt,
        membershipPlan: c.membershipPlan || null,
        hasMembership: userHasActiveMembership(c),
        purchases: sales
            .filter((s) => s.clientId === c.id)
            .map((s) => ({
                orderId: s.orderId,
                plan: s.plan,
                amount: s.amount,
                currency: s.currency,
                date: s.date,
                status: s.status
            }))
    }));
}

async function getPersonalMonthlySales(ownerId, year, month) {
    const range = monthRange(year, month);
    const { sales } = await getAccountSales([ownerId], range);

    const uniqueBuyers = new Set(sales.map((s) => s.clientId)).size;
    let totalAmount = 0;
    const byPlan = {
        mensual: { count: 0, amount: 0, label: 'Plan Mensual' },
        anual: { count: 0, amount: 0, label: 'Plan Anual' },
        trianual: { count: 0, amount: 0, label: 'Plan Trianual' },
        otro: { count: 0, amount: 0, label: 'Otros planes' }
    };

    sales.forEach((s) => {
        totalAmount += s.amount || 0;
        const k = byPlan[s.planKey] ? s.planKey : 'otro';
        byPlan[k].count += 1;
        byPlan[k].amount += s.amount || 0;
    });

    return {
        year: range.year,
        month: range.month,
        summary: {
            uniqueBuyers,
            totalSalesCount: sales.length,
            totalAmount,
            byPlan,
            sales: sales.map(({ ownerId: _omit, ...rest }) => rest)
        }
    };
}

async function getDirectorTeam(directorId) {
    const sellers = await prisma.user.findMany({
        where: { referredById: directorId, role: 'vendedor' },
        select: { id: true, name: true, lastName: true, email: true, phone: true, country: true, sellerCode: true, createdAt: true },
        orderBy: { createdAt: 'desc' }
    });
    const sellerIds = sellers.map((s) => s.id);
    const { clients, sales } = await getAccountSales(sellerIds);

    return sellers.map((s) => {
        const ownClients = clients.filter((c) => c.referredById === s.id);
        const ownSales = sales.filter((sale) => sale.ownerId === s.id);
        return {
            ...s,
            _id: s.id,
            clientsCount: ownClients.length,
            activeClients: ownClients.filter((c) => userHasActiveMembership(c)).length,
            salesCount: ownSales.length,
            salesTotal: ownSales.reduce((sum, sale) => sum + (sale.amount || 0), 0)
        };
    });
}

async function getDirectorDirectors(directorId) {
    const directors = await prisma.user.findMany({
        where: { referredById: directorId, role: 'director' },
        select: { id: true, name: true, lastName: true, createdAt: true },
        orderBy: { createdAt: 'desc' }
    });
    return directors.map((d) => ({ _id: d.id, id: d.id, name: d.name, lastName: d.lastName || '', createdAt: d.createdAt }));
}

async function getSellerClients(directorId, sellerId) {
    if (!UUID_RE.test(String(sellerId))) return null;
    const seller = await prisma.user.findFirst({
        where: { id: sellerId, referredById: directorId, role: 'vendedor' },
        select: { id: true, name: true, lastName: true, email: true, sellerCode: true, createdAt: true }
    });
    if (!seller) return null;

    const { clients, sales } = await getAccountSales([seller.id]);
    return {
        seller: { ...seller, _id: seller.id },
        clients: clients.map((c) => ({
            name: c.name,
            lastName: c.lastName || '',
            email: c.email,
            country: c.country || '',
            createdAt: c.createdAt,
            membershipPlan: c.membershipPlan || null,
            hasMembership: userHasActiveMembership(c),
            purchases: sales
                .filter((s) => s.clientId === c.id)
                .map((p) => ({ orderId: p.orderId, plan: p.plan, amount: p.amount, date: p.date }))
        }))
    };
}

async function getTeamMonthlySales(directorId, year, month) {
    const range = monthRange(year, month);
    const sellers = await prisma.user.findMany({
        where: { referredById: directorId, role: 'vendedor' },
        select: { id: true, name: true, lastName: true }
    });
    const sellerMap = {};
    sellers.forEach((s) => {
        sellerMap[s.id] = `${s.name || ''} ${s.lastName || ''}`.trim() || 'Vendedor';
    });

    const { sales: rawSales } = await getAccountSales(sellers.map((s) => s.id), range);
    const sales = rawSales.map((s) => ({
        sellerName: sellerMap[s.ownerId] || 'Vendedor',
        clientName: s.clientName,
        clientEmail: s.clientEmail,
        plan: s.plan,
        date: s.date,
        amount: s.amount
    }));

    return {
        year: range.year,
        month: range.month,
        totalSalesCount: sales.length,
        totalAmount: sales.reduce((sum, s) => sum + (s.amount || 0), 0),
        activeSellers: new Set(rawSales.map((s) => s.ownerId)).size,
        sales
    };
}

module.exports = {
    DIRECTOR_CONTRACT_VERSION,
    DOCUMENT_TYPES,
    INVITE_RULES,
    ROLE_PERMISSIONS,
    hasPermission,
    resolveRelation,
    companyRelation,
    teamDirectorOf,
    purchaseAttribution,
    generateUniqueCode,
    registerDirector,
    getDirectorTeam,
    getDirectorDirectors,
    getSellerClients,
    getTeamMonthlySales,
    monthRange,
    getAccountSales,
    getOwnClients,
    getPersonalMonthlySales
};
