require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');

const { prisma } = require('./lib/prisma');
const logger = require('./lib/logger');
const {
    userHasActiveMembership,
    serializeUser,
    serializeMembership,
    serializeCourse,
    serializeCategory,
    serializeBanner,
    serializeCoupon,
    serializeSettings,
    serializeLandingConfig,
    serializeTransaction,
    resolveBannerMedia,
    resolveSettingsMedia,
    resolveCourseMedia
} = require('./lib/serializers');
const {
    isR2Configured,
    normalizeStoredImageRef,
    getPresignedReadUrl,
    uploadBufferToR2,
    listObjectsInR2
} = require('./lib/r2');
const {
    MAX_CONCURRENT_SESSIONS,
    extractClientIp,
    attemptCreateSession,
    revokeAndCreateSession,
    verifyActiveSession,
    listActiveSessions,
    revokeSessionById,
    revokeSessionByJti,
    revokeAllSessions
} = require('./lib/sessions');
const {
    getBunnyConfig,
    extractBunnyVideoInfo,
    generateSignedEmbedUrl
} = require('./lib/bunny');
const mailer = require('./lib/mailer');
const stripeLib = require('./lib/stripe');
const { normalizeCouponCode, evaluateCoupon } = require('./lib/coupons');
const { safeText } = require('./lib/safeText');
const {
    DIRECTOR_CONTRACT_VERSION,
    DOCUMENT_TYPES,
    hasPermission,
    resolveRelation,
    companyRelation,
    generateUniqueCode,
    registerDirector,
    getDirectorTeam,
    getDirectorDirectors,
    getSellerClients,
    getTeamMonthlySales,
    getAccountSales,
    getOwnClients,
    getPersonalMonthlySales
} = require('./lib/salesAccounts');
const { getPanelMetrics, getCompanyMetrics, creditLeadershipBonus } = require('./lib/salesMetrics');
const { RATES, TEAM_PCT, getBalance, isHeld, lockAccount } = require('./lib/commissions');
const { checkScreen, releaseScreen, limitMessage, saveProgress, resumeSeconds, lastWatched, viewersLastDays } = require('./lib/streams');
const { getLegalDocument, listLegalDocuments, saveLegalDocument } = require('./lib/legalDocs');
const { getTaxStatus, submitTaxProfile, getTaxConstancy, clientIp: taxClientIp } = require('./lib/taxProfiles');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET no está definido en variables de entorno');
}
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => UUID_RE.test(String(v || ''));

// Cabeceras de seguridad básicas
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

app.use(cors());

// ── CRÍTICO: Webhook de Stripe debe recibir raw body ANTES de express.json() ──
async function handleStripeWebhookReq(req, res) {
    const signature = req.headers['stripe-signature'];
    if (!signature) {
        return res.status(400).json({ success: false, message: 'Falta cabecera stripe-signature' });
    }
    try {
        const result = await stripeLib.handleStripeWebhook(req.body, signature);
        return res.json({ success: true, ...result });
    } catch (err) {
        const status = err.status || 500;
        return res.status(status).json({ success: false, message: err.message });
    }
}
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhookReq);
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), handleStripeWebhookReq);

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ── Helpers de cupones ─────────────────────────────────────────
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

async function issuePasswordToken(userId, ttlMs) {
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + ttlMs);
    await prisma.user.update({
        where: { id: userId },
        data: { resetPasswordToken: token, resetPasswordExpires: expires }
    });
    return token;
}

// ── Multer (en memoria para subir directo a Cloudflare R2, con fallback local) ──
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = /jpeg|jpg|png|gif|webp/;
        const ok = allowed.test(path.extname(file.originalname).toLowerCase()) && allowed.test(file.mimetype);
        cb(ok ? null : new Error('Solo se permiten imágenes (jpeg, jpg, png, gif, webp)'), ok);
    }
});

// ── Middlewares de autenticación y autorización ────────────────
async function authMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, message: 'No autorizado. Inicia sesión.' });
    }
    const token = authHeader.split(' ')[1];
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.purpose) {
            return res.status(401).json({ success: false, message: 'Token inválido.' });
        }
        // Rechazar tokens heredados (ej. ObjectId de MongoDB sin jti) sin provocar error 500 en Prisma
        if (!decoded.id || !isUuid(decoded.id) || !decoded.jti) {
            return res.status(401).json({
                success: false,
                code: 'SESSION_EXPIRED',
                message: 'Tu sesión expiró por la actualización de la plataforma. Inicia sesión nuevamente.'
            });
        }
        // Verificar sesión activa en PostgreSQL (Numeral 4A: máx. 3 dispositivos)
        const active = await verifyActiveSession(decoded);
        if (!active) {
            return res.status(401).json({
                success: false,
                code: 'SESSION_REVOKED',
                message: 'Tu sesión fue cerrada o expiró. Inicia sesión nuevamente.'
            });
        }
        req.user = decoded;
        next();
    } catch {
        return res.status(401).json({ success: false, message: 'Token inválido o expirado.' });
    }
}

function adminMiddleware(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Acceso denegado. Se requiere rol de administrador.' });
    }
    next();
}

function sellerMiddleware(req, res, next) {
    if (!req.user || !hasPermission(req.user.role, 'sales.panel')) {
        return res.status(403).json({ success: false, message: 'Acceso denegado. Se requiere rol de vendedor o director.' });
    }
    next();
}

function directorMiddleware(req, res, next) {
    if (!req.user || !hasPermission(req.user.role, 'team.view')) {
        return res.status(403).json({ success: false, message: 'Acceso denegado. Se requiere rol de director de ventas.' });
    }
    next();
}

// ── Health & Config ────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
    try {
        await prisma.$queryRaw`SELECT 1`;
        return res.json({ status: 'ok', database: 'postgresql', maxConcurrentSessions: MAX_CONCURRENT_SESSIONS });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
});

app.get('/api/config', (req, res) => {
    res.json({
        apiUrl: process.env.BACKEND_URL || '',
        stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
        maxConcurrentSessions: MAX_CONCURRENT_SESSIONS
    });
});

// ── Autenticación y control de 3 sesiones simultáneas ──────────
const loginSchema = z.object({
    email: z.string().email('Correo electrónico inválido'),
    password: z.string().min(1, 'Contraseña requerida')
});

const registerSchema = z.object({
    name: z.string().min(1, 'Nombre requerido').max(120),
    email: z.string().email('Correo electrónico inválido'),
    password: z.string().min(6, 'La contraseña debe tener al menos 6 caracteres'),
    country: z.string().optional(),
    phone: z.string().optional(),
    ref: z.string().optional()
});

const registerLimit = rateLimit(15, 15 * 60 * 1000);
function cleanProfile(req, res, next) {
    for (const f of ['name', 'lastName', 'phone', 'country', 'city', 'address', 'documentNumber']) {
        if (req.body && req.body[f] !== undefined) req.body[f] = safeText(req.body[f]);
    }
    next();
}
const publicSignup = [(req, res, next) => registerLimit(req, res, next), cleanProfile];

app.post('/api/auth/register-director', publicSignup, async (req, res) => {
    try {
        const result = await registerDirector(req.body);
        if (result.status) return res.status(result.status).json(result.body);
        const user = result.user;

        const sessionResult = await attemptCreateSession(user, {
            userAgent: req.headers['user-agent'],
            ipAddress: extractClientIp(req)
        });

        const setupToken = await issuePasswordToken(user.id, 24 * 60 * 60 * 1000);
        mailer.sendWelcomeEmail({
            email: user.email,
            name: user.name,
            setupPasswordUrl: `${APP_URL}/reset-password.html?token=${setupToken}&mode=welcome`
        }).catch((err) => logger.error('welcome_email_director_failed', { error: err.message }));

        res.status(201).json({
            success: true,
            message: 'Cuenta de Director de ventas creada exitosamente.',
            token: sessionResult.token,
            user: {
                ...serializeUser(user),
                termsAcceptedAt: user.termsAcceptedAt,
                contractVersion: user.contractVersion,
                contractAcceptedAt: user.contractAcceptedAt
            }
        });
    } catch (error) {
        logger.error('register_director_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error al registrar director' });
    }
});

app.post('/api/auth/register-vendedor', publicSignup, async (req, res) => {
    try {
        const { name, lastName, email, password, country, phone, address, documentType, documentNumber, ref, termsAccepted, termsVersion } = req.body || {};
        if (!name || !lastName || !email || !password || !country || !phone || !address || !documentType || !documentNumber) {
            return res.status(400).json({ success: false, message: 'Todos los campos personales y de contacto son requeridos.' });
        }
        if (String(password).length < 6) {
            return res.status(400).json({ success: false, message: 'La contraseña debe tener al menos 6 caracteres.' });
        }
        if (!/^\+\d{1,4}[\s-]?[\d\s-]{6,20}$/.test(String(phone).trim())) {
            return res.status(400).json({ success: false, message: 'El celular debe incluir el prefijo internacional (ej. +51 987654321).' });
        }
        if (!DOCUMENT_TYPES.includes(documentType)) {
            return res.status(400).json({ success: false, message: 'Tipo de documento no válido.' });
        }
        if (!termsAccepted) {
            return res.status(400).json({ success: false, message: 'Debes leer y aceptar los Términos y Condiciones.' });
        }

        const normalizedEmail = String(email).toLowerCase().trim();
        const exists = await prisma.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } });
        if (exists) {
            return res.status(409).json({ success: false, message: 'Este correo electrónico ya está registrado.' });
        }

        const relation = await resolveRelation(ref, 'vendedor');
        if (relation.error) return res.status(403).json({ success: false, message: relation.error });

        const passwordHash = await bcrypt.hash(String(password), 12);
        const sellerCode = await generateUniqueCode('TB');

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
                role: 'vendedor',
                sellerCode,
                referredById: relation.referredById,
                invitedByRole: relation.invitedByRole,
                teamDirectorId: relation.teamDirectorId,
                registeredRole: relation.registeredRole,
                termsAccepted: true,
                termsAcceptedAt: new Date(),
                termsVersion: termsVersion || '1.0',
                sellerBalance: 0,
                sellerCommission: 10
            }
        });

        const sessionResult = await attemptCreateSession(user, {
            userAgent: req.headers['user-agent'],
            ipAddress: extractClientIp(req)
        });

        const setupToken = await issuePasswordToken(user.id, 24 * 60 * 60 * 1000);
        mailer.sendWelcomeEmail({
            email: user.email,
            name: user.name,
            setupPasswordUrl: `${APP_URL}/reset-password.html?token=${setupToken}&mode=welcome`
        }).catch((err) => logger.error('welcome_email_seller_failed', { error: err.message }));

        res.status(201).json({
            success: true,
            message: 'Cuenta de vendedor creada exitosamente.',
            token: sessionResult.token,
            user: serializeUser(user)
        });
    } catch (error) {
        logger.error('register_seller_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error al registrar vendedor' });
    }
});

