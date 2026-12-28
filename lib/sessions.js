const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { prisma } = require('./prisma');
const { serializeUser } = require('./serializers');

const MAX_CONCURRENT_SESSIONS = Math.max(1, Number(process.env.MAX_CONCURRENT_SESSIONS || 3));
const DEFAULT_TTL_DAYS = 7;

function getJwtSecret() {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET env var not set');
    return secret;
}

function parseDeviceLabel(userAgent = '') {
    const ua = String(userAgent || '');
    if (!ua) return 'Dispositivo desconocido';

    let browser = 'Navegador';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
    else if (/curl/i.test(ua)) browser = 'cURL';
    else if (/Postman/i.test(ua)) browser = 'Postman';

    let os = '';
    if (/iPhone/i.test(ua)) os = 'iPhone';
    else if (/iPad/i.test(ua)) os = 'iPad';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Linux/i.test(ua)) os = 'Linux';

    return os ? `${browser} en ${os}` : browser;
}

function extractClientIp(req) {
    const xff = req.headers && req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    return (req.headers && req.headers['x-real-ip']) || req.ip || req.socket?.remoteAddress || 'desconocida';
}

function formatPublicSession(session, currentJti = null) {
    return {
        id: session.id,
        deviceLabel: session.deviceLabel,
        ipAddress: session.ipAddress,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
        expiresAt: session.expiresAt,
        isCurrent: Boolean(currentJti && session.jti === currentJti)
    };
}

function signAuthToken(user, jti, ttlDays = DEFAULT_TTL_DAYS) {
    return jwt.sign(
        { id: user.id, email: user.email, role: user.role, jti },
        getJwtSecret(),
        { expiresIn: `${ttlDays}d` }
    );
}

async function createSessionInTx(tx, user, { userAgent = '', ipAddress = '', ttlDays = DEFAULT_TTL_DAYS } = {}) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
    const jti = crypto.randomUUID();
    const deviceLabel = parseDeviceLabel(userAgent);

    const session = await tx.userSession.create({
        data: {
            userId: user.id,
            jti,
            deviceLabel,
            userAgent: String(userAgent || '').slice(0, 500),
            ipAddress: String(ipAddress || 'desconocida').slice(0, 64),
            createdAt: now,
            lastSeenAt: now,
            expiresAt
        }
    });

    const token = signAuthToken(user, jti, ttlDays);
    return { session, token };
}

/**
 * Intenta crear una nueva sesión respetando estrictamente el límite de 3 dispositivos simultáneos.
 * Si ya existen 3 sesiones activas, bloquea el acceso y devuelve sessionLimitToken + lista de sesiones.
 */
async function attemptCreateSession(user, { userAgent = '', ipAddress = '', ttlDays = DEFAULT_TTL_DAYS } = {}) {
    const now = new Date();

    return prisma.$transaction(async (tx) => {
        // Lock del registro de usuario para evitar race conditions de logins concurrentes
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;

        // Limpiar/revocar sesiones vencidas
        await tx.userSession.updateMany({
            where: { userId: user.id, revokedAt: null, expiresAt: { lte: now } },
            data: { revokedAt: now }
        });

        const activeSessions = await tx.userSession.findMany({
            where: { userId: user.id, revokedAt: null, expiresAt: { gt: now } },
            orderBy: { lastSeenAt: 'asc' }
        });

        if (activeSessions.length >= MAX_CONCURRENT_SESSIONS) {
            const sessionLimitToken = jwt.sign(
                { purpose: 'session_limit_resolve', userId: user.id },
                getJwtSecret(),
                { expiresIn: '10m' }
            );
            return {
                limitReached: true,
                maxSessions: MAX_CONCURRENT_SESSIONS,
                sessionLimitToken,
                activeSessions: activeSessions.map((s) => formatPublicSession(s))
            };
        }

        const { session, token } = await createSessionInTx(tx, user, { userAgent, ipAddress, ttlDays });
        return {
            limitReached: false,
            token,
            session: formatPublicSession(session, session.jti)
        };
    });
}

/**
 * Revoca una sesión previa seleccionada por el usuario y crea la nueva sesión en una sola transacción.
 */