app.post('/api/auth/register', publicSignup, async (req, res) => {
    try {
        const parsed = registerSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return res.status(400).json({ success: false, message: parsed.error.issues[0].message });
        }
        const { name, email, password, country, phone, ref } = parsed.data;
        const normalizedEmail = email.toLowerCase().trim();

        const exists = await prisma.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } });
        if (exists) {
            return res.status(409).json({ success: false, message: 'Este email ya está registrado.' });
        }

        const relation = await resolveRelation(ref, 'user');
        const passwordHash = await bcrypt.hash(password, 12);

        const user = await prisma.user.create({
            data: {
                name: name.trim(),
                email: normalizedEmail,
                passwordHash,
                country: country ? country.trim() : null,
                phone: phone ? phone.trim() : null,
                role: 'user',
                referredById: relation.referredById,
                invitedByRole: relation.invitedByRole,
                teamDirectorId: relation.teamDirectorId,
                registeredRole: relation.registeredRole
            }
        });

        const sessionResult = await attemptCreateSession(user, {
            userAgent: req.headers['user-agent'],
            ipAddress: extractClientIp(req)
        });

        // Bienvenida segura sin enviar contraseña en texto plano
        mailer.sendWelcomeEmail({
            email: user.email,
            name: user.name
        }).catch((err) => logger.error('welcome_email_user_failed', { error: err.message }));

        res.status(201).json({
            success: true,
            message: 'Cuenta creada exitosamente',
            token: sessionResult.token,
            user: serializeUser(user)
        });
    } catch (error) {
        logger.error('register_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error al registrar usuario' });
    }
});

app.post('/api/auth/login', async (req, res) => {
    try {
        const parsed = loginSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return res.status(400).json({ success: false, message: parsed.error.issues[0].message });
        }
        const normalizedEmail = parsed.data.email.toLowerCase().trim();
        const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (!user || !user.passwordHash) {
            return res.status(401).json({ success: false, message: 'Email o contraseña incorrectos.' });
        }

        const isMatch = await bcrypt.compare(parsed.data.password, user.passwordHash);
        if (!isMatch) {
            return res.status(401).json({ success: false, message: 'Email o contraseña incorrectos.' });
        }

        const sessionResult = await attemptCreateSession(user, {
            userAgent: req.headers['user-agent'],
            ipAddress: extractClientIp(req)
        });

        if (sessionResult.limitReached) {
            return res.status(409).json({
                success: false,
                code: 'SESSION_LIMIT_REACHED',
                maxSessions: sessionResult.maxSessions,
                message: `Has alcanzado el límite máximo de ${sessionResult.maxSessions} dispositivos simultáneos. Cierra una sesión activa para continuar.`,
                sessionLimitToken: sessionResult.sessionLimitToken,
                activeSessions: sessionResult.activeSessions
            });
        }

        res.json({
            success: true,
            message: 'Inicio de sesión exitoso',
            token: sessionResult.token,
            session: sessionResult.session,
            user: serializeUser(user)
        });
    } catch (error) {
        logger.error('login_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error al iniciar sesión' });
    }
});

app.post('/api/auth/google', async (req, res) => {
    try {
        const { token, credential, ref } = req.body || {};
        const idToken = token || credential;
        if (!idToken || typeof idToken !== 'string') {
            return res.status(400).json({ success: false, message: 'Token de Google requerido.' });
        }

        const expectedClientId = process.env.GOOGLE_CLIENT_ID || '841725081856-japgunu2lo2im84i33vlq45odjgh4ijt.apps.googleusercontent.com';
        const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
        if (!verifyRes.ok) {
            return res.status(401).json({ success: false, message: 'Token de Google inválido o expirado.' });
        }
        const data = await verifyRes.json();
        if (!data || !data.sub || !data.email) {
            return res.status(401).json({ success: false, message: 'Datos de Google incompletos.' });
        }
        if (data.aud !== expectedClientId) {
            return res.status(401).json({ success: false, message: 'Token de Google no corresponde a esta aplicación.' });
        }

        const normalizedEmail = String(data.email).toLowerCase().trim();
        let user = await prisma.user.findFirst({
            where: {
                OR: [
                    { googleId: String(data.sub) },
                    { email: normalizedEmail }
                ]
            }
        });

        if (user) {
            const patch = {};
            if (!user.googleId) patch.googleId = String(data.sub);
            if (!user.avatar && data.picture) patch.avatar = String(data.picture);
            if (Object.keys(patch).length > 0) {
                user = await prisma.user.update({ where: { id: user.id }, data: patch });
            }
        } else {
            const relation = await resolveRelation(ref, 'user');
            user = await prisma.user.create({
                data: {
                    name: String(data.name || normalizedEmail.split('@')[0]).trim(),
                    email: normalizedEmail,
                    googleId: String(data.sub),
                    avatar: data.picture ? String(data.picture) : null,
                    provider: 'google',
                    role: 'user',
                    referredById: relation.referredById,
                    invitedByRole: relation.invitedByRole,
                    teamDirectorId: relation.teamDirectorId,
                    registeredRole: relation.registeredRole
                }
            });
            mailer.sendWelcomeEmail({
                email: user.email,
                name: user.name
            }).catch((err) => logger.error('welcome_email_google_failed', { error: err.message }));
        }

        const sessionResult = await attemptCreateSession(user, {
            userAgent: req.headers['user-agent'],
            ipAddress: extractClientIp(req)
        });

        if (sessionResult.limitReached) {
            return res.status(409).json({
                success: false,
                code: 'SESSION_LIMIT_REACHED',
                maxSessions: sessionResult.maxSessions,
                message: `Has alcanzado el límite máximo de ${sessionResult.maxSessions} dispositivos simultáneos. Cierra una sesión activa para continuar.`,
                sessionLimitToken: sessionResult.sessionLimitToken,
                activeSessions: sessionResult.activeSessions
            });
        }

        res.json({
            success: true,
            token: sessionResult.token,
            session: sessionResult.session,
            user: serializeUser(user)
        });
    } catch (error) {
        logger.error('google_login_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error al iniciar sesión con Google' });
    }
});

app.post('/api/auth/sessions/revoke-and-login', async (req, res) => {
    try {
        const { sessionLimitToken, sessionId } = req.body || {};
        if (!sessionLimitToken || !sessionId || !isUuid(sessionId)) {
            return res.status(400).json({ success: false, message: 'Datos de sesión inválidos.' });
        }
        const result = await revokeAndCreateSession(sessionLimitToken, sessionId, {
            userAgent: req.headers['user-agent'],
            ipAddress: extractClientIp(req)
        });
        return res.json({
            success: true,
            message: 'Sesión anterior cerrada e inicio de sesión exitoso.',
            token: result.token,
            session: result.session,
            user: result.user
        });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message });
    }
});

app.get('/api/auth/sessions', authMiddleware, async (req, res) => {
    try {
        const sessions = await listActiveSessions(req.user.id, req.user.jti);
        res.json({ success: true, maxSessions: MAX_CONCURRENT_SESSIONS, sessions });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener sesiones activas' });
    }
});

app.delete('/api/auth/sessions', authMiddleware, async (req, res) => {
    try {
        await revokeAllSessions(req.user.id);
        res.json({ success: true, message: 'Se cerraron todas las sesiones.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al cerrar sesiones' });
    }
});

app.delete('/api/auth/sessions/:id', authMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID de sesión inválido' });
        const removed = await revokeSessionById(req.user.id, req.params.id);
        if (!removed) return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
        res.json({ success: true, message: 'Sesión cerrada exitosamente.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al cerrar sesión' });
    }
});

app.post('/api/auth/logout', authMiddleware, async (req, res) => {
    try {
        await revokeSessionByJti(req.user.jti);
        res.json({ success: true, message: 'Sesión cerrada.' });
    } catch {
        res.status(500).json({ success: false, message: 'Error al cerrar sesión' });
    }
});

app.post('/api/auth/forgot-password', async (req, res) => {
    try {
        const email = String((req.body && req.body.email) || '').toLowerCase().trim();
        if (!email) return res.status(400).json({ success: false, message: 'Ingresa tu correo electrónico.' });

        const user = await prisma.user.findUnique({ where: { email } });
        if (user) {
            const token = await issuePasswordToken(user.id, 60 * 60 * 1000);
            const resetUrl = `${APP_URL}/reset-password.html?token=${token}`;
            await mailer.sendPasswordResetEmail({ email: user.email, name: user.name, resetUrl })
                .catch((err) => logger.error('forgot_password_email_failed', { error: err.message }));
        }
        res.json({ success: true, message: 'Si el correo está registrado, recibirás un enlace para restablecer tu contraseña.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error procesando solicitud' });
    }
});

app.post('/api/auth/reset-password', async (req, res) => {
    try {
        const { token, newPassword, password } = req.body || {};
        const nextPass = newPassword || password;
        if (!token || !nextPass || String(nextPass).length < 6) {
            return res.status(400).json({ success: false, message: 'Token válido y contraseña mínima de 6 caracteres requeridos.' });
        }
        const user = await prisma.user.findFirst({
            where: {
                resetPasswordToken: String(token),
                resetPasswordExpires: { gt: new Date() }
            }
        });
        if (!user) {
            return res.status(400).json({ success: false, message: 'El enlace es inválido o ha expirado.' });
        }
        const passwordHash = await bcrypt.hash(String(nextPass), 12);
        await prisma.user.update({
            where: { id: user.id },
            data: { passwordHash, resetPasswordToken: null, resetPasswordExpires: null }
        });
        await revokeAllSessions(user.id);
        res.json({ success: true, message: 'Contraseña actualizada exitosamente. Ya puedes iniciar sesión.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error restableciendo contraseña' });
    }
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
        res.json({ success: true, user: serializeUser(user) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener perfil' });
    }
});

app.put('/api/auth/me', authMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });

        const { name, lastName, phone, country, city, birthDate, currentPassword, newPassword } = req.body || {};
        const data = {};
        if (name) data.name = String(name).trim();
        if (lastName !== undefined) data.lastName = String(lastName).trim();
        if (phone !== undefined) data.phone = String(phone).trim();
        if (country !== undefined) data.country = String(country).trim();
        if (city !== undefined) data.city = String(city).trim();
        if (birthDate !== undefined) data.birthDate = String(birthDate).trim();

        let passwordChanged = false;
        if (currentPassword && newPassword) {
            if (String(newPassword).length < 6) {
                return res.status(400).json({ success: false, message: 'La nueva contraseña debe tener al menos 6 caracteres.' });
            }
            const ok = user.passwordHash && await bcrypt.compare(String(currentPassword), user.passwordHash);
            if (!ok) {
                return res.status(400).json({ success: false, message: 'La contraseña actual es incorrecta.' });
            }
            data.passwordHash = await bcrypt.hash(String(newPassword), 12);
            passwordChanged = true;
        }

        const updated = await prisma.user.update({ where: { id: user.id }, data });
        if (passwordChanged) {
            await revokeAllSessions(user.id, req.user.jti);
        }

        res.json({ success: true, message: 'Perfil actualizado exitosamente', user: serializeUser(updated) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al actualizar perfil' });
    }
});

app.get('/api/auth/check-access', authMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
        const hasMembership = userHasActiveMembership(user);
        const hasAccess = user.role === 'admin' || hasMembership;
        res.json({
            success: true,
            hasAccess,
            hasMembership,
            role: user.role,
            membershipPlan: user.membershipPlan,
            membershipExpiresAt: user.membershipExpiresAt,
            progress: user.progress || {}
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error verificando acceso' });
    }
});

app.get('/api/auth/progress', authMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.user.id },
            select: { progress: true }
        });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
        res.json({ success: true, progress: user.progress || {} });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo progreso' });
    }
});

app.post('/api/auth/progress', authMiddleware, async (req, res) => {
    try {
        const { courseId, progressData } = req.body || {};
        if (!courseId || typeof courseId !== 'string' || !courseId.trim()) {
            return res.status(400).json({ success: false, message: 'courseId requerido.' });
        }
        if (!progressData || typeof progressData !== 'object' || Array.isArray(progressData)) {
            return res.status(400).json({ success: false, message: 'progressData inválido.' });
        }
        const user = await prisma.user.findUnique({
            where: { id: req.user.id },
            select: { progress: true }
        });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
        const currentProgress = (user.progress && typeof user.progress === 'object' && !Array.isArray(user.progress))
            ? user.progress
            : {};
        const nextProgress = { ...currentProgress, [courseId.trim()]: progressData };
        await prisma.user.update({
            where: { id: req.user.id },
            data: { progress: nextProgress }
        });
        res.json({ success: true, progress: nextProgress });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error guardando progreso' });
    }
});