async function revokeAndCreateSession(sessionLimitToken, sessionIdToRevoke, { userAgent = '', ipAddress = '', ttlDays = DEFAULT_TTL_DAYS } = {}) {
    let payload;
    try {
        payload = jwt.verify(sessionLimitToken, getJwtSecret());
    } catch {
        const err = new Error('El enlace para liberar una sesión expiró. Vuelve a iniciar sesión.');
        err.status = 401;
        throw err;
    }

    if (!payload || payload.purpose !== 'session_limit_resolve' || !payload.userId) {
        const err = new Error('Token de verificación de sesión inválido.');
        err.status = 401;
        throw err;
    }

    const now = new Date();
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${payload.userId}::uuid FOR UPDATE`;

        const user = await tx.user.findUnique({ where: { id: payload.userId } });
        if (!user) {
            const err = new Error('Usuario no encontrado.');
            err.status = 404;
            throw err;
        }

        const target = await tx.userSession.findFirst({
            where: { id: sessionIdToRevoke, userId: user.id, revokedAt: null }
        });
        if (!target) {
            const err = new Error('La sesión seleccionada no existe o ya fue cerrada.');
            err.status = 404;
            throw err;
        }

        await tx.userSession.update({
            where: { id: target.id },
            data: { revokedAt: now }
        });

        // Verificar que ahora haya cupo (< MAX_CONCURRENT_SESSIONS)
        const remaining = await tx.userSession.count({
            where: { userId: user.id, revokedAt: null, expiresAt: { gt: now } }
        });
        if (remaining >= MAX_CONCURRENT_SESSIONS) {
            const err = new Error('Aún tienes 3 sesiones activas. Cierra otra sesión para continuar.');
            err.status = 409;
            throw err;
        }

        const { session, token } = await createSessionInTx(tx, user, { userAgent, ipAddress, ttlDays });
        return {
            token,
            user: serializeUser(user),
            session: formatPublicSession(session, session.jti)
        };
    });
}

/**
 * Valida que el jti contenido en el JWT exista, no esté revocado y no haya expirado.
 */
async function verifyActiveSession(decodedJwt) {
    if (!decodedJwt || !decodedJwt.id || !decodedJwt.jti) return null;
    const now = new Date();
    const session = await prisma.userSession.findUnique({
        where: { jti: decodedJwt.jti }
    });
    if (!session) return null;
    if (session.userId !== decodedJwt.id) return null;
    if (session.revokedAt) return null;
    if (session.expiresAt <= now) return null;

    // Actualizar lastSeenAt con throttle de 5 minutos para no saturar escrituras
    if (now.getTime() - new Date(session.lastSeenAt).getTime() > 5 * 60 * 1000) {
        prisma.userSession.update({
            where: { id: session.id },
            data: { lastSeenAt: now }
        }).catch(() => {});
    }

    return session;
}

async function listActiveSessions(userId, currentJti = null) {
    const now = new Date();
    const sessions = await prisma.userSession.findMany({
        where: { userId, revokedAt: null, expiresAt: { gt: now } },
        orderBy: { lastSeenAt: 'desc' }
    });
    return sessions.map((s) => formatPublicSession(s, currentJti));
}

async function revokeSessionById(userId, sessionId) {
    const now = new Date();
    const res = await prisma.userSession.updateMany({
        where: { id: sessionId, userId, revokedAt: null },
        data: { revokedAt: now }
    });
    return res.count > 0;
}

async function revokeSessionByJti(jti) {
    if (!jti) return false;
    const now = new Date();
    const res = await prisma.userSession.updateMany({
        where: { jti, revokedAt: null },
        data: { revokedAt: now }
    });
    return res.count > 0;
}

async function revokeAllSessions(userId, exceptJti = null) {
    const now = new Date();
    const where = { userId, revokedAt: null };
    if (exceptJti) where.NOT = { jti: exceptJti };
    const res = await prisma.userSession.updateMany({ where, data: { revokedAt: now } });
    return res.count;
}

module.exports = {
    MAX_CONCURRENT_SESSIONS,
    parseDeviceLabel,
    extractClientIp,
    formatPublicSession,
    attemptCreateSession,
    revokeAndCreateSession,
    verifyActiveSession,
    listActiveSessions,
    revokeSessionById,
    revokeSessionByJti,
    revokeAllSessions
};