// ── Settings, Banners, Landing Config ──────────────────────────
app.get('/api/settings', async (req, res) => {
    try {
        let settings = await prisma.settings.findFirst();
        if (!settings) settings = await prisma.settings.create({ data: {} });
        res.json({ success: true, settings: await resolveSettingsMedia(settings) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener configuración' });
    }
});

app.get('/api/admin/settings', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        let settings = await prisma.settings.findFirst();
        if (!settings) settings = await prisma.settings.create({ data: {} });
        res.json({ success: true, settings: await resolveSettingsMedia(settings) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener configuración' });
    }
});

app.put('/api/admin/settings', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        let settings = await prisma.settings.findFirst();
        const b = req.body || {};
        const data = { updatedAt: new Date() };
        if (b.presentationVideoUrl !== undefined) data.presentationVideoUrl = String(b.presentationVideoUrl);
        if (b.presentationVideoTitle !== undefined) data.presentationVideoTitle = String(b.presentationVideoTitle);
        if (b.companyName !== undefined) data.companyName = String(b.companyName);
        if (b.logoUrl !== undefined) data.logoUrl = normalizeStoredImageRef(b.logoUrl);
        if (b.membershipOfferBannerText !== undefined) data.membershipOfferBannerText = String(b.membershipOfferBannerText);
        if (b.membershipOfferDurationHours !== undefined) data.membershipOfferDurationHours = Math.max(0, Math.min(168, Number(b.membershipOfferDurationHours) || 0));
        if (b.membershipOfferDurationMinutes !== undefined) data.membershipOfferDurationMinutes = Math.max(0, Math.min(59, Number(b.membershipOfferDurationMinutes) || 0));
        if (b.membershipShowFaq !== undefined) data.membershipShowFaq = Boolean(b.membershipShowFaq);
        if (b.membershipOfferEndsAt !== undefined) data.membershipOfferEndsAt = b.membershipOfferEndsAt ? new Date(b.membershipOfferEndsAt) : null;

        settings = settings
            ? await prisma.settings.update({ where: { id: settings.id }, data })
            : await prisma.settings.create({ data });
        res.json({ success: true, settings: await resolveSettingsMedia(settings) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error guardando configuración' });
    }
});

app.get('/api/banners', async (req, res) => {
    try {
        const banners = await prisma.banner.findMany({ where: { isActive: true }, orderBy: { order: 'asc' } });
        res.json({ success: true, banners: await Promise.all(banners.map(resolveBannerMedia)) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener banners' });
    }
});

app.get('/api/admin/banners', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const banners = await prisma.banner.findMany({ orderBy: { order: 'asc' } });
        res.json({ success: true, banners: await Promise.all(banners.map(resolveBannerMedia)) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener banners' });
    }
});

app.post('/api/admin/banners', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { title, subtitle, imageUrl, linkUrl, order, isActive } = req.body || {};
        if (!imageUrl) return res.status(400).json({ success: false, message: 'imageUrl es requerido' });
        const normalizedImageUrl = normalizeStoredImageRef(imageUrl);
        const banner = await prisma.banner.create({
            data: {
                title: String(title || ''),
                subtitle: String(subtitle || ''),
                imageUrl: normalizedImageUrl,
                linkUrl: String(linkUrl || ''),
                order: Number(order || 0),
                isActive: isActive !== undefined ? Boolean(isActive) : true
            }
        });
        res.status(201).json({ success: true, banner: await resolveBannerMedia(banner) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando banner' });
    }
});

app.put('/api/admin/banners/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const b = req.body || {};
        const data = { updatedAt: new Date() };
        if (b.title !== undefined) data.title = String(b.title);
        if (b.subtitle !== undefined) data.subtitle = String(b.subtitle);
        if (b.imageUrl !== undefined) data.imageUrl = normalizeStoredImageRef(b.imageUrl);
        if (b.linkUrl !== undefined) data.linkUrl = String(b.linkUrl);
        if (b.order !== undefined) data.order = Number(b.order || 0);
        if (b.isActive !== undefined) data.isActive = Boolean(b.isActive);
        const banner = await prisma.banner.update({ where: { id: req.params.id }, data });
        res.json({ success: true, banner: await resolveBannerMedia(banner) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando banner' });
    }
});

app.delete('/api/admin/banners/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.banner.delete({ where: { id: req.params.id } });
        res.json({ success: true, message: 'Banner eliminado' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando banner' });
    }
});

app.get('/api/landing-config', async (req, res) => {
    try {
        let config = await prisma.landingConfig.findFirst();
        if (!config) config = await prisma.landingConfig.create({ data: {} });
        res.json({ success: true, config: serializeLandingConfig(config) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo landing config' });
    }
});

async function handleSaveLandingConfig(req, res) {
    try {
        let config = await prisma.landingConfig.findFirst();
        const b = req.body || {};
        const data = { updatedAt: new Date() };
        for (const key of ['heroTitle', 'heroSubtitle', 'featuresTitle', 'featuresSubtitle', 'faqTitle', 'faqSubtitle', 'guaranteeTitle', 'guaranteeDescription', 'guaranteeIcon']) {
            if (b[key] !== undefined) data[key] = String(b[key]);
        }
        for (const key of ['heroTrustItems', 'features', 'faqs']) {
            if (Array.isArray(b[key])) data[key] = b[key];
        }
        config = config
            ? await prisma.landingConfig.update({ where: { id: config.id }, data })
            : await prisma.landingConfig.create({ data });
        res.json({ success: true, config: serializeLandingConfig(config) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error guardando landing config' });
    }
}

app.put('/api/admin/landing-config', authMiddleware, adminMiddleware, handleSaveLandingConfig);
app.put('/api/landing-config', authMiddleware, adminMiddleware, handleSaveLandingConfig);

// ── Documentos legales ─────────────────────────────────────────
const sendLegal = (fn) => async (req, res) => {
    try {
        const result = await fn(req);
        res.status(result.status).json(result.body);
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error', error: error.message });
    }
};
// Sello de pago de la página de Membresía. Solo entrega la imagen que guardó el administrador.
app.get('/api/public/payment-seal', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const value = String((await getLegalDocument('membresia_sello')).body.document?.content || '').trim();
        if (/^https:\/\/\S+$/i.test(value)) return res.redirect(value);
        if (/^[\w\-./ ]+\.(png|jpe?g|webp)$/i.test(value) && !value.includes('..') && isR2Configured()) {
            return res.redirect((await getPresignedReadUrl(value.replace(/^\/+/, ''))).url);
        }
    } catch (error) {
        logger.error('payment_seal_error', { message: error.message });
    }
    res.redirect('/img/sello-pago.png');
});

app.get('/api/legal/:key', sendLegal((req) => getLegalDocument(req.params.key)));
app.get('/api/admin/legal', authMiddleware, adminMiddleware, sendLegal(() => listLegalDocuments()));
app.put('/api/admin/legal/:key', authMiddleware, adminMiddleware, sendLegal((req) => saveLegalDocument(req.params.key, req.body && req.body.content)));

// ── Membresías y Stripe Checkout / Portal ──────────────────────
app.get('/api/memberships', async (req, res) => {
    try {
        const list = await prisma.membership.findMany({ where: { isActive: true }, orderBy: [{ order: 'asc' }, { price: 'asc' }] });
        res.json({ success: true, memberships: list.map(serializeMembership) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener membresías' });
    }
});

app.get('/api/admin/memberships', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const list = await prisma.membership.findMany({ orderBy: [{ order: 'asc' }, { createdAt: 'desc' }] });
        res.json({ success: true, memberships: list.map(serializeMembership) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener membresías' });
    }
});

app.post('/api/admin/memberships', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const b = req.body || {};
        if (!b.name || b.price === undefined) return res.status(400).json({ success: false, message: 'Nombre y precio son requeridos' });
        const rec = await prisma.membership.create({
            data: {
                name: String(b.name).trim(),
                planType: b.planType || null,
                description: String(b.description || ''),
                price: Number(b.price),
                currency: String(b.currency || 'USD').toUpperCase(),
                durationDays: Number(b.durationDays ?? 30),
                stripePriceId: b.stripePriceId ? String(b.stripePriceId).trim() : null,
                badge: String(b.badge || ''),
                color: String(b.color || '#7C3AED'),
                buttonColor: String(b.buttonColor || '#7C3AED'),
                buttonText: String(b.buttonText || '').trim().slice(0, 60),
                maxConcurrentStreams: Math.min(3, Math.max(1, Math.round(Number(b.maxConcurrentStreams) || 3))),
                icon: String(b.icon || '🚀'),
                features: Array.isArray(b.features) ? b.features.map(String) : [],
                sellerCommission: Number(b.sellerCommission || 0),
                isActive: b.isActive !== undefined ? Boolean(b.isActive) : true,
                order: Number(b.order || 0)
            }
        });
        res.status(201).json({ success: true, membership: serializeMembership(rec) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando membresía' });
    }
});

app.put('/api/admin/memberships/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const b = req.body || {};
        const data = { updatedAt: new Date() };
        if (b.name !== undefined) data.name = String(b.name).trim();
        if (b.planType !== undefined) data.planType = b.planType || null;
        if (b.description !== undefined) data.description = String(b.description);
        if (b.price !== undefined) data.price = Number(b.price);
        if (b.currency !== undefined) data.currency = String(b.currency).toUpperCase();
        if (b.durationDays !== undefined) data.durationDays = Number(b.durationDays);
        if (b.stripePriceId !== undefined) data.stripePriceId = b.stripePriceId ? String(b.stripePriceId).trim() : null;
        if (b.badge !== undefined) data.badge = String(b.badge);
        if (b.color !== undefined) data.color = String(b.color);
        if (b.buttonColor !== undefined) data.buttonColor = String(b.buttonColor);
        if (b.buttonText !== undefined) data.buttonText = String(b.buttonText || '').trim().slice(0, 60);
        if (b.maxConcurrentStreams !== undefined) data.maxConcurrentStreams = Math.min(3, Math.max(1, Math.round(Number(b.maxConcurrentStreams) || 3)));
        if (b.icon !== undefined) data.icon = String(b.icon);
        if (Array.isArray(b.features)) data.features = b.features.map(String);
        if (b.sellerCommission !== undefined) data.sellerCommission = Number(b.sellerCommission);
        if (b.isActive !== undefined) data.isActive = Boolean(b.isActive);
        if (b.order !== undefined) data.order = Number(b.order);
        const rec = await prisma.membership.update({ where: { id: req.params.id }, data });
        res.json({ success: true, membership: serializeMembership(rec) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando membresía' });
    }
});

app.delete('/api/admin/memberships/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.membership.delete({ where: { id: req.params.id } });
        res.json({ success: true, message: 'Membresía eliminada' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando membresía' });
    }
});

// Stripe Checkout Session (reemplaza Izipay)
app.post('/api/stripe/create-checkout-session', authMiddleware, async (req, res) => {
    try {
        const { membershipId, priceId, price_id, couponCode } = req.body || {};
        const lookupPriceId = String(priceId || price_id || '').trim();
        if ((!membershipId || !isUuid(membershipId)) && !lookupPriceId) {
            return res.status(400).json({ success: false, message: 'Plan de membresía inválido.' });
        }
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        const membership = (membershipId && isUuid(membershipId))
            ? await prisma.membership.findUnique({ where: { id: membershipId } })
            : await prisma.membership.findUnique({ where: { stripePriceId: lookupPriceId } });
        if (!membership) return res.status(404).json({ success: false, message: 'Plan no encontrado.' });

        const originUrl = req.headers.origin || `${req.protocol}://${req.get('host')}`;
        const result = await stripeLib.createCheckoutSession({ user, membership, couponCode, originUrl });
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message });
    }
});

app.get('/api/stripe/session-status', authMiddleware, async (req, res) => {
    try {
        const sessionId = String(req.query.session_id || '').trim();
        if (!sessionId) return res.status(400).json({ success: false, message: 'session_id requerido.' });
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });

        let stripeStatus = 'unknown';
        try {
            const stripe = stripeLib.getStripeClient();
            const cs = await stripe.checkout.sessions.retrieve(sessionId);
            stripeStatus = cs.payment_status || cs.status;
        } catch {
            // Si aún no hay STRIPE_SECRET_KEY, se reporta el estado local del usuario
        }

        return res.json({
            success: true,
            stripeStatus,
            user: serializeUser(user)
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/stripe/customer-portal', authMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        const originUrl = req.headers.origin || `${req.protocol}://${req.get('host')}`;
        const result = await stripeLib.createBillingPortalSession({ user, returnUrl: originUrl });
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message });
    }
});

// ── Cupones ────────────────────────────────────────────────────
app.get('/api/admin/coupons', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const list = await prisma.coupon.findMany({ include: { memberships: true }, orderBy: { createdAt: 'desc' } });
        res.json({ success: true, coupons: list.map(serializeCoupon) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo cupones' });
    }
});

app.post('/api/admin/coupons', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const b = req.body || {};
        const code = normalizeCouponCode(b.code);
        if (!code) return res.status(400).json({ success: false, message: 'Código de cupón requerido' });
        const rec = await prisma.coupon.create({
            data: {
                code,
                description: String(b.description || ''),
                type: b.type === 'fixed' ? 'fixed' : 'percent',
                value: Number(b.value || 0),
                currency: String(b.currency || 'USD').toUpperCase(),
                startsAt: b.startsAt ? new Date(b.startsAt) : null,
                endsAt: b.endsAt ? new Date(b.endsAt) : null,
                isActive: b.isActive !== undefined ? Boolean(b.isActive) : true,
                maxRedemptions: Number(b.maxRedemptions || 0),
                perUserLimit: Number(b.perUserLimit || 0),
                memberships: Array.isArray(b.applicableMembershipIds) && b.applicableMembershipIds.length
                    ? { create: b.applicableMembershipIds.filter(isUuid).map((membershipId) => ({ membershipId })) }
                    : undefined
            },
            include: { memberships: true }
        });
        res.status(201).json({ success: true, coupon: serializeCoupon(rec) });
    } catch (error) {
        if (error.code === 'P2002') return res.status(409).json({ success: false, message: 'Ese código de cupón ya existe' });
        res.status(500).json({ success: false, message: 'Error creando cupón' });
    }
});

app.put('/api/admin/coupons/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const b = req.body || {};
        const data = { updatedAt: new Date() };
        if (b.code !== undefined) data.code = normalizeCouponCode(b.code);
        if (b.description !== undefined) data.description = String(b.description);
        if (b.type !== undefined) data.type = b.type === 'fixed' ? 'fixed' : 'percent';
        if (b.value !== undefined) data.value = Number(b.value);
        if (b.currency !== undefined) data.currency = String(b.currency).toUpperCase();
        if (b.startsAt !== undefined) data.startsAt = b.startsAt ? new Date(b.startsAt) : null;
        if (b.endsAt !== undefined) data.endsAt = b.endsAt ? new Date(b.endsAt) : null;
        if (b.isActive !== undefined) data.isActive = Boolean(b.isActive);
        if (b.maxRedemptions !== undefined) data.maxRedemptions = Number(b.maxRedemptions || 0);
        if (b.perUserLimit !== undefined) data.perUserLimit = Number(b.perUserLimit || 0);

        const rec = await prisma.$transaction(async (tx) => {
            if (Array.isArray(b.applicableMembershipIds)) {
                await tx.couponMembership.deleteMany({ where: { couponId: req.params.id } });
                if (b.applicableMembershipIds.length) {
                    await tx.couponMembership.createMany({
                        data: b.applicableMembershipIds.filter(isUuid).map((membershipId) => ({ couponId: req.params.id, membershipId }))
                    });
                }
            }
            return tx.coupon.update({ where: { id: req.params.id }, data, include: { memberships: true } });
        });
        res.json({ success: true, coupon: serializeCoupon(rec) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando cupón' });
    }
});

app.delete('/api/admin/coupons/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.coupon.delete({ where: { id: req.params.id } });
        res.json({ success: true, message: 'Cupón eliminado' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando cupón' });
    }
});

// Público: quien compra por primera vez aún no tiene cuenta. Con límite de intentos por IP
// para que no se puedan adivinar códigos.
// Límite de intentos por IP (nginx entrega la real en X-Real-IP)
function rateLimit(max, windowMs) {
    const attempts = new Map();
    return (req, res, next) => {
        const ip = req.headers['x-real-ip'] || req.socket.remoteAddress || '';
        const now = Date.now();
        if (attempts.size > 5000) attempts.clear();
        let entry = attempts.get(ip);
        if (!entry || now > entry.until) attempts.set(ip, entry = { count: 0, until: now + windowMs });
        if (++entry.count > max) return res.status(429).json({ success: false, message: 'Demasiados intentos. Espera unos minutos.' });
        next();
    };
}
const couponRateLimit = rateLimit(30, 10 * 60 * 1000);

app.post('/api/coupons/validate', couponRateLimit, async (req, res) => {
    try {
        const { code, membershipId } = req.body || {};
        if (!normalizeCouponCode(code)) return res.status(400).json({ success: false, message: 'Ingresa un cupón' });
        if (!membershipId || !isUuid(membershipId)) return res.status(400).json({ success: false, message: 'Plan requerido' });

        const membership = await prisma.membership.findUnique({ where: { id: membershipId } });
        if (!membership) return res.status(404).json({ success: false, message: 'Plan no encontrado' });

        let userId = null;
        try {
            const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
            if (token) userId = jwt.verify(token, JWT_SECRET).id || null;
        } catch (_) { /* sesión vencida: se valida como visitante */ }
        if (userId && !isUuid(userId)) userId = null;

        const result = await evaluateCoupon({ code, membership, userId });
        if (!result.ok) return res.status(result.status).json({ success: false, message: result.message });
        const { coupon, calc } = result;

        res.json({
            success: true,
            coupon: { code: coupon.code, description: coupon.description, type: coupon.type, value: Number(coupon.value), currency: coupon.currency },
            pricing: { currency: membership.currency, original: round2(calc.original), discount: round2(calc.discount), final: round2(calc.final) }
        });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Error validando cupón' });
    }
});

// ── Usuarios (Admin) ───────────────────────────────────────────
app.get('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const users = await prisma.user.findMany({ orderBy: { createdAt: 'desc' }, include: { taxProfile: { select: { id: true } } } });
        res.json({ success: true, users: users.map((u) => ({ ...serializeUser(u), taxCompleted: Boolean(u.taxProfile) })) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo usuarios' });
    }
});

app.post('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { name, lastName, email, password, role, permissions, canCreate, canEdit } = req.body || {};
        if (!name || !email || !password) return res.status(400).json({ success: false, message: 'Nombre, email y contraseña requeridos' });
        const normalizedEmail = String(email).toLowerCase().trim();
        const exists = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (exists) return res.status(409).json({ success: false, message: 'Email ya registrado' });

        const targetRole = ['user', 'admin', 'vendedor', 'director'].includes(role) ? role : 'user';
        const relation = targetRole === 'admin' ? {} : await companyRelation(targetRole);
        const passwordHash = await bcrypt.hash(String(password), 12);
        const user = await prisma.user.create({
            data: {
                name: String(name).trim(),
                lastName: lastName ? String(lastName).trim() : null,
                email: normalizedEmail,
                passwordHash,
                role: targetRole,
                sellerCode: targetRole === 'vendedor' ? await generateUniqueCode('TB') : (targetRole === 'director' ? await generateUniqueCode('TD') : null),
                permissions: Array.isArray(permissions) ? permissions : [],
                canCreate: canCreate !== undefined ? Boolean(canCreate) : true,
                canEdit: canEdit !== undefined ? Boolean(canEdit) : true,
                ...relation
            }
        });
        res.status(201).json({ success: true, user: serializeUser(user) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando usuario' });
    }
});

async function handleAdminUpdateUser(req, res) {
    try {
        const userId = req.params.id || req.query.id;
        if (!isUuid(userId)) {
            return res.status(400).json({ success: false, message: 'ID de usuario inválido' });
        }
        const existing = await prisma.user.findUnique({ where: { id: userId } });
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
        }

        const {
            password, name, lastName, email, phone, country,
            role, permissions, canCreate, canEdit, sellerCommission, sellerCode
        } = req.body || {};

        const data = {};
        let passwordChanged = false;

        if (password !== undefined && password !== '') {
            if (String(password).length < 6) {
                return res.status(400).json({ success: false, message: 'La contraseña debe tener al menos 6 caracteres' });
            }
            data.passwordHash = await bcrypt.hash(String(password), 12);
            passwordChanged = true;
        }
        if (name !== undefined) data.name = String(name).trim();
        if (lastName !== undefined) data.lastName = lastName === null ? null : String(lastName).trim();
        if (phone !== undefined) data.phone = phone === null ? null : String(phone).trim();
        if (country !== undefined) data.country = country === null ? null : String(country).trim();
        if (role !== undefined && ['user', 'admin', 'vendedor', 'director'].includes(role)) {
            data.role = role;
        }
        if (Array.isArray(permissions)) data.permissions = permissions;
        if (canCreate !== undefined) data.canCreate = Boolean(canCreate);
        if (canEdit !== undefined) data.canEdit = Boolean(canEdit);
        if (sellerCommission !== undefined && !Number.isNaN(Number(sellerCommission))) {
            data.sellerCommission = Number(sellerCommission);
        }

        if (email !== undefined) {
            const normalizedEmail = String(email).toLowerCase().trim();
            if (!normalizedEmail) {
                return res.status(400).json({ success: false, message: 'Correo electrónico inválido' });
            }
            if (normalizedEmail !== existing.email) {
                const emailTaken = await prisma.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } });
                if (emailTaken) {
                    return res.status(409).json({ success: false, message: 'El correo electrónico ya está registrado' });
                }
                data.email = normalizedEmail;
            }
        }

        if (sellerCode !== undefined) {
            const trimmedCode = String(sellerCode || '').trim().toUpperCase();
            if (trimmedCode) {
                const codeInUse = await prisma.user.findFirst({
                    where: { sellerCode: trimmedCode, NOT: { id: userId } },
                    select: { id: true }
                });
                if (codeInUse) {
                    return res.status(400).json({ success: false, message: `El código de vendedor "${trimmedCode}" ya está en uso` });
                }
                data.sellerCode = trimmedCode;
            } else {
                data.sellerCode = null;
            }
        }

        const updated = await prisma.user.update({ where: { id: userId }, data });
        if (passwordChanged) {
            await revokeAllSessions(userId);
        }
        res.json({ success: true, message: 'Usuario actualizado', user: serializeUser(updated) });
    } catch (error) {
        logger.error('admin_update_user_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error actualizando usuario' });
    }
}

app.put('/api/admin/users', authMiddleware, adminMiddleware, handleAdminUpdateUser);
app.put('/api/admin/users/:id', authMiddleware, adminMiddleware, handleAdminUpdateUser);

app.delete('/api/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const userId = req.params.id;
        if (!isUuid(userId)) return res.status(400).json({ success: false, message: 'ID inválido' });
        if (userId === req.user.id) {
            return res.status(400).json({ success: false, message: 'No puedes eliminar tu propia cuenta de administrador.' });
        }
        await prisma.user.delete({ where: { id: userId } });
        res.json({ success: true, message: 'Usuario eliminado' });
    } catch (error) {
        if (error && error.code === 'P2003') {
            return res.status(409).json({ success: false, message: 'Tiene pagos o comisiones registrados: no se puede eliminar. Revoca su membresía en su lugar.' });
        }
        if (error && error.code === 'P2025') {
            return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
        }
        res.status(500).json({ success: false, message: 'Error eliminando usuario' });
    }
});

app.put('/api/admin/users/:id/membership', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const { membershipId, durationDays, expiresOn, revoke, action } = req.body || {};
        if (revoke === true || action === 'revoke') {
            const updated = await prisma.user.update({
                where: { id: req.params.id },
                data: { activeMembershipId: null, membershipPlan: null, membershipExpiresAt: null, membershipAutoRenew: false }
            });
            return res.json({ success: true, user: serializeUser(updated) });
        }
        if (!membershipId || !isUuid(membershipId)) return res.status(400).json({ success: false, message: 'Plan requerido' });
        const membership = await prisma.membership.findUnique({ where: { id: membershipId } });
        if (!membership) return res.status(404).json({ success: false, message: 'Plan no encontrado' });

        const rawDays = durationDays !== undefined ? Number(durationDays) : Number(membership.durationDays || 0);
        // Fecha elegida por el administrador (fin del día, hora de Perú) o duración del plan desde hoy
        let expiresAt = rawDays === 0
            ? new Date('2099-12-31T23:59:59.000Z')
            : new Date(Date.now() + rawDays * 24 * 60 * 60 * 1000);
        if (expiresOn) {
            expiresAt = new Date(`${String(expiresOn)}T23:59:59-05:00`);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(String(expiresOn)) || Number.isNaN(expiresAt.getTime())) {
                return res.status(400).json({ success: false, message: 'Fecha de vencimiento no válida.' });
            }
        }
        const updated = await prisma.user.update({
            where: { id: req.params.id },
            data: { activeMembershipId: membership.id, membershipPlan: membership.name, membershipExpiresAt: expiresAt }
        });
        res.json({ success: true, user: serializeUser(updated) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando membresía' });
    }
});

app.get('/api/admin-users/transactions', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const list = await prisma.transaction.findMany({
            include: { user: { select: { id: true, name: true, lastName: true, email: true, role: true } } },
            orderBy: { createdAt: 'desc' }
        });
        const transactions = list.map((t) => ({
            ...serializeTransaction(t),
            held: isHeld(t),
            userId: t.user ? { _id: t.user.id, id: t.user.id, name: t.user.name, lastName: t.user.lastName, email: t.user.email, role: t.user.role } : null
        }));
        res.json({ success: true, transactions });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo transacciones' });
    }
});

app.get('/api/admin-users/withdrawals', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const list = await prisma.transaction.findMany({
            where: { type: 'withdrawal' },
            include: { user: { include: { taxProfile: { select: { id: true } } } } },
            orderBy: { createdAt: 'desc' }
        });
        const balances = new Map();
        for (const id of new Set(list.map((t) => t.userId))) balances.set(id, await getBalance(id));
        const withdrawals = list.map((t) => ({
            ...serializeTransaction(t),
            userId: t.user ? {
                _id: t.user.id, id: t.user.id, name: t.user.name, lastName: t.user.lastName, email: t.user.email, role: t.user.role,
                taxCompleted: Boolean(t.user.taxProfile), payout: serializePayout(t.user), ...balances.get(t.userId)
            } : null
        }));
        res.json({ success: true, withdrawals });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo retiros' });
    }
});

app.put('/api/admin-users/withdrawals', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { transactionId, status } = req.body || {};
        if (!isUuid(transactionId) || !['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: 'Datos de retiro inválidos' });
        }
        const found = await prisma.transaction.findUnique({ where: { id: transactionId } });
        if (!found || found.type !== 'withdrawal') return res.status(404).json({ success: false, message: 'Retiro no encontrado' });

        const error = await prisma.$transaction(async (tx) => {
            await lockAccount(tx, found.userId);
            const trans = await tx.transaction.findUnique({ where: { id: found.id } });
            if (trans.status !== 'pending') return 'La solicitud ya fue procesada';
            if (status === 'approved') {
                const seller = await tx.user.findUnique({ where: { id: trans.userId }, include: { taxProfile: { select: { id: true } } } });
                if (!seller.taxProfile) return 'Falta su información fiscal (TAX).';
                if (!serializePayout(seller)) return 'Falta que registre sus datos de cobro.';
                const { balance, held } = await getBalance(seller.id, tx);
                if (Number(trans.amount) > balance - held) return 'El saldo disponible ya no alcanza (hubo un reembolso o hay comisiones en Saldo Pendiente).';
                await tx.user.update({ where: { id: seller.id }, data: { sellerBalance: { decrement: trans.amount } } });
            }
            await tx.transaction.update({ where: { id: trans.id }, data: { status } });
            return null;
        });
        if (error) return res.status(400).json({ success: false, message: error });
        res.json({ success: true, message: 'Retiro actualizado' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error procesando retiro' });
    }
});

// ── Categorías ─────────────────────────────────────────────────
app.get('/api/categories', async (req, res) => {
    try {
        const list = await prisma.category.findMany({ orderBy: { name: 'asc' } });
        res.json({ success: true, categories: list.map(serializeCategory) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo categorías' });
    }
});

app.get('/api/admin/categories', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const list = await prisma.category.findMany({ orderBy: { name: 'asc' } });
        res.json({ success: true, categories: list.map(serializeCategory) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo categorías' });
    }
});

app.post('/api/admin/categories', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ success: false, message: 'Nombre requerido' });
        const cat = await prisma.category.create({ data: { name } });
        res.status(201).json({ success: true, category: serializeCategory(cat) });
    } catch (error) {
        if (error.code === 'P2002') return res.status(409).json({ success: false, message: 'La categoría ya existe' });
        res.status(500).json({ success: false, message: 'Error creando categoría' });
    }
});

app.put('/api/admin/categories/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ success: false, message: 'Nombre requerido' });
        const cat = await prisma.category.update({ where: { id: req.params.id }, data: { name, updatedAt: new Date() } });
        res.json({ success: true, category: serializeCategory(cat) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando categoría' });
    }
});

app.delete('/api/admin/categories/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.category.delete({ where: { id: req.params.id } });
        res.json({ success: true, message: 'Categoría eliminada' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando categoría' });
    }
});

// ── Series, capítulos, episodios y reproducción Bunny Stream ───
const courseInclude = {
    chapters: {
        orderBy: { order: 'asc' },
        include: { episodes: { orderBy: { order: 'asc' } } }
    }
};

function isAdminRequest(req) {
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ')) return false;
    try {
        return jwt.verify(h.split(' ')[1], JWT_SECRET).role === 'admin';
    } catch {
        return false;
    }
}

app.get('/api/courses', async (req, res) => {
    try {
        const list = await prisma.course.findMany({ include: courseInclude, orderBy: [{ order: 'asc' }, { createdAt: 'desc' }] });
        const includeAdminFields = isAdminRequest(req);
        res.json({ success: true, courses: await Promise.all(list.map((c) => resolveCourseMedia(c, { includeAdminFields }))) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo series' });
    }
});

app.get('/api/courses/featured', async (req, res) => {
    try {
        const list = await prisma.course.findMany({ where: { featured: true }, include: courseInclude, orderBy: { order: 'asc' } });
        res.json({ success: true, courses: await Promise.all(list.map((c) => resolveCourseMedia(c))) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo series destacadas' });
    }
});

app.get('/api/courses/:id', async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(404).json({ success: false, message: 'Serie no encontrada' });
        const course = await prisma.course.findUnique({ where: { id: req.params.id }, include: courseInclude });
        if (!course) return res.status(404).json({ success: false, message: 'Serie no encontrada' });
        const includeAdminFields = isAdminRequest(req);
        res.json({ success: true, course: await resolveCourseMedia(course, { includeAdminFields }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error obteniendo la serie' });
    }
});

app.post('/api/courses', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const b = req.body || {};
        if (!b.name || !b.category) return res.status(400).json({ success: false, message: 'Nombre y categoría requeridos' });
        const cat = await prisma.category.findUnique({ where: { name: String(b.category).trim() } });
        const bunnyInfo = extractBunnyVideoInfo(b.bunnyTrailerVideoId || b.videoUrl);
        const course = await prisma.course.create({
            data: {
                name: String(b.name).trim(),
                category: String(b.category).trim(),
                categoryId: cat ? cat.id : null,
                especializacion: ['basico', 'intermedio', 'avanzado'].includes(b.especializacion) ? b.especializacion : 'basico',
                order: Number(b.order || 0),
                thumbnail: normalizeStoredImageRef(b.thumbnail || '/images/default-course.jpg'),
                description: b.description ? String(b.description) : null,
                videoUrl: b.videoUrl ? String(b.videoUrl) : null,
                bunnyLibraryId: bunnyInfo ? bunnyInfo.libraryId : null,
                bunnyTrailerVideoId: bunnyInfo ? bunnyInfo.videoId : null,
                featured: Boolean(b.featured)
            },
            include: courseInclude
        });
        res.status(201).json({ success: true, course: await resolveCourseMedia(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando la serie' });
    }
});

app.put('/api/courses/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const b = req.body || {};
        const data = { updatedAt: new Date() };
        if (b.name !== undefined) data.name = String(b.name).trim();
        if (b.category !== undefined) {
            data.category = String(b.category).trim();
            const cat = await prisma.category.findUnique({ where: { name: data.category } });
            data.categoryId = cat ? cat.id : null;
        }
        if (b.especializacion !== undefined && ['basico', 'intermedio', 'avanzado'].includes(b.especializacion)) data.especializacion = b.especializacion;
        if (b.order !== undefined) data.order = Number(b.order || 0);
        if (b.thumbnail !== undefined) data.thumbnail = normalizeStoredImageRef(b.thumbnail);
        if (b.description !== undefined) data.description = b.description ? String(b.description) : null;
        if (b.videoUrl !== undefined) data.videoUrl = b.videoUrl ? String(b.videoUrl) : null;
        if (b.featured !== undefined) data.featured = Boolean(b.featured);
        if (b.bunnyTrailerVideoId !== undefined) {
            const info = extractBunnyVideoInfo(b.bunnyTrailerVideoId);
            data.bunnyTrailerVideoId = info ? info.videoId : null;
            data.bunnyLibraryId = info ? info.libraryId : null;
        }
        const course = await prisma.course.update({ where: { id: req.params.id }, data, include: courseInclude });
        res.json({ success: true, course: await resolveCourseMedia(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando la serie' });
    }
});

app.delete('/api/courses/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.course.delete({ where: { id: req.params.id } });
        res.json({ success: true, message: 'Serie eliminada' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando la serie' });
    }
});

app.post('/api/courses/:id/chapters', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const { title, description, order } = req.body || {};
        if (!title) return res.status(400).json({ success: false, message: 'Título requerido' });
        const count = await prisma.chapter.count({ where: { courseId: req.params.id } });
        await prisma.chapter.create({
            data: { courseId: req.params.id, title: String(title).trim(), description: description ? String(description) : null, order: order !== undefined ? Number(order) : count + 1 }
        });
        const course = await prisma.course.findUnique({ where: { id: req.params.id }, include: courseInclude });
        res.status(201).json({ success: true, course: serializeCourse(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando capítulo' });
    }
});

app.put('/api/courses/:courseId/chapters/:chapterId', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.chapterId)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const { title, description, order } = req.body || {};
        const data = {};
        if (title !== undefined) data.title = String(title).trim();
        if (description !== undefined) data.description = description ? String(description) : null;
        if (order !== undefined) data.order = Number(order);
        await prisma.chapter.update({ where: { id: req.params.chapterId }, data });
        const course = await prisma.course.findUnique({ where: { id: req.params.courseId }, include: courseInclude });
        res.json({ success: true, course: serializeCourse(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando capítulo' });
    }
});

app.delete('/api/courses/:courseId/chapters/:chapterId', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.chapterId)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.chapter.delete({ where: { id: req.params.chapterId } });
        const course = await prisma.course.findUnique({ where: { id: req.params.courseId }, include: courseInclude });
        res.json({ success: true, course: serializeCourse(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando capítulo' });
    }
});

async function handleCreateEpisode(req, res) {
    try {
        if (!isUuid(req.params.chapterId)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const { title, videoUrl, bunnyVideoId, bunnyLibraryId, duration, description, thumbnail, order } = req.body || {};
        if (!title || (!videoUrl && !bunnyVideoId)) {
            return res.status(400).json({ success: false, message: 'Título y video (URL o Bunny Video ID) son requeridos' });
        }
        const bunnyInfo = extractBunnyVideoInfo(bunnyVideoId || videoUrl);
        const count = await prisma.episode.count({ where: { chapterId: req.params.chapterId } });
        await prisma.episode.create({
            data: {
                chapterId: req.params.chapterId,
                title: String(title).trim(),
                videoUrl: videoUrl ? String(videoUrl).trim() : '',
                bunnyLibraryId: (bunnyLibraryId && String(bunnyLibraryId).trim()) || (bunnyInfo && bunnyInfo.libraryId) || null,
                bunnyVideoId: bunnyInfo ? bunnyInfo.videoId : null,
                duration: duration ? String(duration).trim() : null,
                description: description ? String(description) : null,
                thumbnail: normalizeStoredImageRef(thumbnail || ''),
                order: order !== undefined ? Number(order) : count + 1
            }
        });
        const course = await prisma.course.findUnique({ where: { id: req.params.courseId }, include: courseInclude });
        res.status(201).json({ success: true, course: await resolveCourseMedia(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando episodio' });
    }
}

app.post('/api/courses/:courseId/chapters/:chapterId/episodes', authMiddleware, adminMiddleware, handleCreateEpisode);
app.post('/api/courses/:courseId/chapters/:chapterId/episodes/new', authMiddleware, adminMiddleware, handleCreateEpisode);

app.put('/api/courses/:courseId/chapters/:chapterId/episodes/:episodeId', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.episodeId)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const { title, videoUrl, bunnyVideoId, bunnyLibraryId, duration, description, thumbnail, order } = req.body || {};
        const data = {};
        if (title !== undefined) data.title = String(title).trim();
        if (videoUrl !== undefined) data.videoUrl = String(videoUrl).trim();
        if (duration !== undefined) data.duration = duration ? String(duration).trim() : null;
        if (description !== undefined) data.description = description ? String(description) : null;
        if (thumbnail !== undefined) data.thumbnail = normalizeStoredImageRef(thumbnail);
        if (order !== undefined) data.order = Number(order);
        if (bunnyVideoId !== undefined || videoUrl !== undefined) {
            const info = extractBunnyVideoInfo(bunnyVideoId || videoUrl);
            if (bunnyVideoId === '' && !info) {
                data.bunnyVideoId = null;
                data.bunnyLibraryId = null;
            } else if (info) {
                data.bunnyVideoId = info.videoId;
                data.bunnyLibraryId = (bunnyLibraryId && String(bunnyLibraryId).trim()) || info.libraryId || getBunnyConfig().libraryId || null;
            }
        }
        await prisma.episode.update({ where: { id: req.params.episodeId }, data });
        const course = await prisma.course.findUnique({ where: { id: req.params.courseId }, include: courseInclude });
        res.json({ success: true, course: await resolveCourseMedia(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error actualizando episodio' });
    }
});

app.delete('/api/courses/:courseId/chapters/:chapterId/episodes/:episodeId', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.episodeId)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.episode.delete({ where: { id: req.params.episodeId } });
        const course = await prisma.course.findUnique({ where: { id: req.params.courseId }, include: courseInclude });
        res.json({ success: true, course: serializeCourse(course, { includeAdminFields: true }) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando episodio' });
    }
});

// Latido del reproductor: ocupa, libera o recupera una pantalla y guarda el avance
app.post('/api/stream/heartbeat', authMiddleware, async (req, res) => {
    try {
        const { action, episodeId, seconds, duration } = req.body || {};
        if (action === 'takeover') {
            await revokeAllSessions(req.user.id, req.user.jti);
            return res.json({ success: true });
        }
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        if (['vendedor', 'director'].includes(user.role) || (user.role !== 'admin' && !userHasActiveMembership(user))) {
            return res.status(403).json({ success: false, code: 'MEMBERSHIP_REQUIRED', message: 'Necesitas una suscripción activa.' });
        }
        const known = isUuid(episodeId) && await prisma.episode.findUnique({ where: { id: episodeId }, select: { id: true } });
        if (action === 'stop') {
            await releaseScreen(req.user.jti);
        } else {
            const screen = await checkScreen(user, req.user.jti, { claim: true });
            if (!screen.allowed) {
                return res.status(403).json({ success: false, code: 'MAX_STREAMS_REACHED', message: limitMessage(screen.limit) });
            }
        }
        if (known) await saveProgress(user.id, episodeId, seconds, duration);
        res.json({ success: true });
    } catch (error) {
        logger.error('stream_heartbeat_error', { message: error.message });
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/auth/watch-history', authMiddleware, async (req, res) => {
    try {
        res.json({ success: true, last: await lastWatched(req.user.id) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

// Reproducción segura de episodios (Bunny Stream firmado temporalmente)
app.get('/api/episodes/:episodeId/play', authMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.episodeId)) {
            return res.status(400).json({ success: false, message: 'ID de episodio inválido.' });
        }
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });

        // Las cuentas comerciales solo gestionan ventas: no reproducen contenido
        if (['vendedor', 'director'].includes(user.role)) {
            return res.status(403).json({ success: false, code: 'SALES_ACCOUNT', message: 'Las cuentas de vendedor y director no tienen acceso al catálogo.' });
        }
        const hasAccess = user.role === 'admin' || userHasActiveMembership(user);
        if (!hasAccess) {
            return res.status(403).json({
                success: false,
                code: 'MEMBERSHIP_REQUIRED',
                message: 'Necesitas una suscripción activa para reproducir este episodio.'
            });
        }

        const episode = await prisma.episode.findUnique({ where: { id: req.params.episodeId } });
        if (!episode) {
            return res.status(404).json({ success: false, message: 'Episodio no encontrado.' });
        }

        const screen = await checkScreen(user, req.user.jti);
        if (!screen.allowed) {
            return res.status(403).json({ success: false, code: 'MAX_STREAMS_REACHED', message: limitMessage(screen.limit) });
        }
        const resume = await resumeSeconds(user.id, episode.id);

        if (episode.bunnyVideoId) {
            const signed = generateSignedEmbedUrl(episode.bunnyVideoId, {
                libraryId: episode.bunnyLibraryId || undefined
            });
            return res.json({
                success: true,
                provider: 'bunny',
                episodeId: episode.id,
                resumeSeconds: resume,
                embedUrl: signed.embedUrl,
                expiresAt: signed.expiresAt
            });
        }

        return res.json({
            success: true,
            provider: 'legacy',
            episodeId: episode.id,
            embedUrl: episode.videoUrl || ''
        });
    } catch (err) {
        logger.error('episode_play_error', { message: err.message });
        return res.status(500).json({ success: false, message: 'No se pudo generar el enlace de reproducción.' });
    }
});

// Subida de imágenes a Cloudflare R2 (bucket privado con Presigned URLs)
app.post('/api/upload', authMiddleware, adminMiddleware, upload.single('image'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'No se subió ninguna imagen' });
        const folder = String((req.query && req.query.folder) || (req.body && req.body.folder) || 'general').trim();

        if (isR2Configured()) {
            const uploaded = await uploadBufferToR2({
                buffer: req.file.buffer,
                contentType: req.file.mimetype,
                originalName: req.file.originalname,
                folder
            });
            return res.json({
                success: true,
                provider: 'cloudflare-r2',
                key: uploaded.key,
                r2Ref: uploaded.r2Ref,
                imageUrl: uploaded.signedUrl,
                signedUrl: uploaded.signedUrl,
                expiresAt: uploaded.expiresAt
            });
        }

        // Fallback local si R2 no está configurado
        const uploadDir = path.join(__dirname, 'uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        const filename = `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(req.file.originalname)}`;
        fs.writeFileSync(path.join(uploadDir, filename), req.file.buffer);
        return res.json({ success: true, provider: 'local', imageUrl: `/uploads/${filename}` });
    } catch (err) {
        logger.error('upload_error', { message: err.message });
        return res.status(500).json({ success: false, message: 'Error al subir la imagen.' });
    }
});

// Listar objetos del bucket privado Cloudflare R2 con Presigned URLs (solo admin)
app.get('/api/admin/r2/objects', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isR2Configured()) {
            return res.status(503).json({ success: false, message: 'Cloudflare R2 no está configurado.' });
        }
        const prefix = String(req.query.prefix || '').trim();
        const maxKeys = Number(req.query.maxKeys || 100);
        const objects = await listObjectsInR2({ prefix, maxKeys });
        return res.json({ success: true, bucket: process.env.R2_BUCKET_NAME, objects });
    } catch (err) {
        logger.error('r2_list_error', { message: err.message });
        return res.status(400).json({ success: false, message: err.message });
    }
});

// Firmar una Presigned URL temporal para una imagen privada en R2
app.get('/api/media/sign', authMiddleware, async (req, res) => {
    try {
        if (!isR2Configured()) {
            return res.status(503).json({ success: false, message: 'Cloudflare R2 no está configurado.' });
        }
        const key = String(req.query.key || '').trim();
        if (!key) return res.status(400).json({ success: false, message: 'Parámetro key requerido.' });
        const signed = await getPresignedReadUrl(key);
        return res.json({ success: true, ...signed });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
    }
});

// ── Rutas de Director de Ventas y Vendedores ───────────────────
app.get('/api/director/team', authMiddleware, directorMiddleware, async (req, res) => {
    try {
        res.json({ success: true, sellers: await getDirectorTeam(req.user.id) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/director/team-summary', authMiddleware, directorMiddleware, async (req, res) => {
    try {
        const now = new Date();
        const year = parseInt(req.query.year || now.getFullYear(), 10);
        const month = parseInt(req.query.month || (now.getMonth() + 1), 10);
        res.json({ success: true, summary: await getTeamMonthlySales(req.user.id, year, month) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/director/team/:sellerId', authMiddleware, directorMiddleware, async (req, res) => {
    try {
        const detail = await getSellerClients(req.user.id, req.params.sellerId);
        if (!detail) return res.status(404).json({ success: false, message: 'El vendedor no pertenece a tu equipo.' });
        res.json({ success: true, ...detail });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/director/directors', authMiddleware, directorMiddleware, async (req, res) => {
    try {
        res.json({ success: true, directors: await getDirectorDirectors(req.user.id) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/seller/stats', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const seller = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!seller) return res.status(404).json({ success: false, message: 'Vendedor no encontrado' });

        const referralsCount = await prisma.user.count({ where: { referredById: seller.id, role: 'user' } });
        const { sales } = await getAccountSales([seller.id]);
        const buyersCount = new Set(sales.map((s) => s.clientId)).size;

        res.json({
            success: true,
            stats: {
                name: seller.name,
                lastName: seller.lastName || '',
                email: seller.email,
                code: seller.sellerCode,
                balance: Number(seller.sellerBalance || 0),
                commission: Number(seller.sellerCommission || 10),
                referralsCount,
                buyersCount
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

const sendTax = (fn) => async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        const result = await fn(user, req);
        if (result.pdf) {
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
            return res.send(result.pdf);
        }
        return res.status(result.status).json(result.body);
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error', error: error.message });
    }
};
app.get('/api/seller/tax', authMiddleware, sellerMiddleware, sendTax((user) => getTaxStatus(user)));
app.post('/api/seller/tax', authMiddleware, sellerMiddleware, sendTax((user, req) => submitTaxProfile(user, req.body, { ip: taxClientIp(req) })));
app.get('/api/seller/tax/constancia', authMiddleware, sellerMiddleware, sendTax((user) => getTaxConstancy(user)));

app.get('/api/seller/profile', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const seller = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!seller) return res.status(404).json({ success: false, message: 'Vendedor no encontrado' });

        let invitedBy = null;
        if (seller.referredById) {
            const inv = await prisma.user.findUnique({
                where: { id: seller.referredById },
                select: { name: true, lastName: true, role: true }
            });
            if (inv) invitedBy = { name: `${inv.name || ''} ${inv.lastName || ''}`.trim(), role: inv.role };
        }

        res.json({
            success: true,
            profile: {
                id: seller.id,
                name: seller.name || '',
                lastName: seller.lastName || '',
                email: seller.email,
                phone: seller.phone || '',
                country: seller.country || '',
                address: seller.address || '',
                documentType: seller.documentType || 'DNI',
                documentNumber: seller.documentNumber || '',
                sellerCode: seller.sellerCode || '',
                createdAt: seller.createdAt,
                role: seller.role,
                invitedBy,
                termsAcceptedAt: seller.termsAcceptedAt || null,
                contractVersion: seller.contractVersion || null,
                contractAcceptedAt: seller.contractAcceptedAt || null
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.put('/api/seller/profile', authMiddleware, sellerMiddleware, (req, res) => {
    res.status(403).json({ success: false, message: 'Tus datos personales son de solo consulta. Para modificarlos, contacta con la empresa.' });
});

app.put('/api/seller/password', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ success: false, message: 'Debes ingresar tu contraseña actual y la nueva contraseña.' });
        }
        if (typeof newPassword !== 'string' || newPassword.length < 6) {
            return res.status(400).json({ success: false, message: 'La nueva contraseña debe tener al menos 6 caracteres.' });
        }
        const seller = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!seller) return res.status(404).json({ success: false, message: 'Vendedor no encontrado.' });
        const ok = seller.passwordHash && await bcrypt.compare(currentPassword, seller.passwordHash);
        if (!ok) {
            return res.status(400).json({ success: false, message: 'La contraseña actual es incorrecta.' });
        }
        const passwordHash = await bcrypt.hash(newPassword, 12);
        await prisma.user.update({ where: { id: seller.id }, data: { passwordHash } });
        await revokeAllSessions(seller.id, req.user.jti);
        res.json({ success: true, message: 'Contraseña actualizada exitosamente.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al actualizar contraseña.' });
    }
});

// Datos de cobro: nunca se piden datos bancarios, esos se escriben en la página de Stripe
function serializePayout(user) {
    if (!user.payoutEmail) return null;
    return { name: user.payoutName, country: user.payoutCountry, email: user.payoutEmail, updatedAt: user.payoutUpdatedAt };
}

app.get('/api/seller/metrics', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        res.json({ success: true, metrics: await getPanelMetrics(user) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener las métricas.' });
    }
});

app.get('/api/admin/metrics', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        res.json({ success: true, metrics: { ...await getCompanyMetrics(req.query.year, req.query.month), viewers7d: await viewersLastDays(7) } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener las métricas.' });
    }
});

app.post('/api/admin/metrics/bonus', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const result = await creditLeadershipBonus(req.body?.directorId, req.body?.year, req.body?.month);
        if (result.error) return res.status(400).json({ success: false, message: result.error });
        res.status(201).json({ success: true, amount: result.amount });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al acreditar el bono.' });
    }
});

// «Invitado por / Pertenece a» de un director: otro director o la empresa
app.put('/api/admin/directores/:id/mentor', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const director = await findSalesAccount(req.params.id);
        if (director?.role !== 'director') return res.status(404).json({ success: false, message: 'Director no encontrado.' });
        let mentor = null;
        if (req.body?.mentorId) {
            mentor = await findSalesAccount(req.body.mentorId);
            if (mentor?.role !== 'director' || mentor.id === director.id) {
                return res.status(400).json({ success: false, message: 'Elige otro director.' });
            }
            if (mentor.referredById === director.id) {
                return res.status(400).json({ success: false, message: 'Ese director fue recomendado por este: no pueden recomendarse entre sí.' });
            }
        }
        const owner = mentor || await prisma.user.findFirst({ where: { role: 'admin' }, select: { id: true, role: true } });
        await prisma.user.update({
            where: { id: director.id },
            data: { referredById: owner.id, invitedByRole: owner.role, teamDirectorId: mentor ? mentor.id : null }
        });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al guardar.' });
    }
});

app.get('/api/seller/commission-rates', authMiddleware, sellerMiddleware, (req, res) => {
    res.json({ success: true, rates: RATES[req.user.role], teamPct: req.user.role === 'director' ? TEAM_PCT : 0 });
});

app.get('/api/seller/payout', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.user.id } });
        if (!user) return res.status(404).json({ success: false, message: 'Vendedor no encontrado.' });
        res.json({ success: true, payout: serializePayout(user) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener los datos de cobro.' });
    }
});

app.put('/api/seller/payout', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const text = (value) => String(safeText(typeof value === 'string' ? value : '')).trim();
        const name = text(req.body?.name);
        const country = text(req.body?.country);
        const email = text(req.body?.email).toLowerCase();
        if (!name || !country || !email) return res.status(400).json({ success: false, message: 'Completa nombre, país y correo.' });
        if (name.length > 120 || country.length > 60) return res.status(400).json({ success: false, message: 'El nombre o el país son demasiado largos.' });
        if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Escribe un correo válido.' });
        }
        const user = await prisma.user.update({
            where: { id: req.user.id },
            data: { payoutName: name, payoutCountry: country, payoutEmail: email, payoutUpdatedAt: new Date() }
        });
        res.json({ success: true, payout: serializePayout(user) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al guardar los datos de cobro.' });
    }
});

app.get('/api/seller/referrals', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        res.json({ success: true, referrals: await getOwnClients(req.user.id) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/seller/monthly-summary', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const r = await getPersonalMonthlySales(req.user.id, req.query.year, req.query.month);
        res.json({ success: true, ...r });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.get('/api/seller/transactions', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const list = await prisma.transaction.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' } });
        res.json({
            success: true,
            transactions: list.map((t) => ({ ...serializeTransaction(t), held: isHeld(t) })),
            ...(await getBalance(req.user.id))
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener los movimientos.' });
    }
});

app.post('/api/seller/withdraw', authMiddleware, sellerMiddleware, async (req, res) => {
    try {
        const amount = Math.round(Number(req.body?.amount) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success: false, message: 'Escribe un monto mayor que cero.' });
        const user = await prisma.user.findUnique({ where: { id: req.user.id }, include: { taxProfile: { select: { id: true } } } });
        if (!user.taxProfile) return res.status(400).json({ success: false, message: 'Primero completa tu información fiscal (TAX) en Mi perfil.' });
        if (!serializePayout(user)) return res.status(400).json({ success: false, message: 'Primero guarda tus datos de cobro en Mi perfil.' });

        const error = await prisma.$transaction(async (tx) => {
            await lockAccount(tx, user.id);
            const { available } = await getBalance(user.id, tx);
            if (amount > available) return `El monto supera tu saldo disponible ($ ${available.toFixed(2)}).`;
            await tx.transaction.create({ data: { userId: user.id, type: 'withdrawal', amount, status: 'pending', description: 'Solicitud de retiro' } });
            return null;
        });
        if (error) return res.status(400).json({ success: false, message: error });
        res.status(201).json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al enviar la solicitud.' });
    }
});

app.get('/api/admin/vendedores', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const list = await prisma.user.findMany({
            where: { role: { in: ['vendedor', 'director'] } },
            orderBy: { createdAt: 'desc' }
        });
        res.json({ success: true, vendedores: list.map(serializeUser) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error' });
    }
});

app.post('/api/admin/vendedores', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { name, lastName, email, password, sellerCommission } = req.body || {};
        if (!name || !email || !password) return res.status(400).json({ success: false, message: 'Nombre, email y contraseña requeridos' });
        const normalizedEmail = String(email).toLowerCase().trim();
        const exists = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (exists) return res.status(409).json({ success: false, message: 'El email ya está registrado' });
        const relation = await companyRelation('vendedor');
        const passwordHash = await bcrypt.hash(String(password), 12);
        const vendedor = await prisma.user.create({
            data: {
                name: String(name).trim(),
                lastName: lastName ? String(lastName).trim() : null,
                email: normalizedEmail,
                passwordHash,
                role: 'vendedor',
                sellerCode: await generateUniqueCode('TB'),
                sellerCommission: Number(sellerCommission ?? 10),
                ...relation
            }
        });
        res.status(201).json({ success: true, vendedor: serializeUser(vendedor) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creando vendedor' });
    }
});

// Detalle de un vendedor o director: datos fiscales y movimientos de su balance
async function findSalesAccount(id) {
    if (!isUuid(id)) return null;
    const user = await prisma.user.findUnique({ where: { id }, include: { taxProfile: true } });
    return user && ['vendedor', 'director'].includes(user.role) ? user : null;
}

app.get('/api/admin/vendedores/:id/detail', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const user = await findSalesAccount(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: 'Vendedor no encontrado' });
        const movements = await prisma.transaction.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 100 });
        const t = user.taxProfile;
        res.json({
            success: true,
            ...(await getBalance(user.id)),
            payout: serializePayout(user),
            tax: t ? {
                legalName: t.legalName, citizenshipCountry: t.citizenshipCountry, taxId: t.taxId,
                street: t.street, city: t.city, state: t.state, postalCode: t.postalCode,
                signature: t.signature, signedAt: t.signedAt
            } : null,
            movements: movements.map(serializeTransaction)
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al obtener el detalle' });
    }
});

// Registra un pago ya realizado por fuera: descuenta el balance y deja historial
app.post('/api/admin/vendedores/:id/payouts', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const user = await findSalesAccount(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: 'Vendedor no encontrado' });
        const amount = Math.round(Number(req.body?.amount) * 100) / 100;
        const method = String(safeText(req.body?.method || '')).trim().slice(0, 80);
        const note = String(safeText(req.body?.note || '')).trim().slice(0, 200);
        if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success: false, message: 'Escribe un monto mayor que cero.' });
        if (!method) return res.status(400).json({ success: false, message: 'Indica el método de pago.' });

        const balance = await prisma.$transaction(async (tx) => {
            await lockAccount(tx, user.id);
            if (amount > (await getBalance(user.id, tx)).available) return null;
            // La condición evita pagar más que el saldo, incluso con dos pagos a la vez
            const changed = await tx.user.updateMany({ where: { id: user.id, sellerBalance: { gte: amount } }, data: { sellerBalance: { decrement: amount } } });
            if (!changed.count) return null;
            await tx.transaction.create({
                data: { userId: user.id, type: 'withdrawal', amount, status: 'approved', description: `Pago de comisiones · ${method}${note ? ` · ${note}` : ''}` }
            });
            const after = await tx.user.findUnique({ where: { id: user.id }, select: { sellerBalance: true } });
            return Number(after.sellerBalance || 0);
        });
        if (balance === null) return res.status(400).json({ success: false, message: 'El monto supera el saldo disponible (revisa el Saldo Pendiente y lo ya solicitado).' });
        res.status(201).json({ success: true, balance });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error al registrar el pago' });
    }
});

app.delete('/api/admin/vendedores/:id', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        if (!isUuid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await prisma.user.delete({ where: { id: req.params.id } });
        res.json({ success: true, message: 'Vendedor eliminado' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error eliminando vendedor' });
    }
});

// ── Rutas de páginas HTML ──────────────────────────────────────
const publicDir = path.join(__dirname, 'public');
app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(publicDir, 'login.html')));
app.get('/register', (req, res) => res.sendFile(path.join(publicDir, 'register.html')));
app.get('/membresia', (req, res) => res.sendFile(path.join(publicDir, 'membresia.html')));
app.get('/membresias', (req, res) => res.sendFile(path.join(publicDir, 'membresia.html')));
app.get('/pago-exitoso', (req, res) => res.sendFile(path.join(publicDir, 'membresia.html')));
app.get('/perfil', (req, res) => res.sendFile(path.join(publicDir, 'perfil.html')));
app.get('/admin-login', (req, res) => res.sendFile(path.join(publicDir, 'admin-login.html')));
app.get('/vendedor-login', (req, res) => res.sendFile(path.join(publicDir, 'vendedor-login.html')));
app.get('/registro/vendedor', (req, res) => res.sendFile(path.join(publicDir, 'registro-vendedor.html')));
app.get('/serie/:id', (req, res) => res.sendFile(path.join(publicDir, 'serie.html')));
// Direcciones antiguas ya compartidas o guardadas: llevan a la nueva
app.get(['/curso/:id', '/curso.html'], (req, res) => {
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(301, (req.params.id ? `/serie/${encodeURIComponent(req.params.id)}` : '/serie.html') + query);
});
app.get('/admin', (req, res) => res.sendFile(path.join(publicDir, 'admin.html')));
app.get('/admin/content/:id', (req, res) => res.sendFile(path.join(publicDir, 'content-manager.html')));
app.get('/vendedor', (req, res) => res.sendFile(path.join(publicDir, 'vendedor.html')));
app.get('/director', (req, res) => res.sendFile(path.join(publicDir, 'vendedor.html')));
app.get('/registro/director', (req, res) => res.sendFile(path.join(publicDir, 'registro-director.html')));

if (require.main === module) {
    app.listen(PORT, () => {
        logger.info('server_started', { port: Number(PORT), database: 'postgresql', maxConcurrentSessions: MAX_CONCURRENT_SESSIONS });
    });
}

module.exports = app;
