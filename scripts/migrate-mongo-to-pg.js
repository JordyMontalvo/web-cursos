#!/usr/bin/env node
/**
 * Script ETL idempotente de MongoDB (cursos_db) -> PostgreSQL (Prisma).
 *
 * Uso:
 *   node scripts/migrate-mongo-to-pg.js --from-backup=/ruta/mongo_backup_cursos_db.json
 *   node scripts/migrate-mongo-to-pg.js   (lee directo desde MONGODB_URI en .env)
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { PrismaClient } = require('@prisma/client');

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const prisma = new PrismaClient();

function oid(v) {
    if (!v) return null;
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && v.$oid) return String(v.$oid);
    if (typeof v === 'object' && typeof v.toHexString === 'function') return v.toHexString();
    if (typeof v === 'object' && v._bsontype === 'ObjectId') return String(v);
    return String(v);
}

function asDate(v) {
    if (!v) return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === 'object' && v.$date) {
        const d = new Date(v.$date);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

function plainJson(v) {
    if (v === null || v === undefined) return v;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(plainJson);
    if (typeof v === 'object') {
        if (v.$oid) return v.$oid;
        if (v.$date) return v.$date;
        if (v._bsontype === 'ObjectId') return String(v);
        const out = {};
        for (const [k, val] of Object.entries(v)) {
            if (k === '_id' && val && val.$oid) out._id = val.$oid;
            else out[k] = plainJson(val);
        }
        return out;
    }
    return v;
}

async function loadCollections() {
    const arg = process.argv.find((a) => a.startsWith('--from-backup='));
    if (arg) {
        const filePath = path.resolve(arg.slice('--from-backup='.length));
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return raw.collections || {};
    }

    const mongoose = require('mongoose');
    if (!process.env.MONGODB_URI) {
        throw new Error('Define MONGODB_URI o pasa --from-backup=<ruta>');
    }
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    const db = mongoose.connection.db;
    const cols = await db.listCollections().toArray();
    const out = {};
    for (const c of cols) {
        out[c.name] = await db.collection(c.name).find({}).toArray();
    }
    await mongoose.disconnect();
    return out;
}

function inferPlanType(doc) {
    if (doc.planType && ['mensual', 'anual', 'trianual'].includes(doc.planType)) {
        return doc.planType;
    }
    const name = String(doc.name || '').toLowerCase();
    if (doc.durationDays === 30 || name.includes('mensual')) return 'mensual';
    if (doc.durationDays === 365 || name.includes('anual') && !name.includes('trianual')) return 'anual';
    if (doc.durationDays === 1095 || name.includes('trianual')) return 'trianual';
    return null;
}

async function main() {
    const cols = await loadCollections();
    const categories = cols.categories || [];
    const memberships = cols.memberships || [];
    const banners = cols.banners || [];
    const legalDocuments = cols.legaldocuments || [];
    const landingConfigs = cols.landingconfigs || [];
    const settingsList = cols.settings || [];
    const users = cols.users || [];
    const courses = cols.courses || [];
    const coupons = cols.coupons || [];
    const payments = cols.payments || [];
    const transactions = cols.transactions || [];
    const couponRedemptions = cols.couponredemptions || [];
    const taxProfiles = cols.taxprofiles || [];

    const categoryByName = new Map();
    const membershipMap = new Map(); // legacyMongoId -> uuid
    const userMap = new Map(); // legacyMongoId -> uuid
    const couponMap = new Map(); // legacyMongoId -> uuid

    // 1. Categories
    for (const doc of categories) {
        const legacyId = oid(doc._id);
        const name = String(doc.name || '').trim();
        if (!name) continue;
        const rec = await prisma.category.upsert({
            where: { name },
            update: { legacyMongoId: legacyId, updatedAt: asDate(doc.updatedAt) || new Date() },
            create: {
                legacyMongoId: legacyId,
                name,
                createdAt: asDate(doc.createdAt) || new Date(),
                updatedAt: asDate(doc.updatedAt) || new Date()
            }
        });
        categoryByName.set(name.toLowerCase(), rec.id);
    }

    // 2. Memberships (vincula Stripe Price IDs para Mensual y Anual; desactiva Trianual sin borrarlo)
    const priceMensual = (process.env.STRIPE_PRICE_MENSUAL || '').trim() || null;
    const priceAnual = (process.env.STRIPE_PRICE_ANUAL || '').trim() || null;
    for (const doc of memberships) {
        const legacyId = oid(doc._id);
        const planType = inferPlanType(doc);
        let stripePriceId = null;
        let isActive = doc.isActive !== undefined ? Boolean(doc.isActive) : true;
        if (planType === 'mensual') stripePriceId = priceMensual;
        else if (planType === 'anual') stripePriceId = priceAnual;
        else if (planType === 'trianual') isActive = false;

        const data = {
            name: String(doc.name || 'Plan').trim(),
            planType,
            description: String(doc.description || ''),
            price: Number(doc.price || 0),
            currency: String(doc.currency || 'USD').toUpperCase(),
            durationDays: Number(doc.durationDays ?? 30),
            stripePriceId,
            badge: String(doc.badge || ''),
            color: String(doc.color || '#7C3AED'),
            buttonColor: String(doc.buttonColor || '#7C3AED'),
            icon: String(doc.icon || '🚀'),
            features: Array.isArray(doc.features) ? doc.features.map(String) : [],
            sellerCommission: Number(doc.sellerCommission || 0),
            isActive,
            order: Number(doc.order || 0),
            updatedAt: asDate(doc.updatedAt) || new Date()
        };

        const rec = await prisma.membership.upsert({
            where: { legacyMongoId: legacyId },
            update: data,
            create: {
                legacyMongoId: legacyId,
                ...data,
                createdAt: asDate(doc.createdAt) || new Date()
            }
        });
        membershipMap.set(legacyId, rec.id);
    }

    // 3. Banners
    for (const doc of banners) {
        const legacyId = oid(doc._id);
        const data = {
            title: String(doc.title || ''),
            subtitle: String(doc.subtitle || ''),
            imageUrl: String(doc.imageUrl || ''),
            linkUrl: String(doc.linkUrl || ''),
            order: Number(doc.order || 0),
            isActive: doc.isActive !== undefined ? Boolean(doc.isActive) : true,
            updatedAt: asDate(doc.updatedAt) || new Date()
        };
        await prisma.banner.upsert({
            where: { legacyMongoId: legacyId },
            update: data,
            create: { legacyMongoId: legacyId, ...data, createdAt: asDate(doc.createdAt) || new Date() }
        });
    }

    // 4. Legal Documents
    for (const doc of legalDocuments) {
        const key = String(doc.key || '').trim();
        if (!key) continue;
        await prisma.legalDocument.upsert({
            where: { key },
            update: { content: String(doc.content || ''), updatedAt: asDate(doc.updatedAt) || new Date() },
            create: { key, content: String(doc.content || ''), updatedAt: asDate(doc.updatedAt) || new Date() }
        });
    }

    // 5. Landing Config (singleton)
    if (landingConfigs.length > 0) {
        const doc = landingConfigs[0];
        const existing = await prisma.landingConfig.findFirst();
        const data = {
            heroTitle: String(doc.heroTitle || 'Aprende sin limites, crece sin barreras'),
            heroSubtitle: String(doc.heroSubtitle || 'Acceso completo a todos los cursos de la plataforma. Cancela cuando quieras. Sin contratos.'),
            heroTrustItems: plainJson(Array.isArray(doc.heroTrustItems) ? doc.heroTrustItems : []),
            featuresTitle: String(doc.featuresTitle || 'Todo lo que obtienes con tu membresía'),
            featuresSubtitle: String(doc.featuresSubtitle || 'Diseñado para que aprendas más rápido y avances en tu carrera'),
            features: plainJson(Array.isArray(doc.features) ? doc.features : []),
            faqTitle: String(doc.faqTitle || 'Preguntas frecuentes'),
            faqSubtitle: String(doc.faqSubtitle || 'Todo lo que necesitas saber antes de suscribirte'),
            faqs: plainJson(Array.isArray(doc.faqs) ? doc.faqs : []),
            guaranteeTitle: String(doc.guaranteeTitle || 'Garantía de satisfacción de 7 días'),
            guaranteeDescription: String(doc.guaranteeDescription || ''),
            guaranteeIcon: String(doc.guaranteeIcon || '🛡️'),
            updatedAt: asDate(doc.updatedAt) || new Date()
        };
        if (existing) {
            await prisma.landingConfig.update({ where: { id: existing.id }, data });
        } else {
            await prisma.landingConfig.create({ data });
        }
    }

    // 6. Settings (singleton)
    if (settingsList.length > 0) {
        const doc = settingsList[0];
        const existing = await prisma.settings.findFirst();
        const data = {
            presentationVideoUrl: String(doc.presentationVideoUrl || ''),
            presentationVideoTitle: String(doc.presentationVideoTitle || ''),
            companyName: String(doc.companyName || 'IATIBET ZUREON'),
            logoUrl: String(doc.logoUrl || ''),
            membershipOfferBannerText: String(doc.membershipOfferBannerText || ''),
            membershipOfferDurationHours: Number(doc.membershipOfferDurationHours || 0),
            membershipOfferDurationMinutes: Number(doc.membershipOfferDurationMinutes || 0),
            membershipShowFaq: doc.membershipShowFaq !== undefined ? Boolean(doc.membershipShowFaq) : true,
            membershipOfferEndsAt: asDate(doc.membershipOfferEndsAt),
            updatedAt: asDate(doc.updatedAt) || new Date()
        };
        if (existing) {
            await prisma.settings.update({ where: { id: existing.id }, data });
        } else {
            await prisma.settings.create({ data });
        }
    }

    // 7. Users - Pasada 1 (sin FKs self-referential)
    for (const doc of users) {
        const legacyId = oid(doc._id);
        const email = String(doc.email || '').trim().toLowerCase();
        if (!email) continue;
        const activeMemLegacy = oid(doc.activeMembership);
        const data = {
            legacyMongoId: legacyId,
            name: String(doc.name || '').trim() || email.split('@')[0],
            lastName: doc.lastName ? String(doc.lastName).trim() : null,
            email,
            phone: doc.phone ? String(doc.phone).trim() : null,
            country: doc.country ? String(doc.country).trim() : null,
            city: doc.city ? String(doc.city).trim() : null,
            address: doc.address ? String(doc.address).trim() : null,
            documentType: doc.documentType ? String(doc.documentType).trim() : null,
            documentNumber: doc.documentNumber ? String(doc.documentNumber).trim() : null,
            termsAccepted: Boolean(doc.termsAccepted),
            termsAcceptedAt: asDate(doc.termsAcceptedAt),
            termsVersion: String(doc.termsVersion || '1.0'),
            contractVersion: doc.contractVersion ? String(doc.contractVersion) : null,
            contractAcceptedAt: asDate(doc.contractAcceptedAt),
            birthDate: doc.birthDate ? String(doc.birthDate).trim() : null,
            // Se copia el hash bcryptjs intacto para no romper contraseñas existentes
            passwordHash: doc.password ? String(doc.password) : null,
            googleId: doc.googleId ? String(doc.googleId) : null,
            githubId: doc.githubId ? String(doc.githubId) : null,
            avatar: doc.avatar ? String(doc.avatar) : null,
            provider: String(doc.provider || 'local'),
            resetPasswordToken: doc.resetPasswordToken ? String(doc.resetPasswordToken) : null,
            resetPasswordExpires: asDate(doc.resetPasswordExpires),
            role: String(doc.role || 'user'),
            sellerCode: doc.sellerCode ? String(doc.sellerCode) : null,
            registeredRole: doc.registeredRole || null,
            invitedByRole: doc.invitedByRole || null,
            sellerBalance: Number(doc.sellerBalance || 0),
            sellerCommission: Number(doc.sellerCommission ?? 10),
            activeMembershipId: activeMemLegacy ? (membershipMap.get(activeMemLegacy) || null) : null,
            membershipExpiresAt: asDate(doc.membershipExpiresAt),
            membershipPlan: doc.membershipPlan ? String(doc.membershipPlan) : null,
            membershipAutoRenew: Boolean(doc.membershipAutoRenew),
            membershipCanceledAt: asDate(doc.membershipCanceledAt),
            membershipCancelReason: String(doc.membershipCancelReason || ''),
            izipayPaymentMethodToken: String(doc.izipayPaymentMethodToken || ''),
            izipayLastOrderId: String(doc.izipayLastOrderId || ''),
            progress: plainJson(doc.progress && typeof doc.progress === 'object' ? doc.progress : {}),
            permissions: Array.isArray(doc.permissions) ? doc.permissions.map(String) : [],
            canCreate: doc.canCreate !== undefined ? Boolean(doc.canCreate) : true,
            canEdit: doc.canEdit !== undefined ? Boolean(doc.canEdit) : true,
            updatedAt: asDate(doc.updatedAt) || new Date()
        };

        const rec = await prisma.user.upsert({
            where: { email },
            update: data,
            create: {
                ...data,
                createdAt: asDate(doc.createdAt) || new Date()
            }
        });
        userMap.set(legacyId, rec.id);
    }

    // 7b. Users - Pasada 2 (referredById & teamDirectorId)
    for (const doc of users) {
        const legacyId = oid(doc._id);
        const pgId = userMap.get(legacyId);
        if (!pgId) continue;
        const refLegacy = oid(doc.referredBy);
        const dirLegacy = oid(doc.teamDirectorId);
        await prisma.user.update({
            where: { id: pgId },
            data: {
                referredById: refLegacy ? (userMap.get(refLegacy) || null) : null,
                teamDirectorId: dirLegacy ? (userMap.get(dirLegacy) || null) : null
            }
        });
    }

    // 8. Courses -> Chapters -> Episodes
    let totalChaptersMongo = 0;
    let totalEpisodesMongo = 0;
    for (const doc of courses) {
        const legacyCourseId = oid(doc._id);
        const catName = String(doc.category || '').trim();
        const catId = categoryByName.get(catName.toLowerCase()) || null;
        const courseData = {
            name: String(doc.name || 'Curso').trim(),
            categoryId: catId,
            category: catName,
            especializacion: String(doc.especializacion || 'basico'),
            order: Number(doc.order || 0),
            thumbnail: String(doc.thumbnail || '/images/default-course.jpg'),
            description: doc.description ? String(doc.description) : null,
            videoUrl: doc.videoUrl ? String(doc.videoUrl) : null,
            featured: Boolean(doc.featured),
            updatedAt: asDate(doc.updatedAt) || new Date()
        };
        const courseRec = await prisma.course.upsert({
            where: { legacyMongoId: legacyCourseId },
            update: courseData,
            create: {
                legacyMongoId: legacyCourseId,
                ...courseData,
                createdAt: asDate(doc.createdAt) || new Date()
            }
        });

        const chapters = Array.isArray(doc.chapters) ? doc.chapters : [];
        totalChaptersMongo += chapters.length;
        for (let ci = 0; ci < chapters.length; ci++) {
            const ch = chapters[ci];
            const legacyChId = oid(ch._id) || `${legacyCourseId}_c${ci}`.slice(0, 24);
            const chData = {
                courseId: courseRec.id,
                title: String(ch.title || `Capítulo ${ci + 1}`),
                description: ch.description ? String(ch.description) : null,
                order: ch.order !== undefined ? Number(ch.order) : ci + 1
            };
            const chRec = await prisma.chapter.upsert({
                where: { legacyMongoId: legacyChId },
                update: chData,
                create: { legacyMongoId: legacyChId, ...chData }
            });

            const episodes = Array.isArray(ch.episodes) ? ch.episodes : [];
            totalEpisodesMongo += episodes.length;
            for (let ei = 0; ei < episodes.length; ei++) {
                const ep = episodes[ei];
                const legacyEpId = oid(ep._id) || `${legacyChId}_e${ei}`.slice(0, 24);
                const epData = {
                    chapterId: chRec.id,
                    title: String(ep.title || `Episodio ${ei + 1}`),
                    videoUrl: String(ep.videoUrl || ''),
                    duration: ep.duration ? String(ep.duration) : null,
                    description: ep.description ? String(ep.description) : null,
                    thumbnail: String(ep.thumbnail || ''),
                    order: ep.order !== undefined ? Number(ep.order) : ei + 1
                };
                await prisma.episode.upsert({
                    where: { legacyMongoId: legacyEpId },
                    update: epData,
                    create: { legacyMongoId: legacyEpId, ...epData }
                });
            }
        }
    }

    // 9. Coupons + CouponMemberships
    for (const doc of coupons) {
        const legacyId = oid(doc._id);
        const code = String(doc.code || '').trim().toUpperCase();
        if (!code) continue;
        const data = {
            legacyMongoId: legacyId,
            code,
            description: String(doc.description || ''),
            type: String(doc.type || 'percent'),
            value: Number(doc.value || 0),
            currency: String(doc.currency || 'USD').toUpperCase(),
            startsAt: asDate(doc.startsAt),
            endsAt: asDate(doc.endsAt),
            isActive: doc.isActive !== undefined ? Boolean(doc.isActive) : true,
            maxRedemptions: Number(doc.maxRedemptions || 0),
            redeemedCount: Number(doc.redeemedCount || 0),
            perUserLimit: Number(doc.perUserLimit || 0),
            updatedAt: asDate(doc.updatedAt) || new Date()
        };
        const rec = await prisma.coupon.upsert({
            where: { code },
            update: data,
            create: { ...data, createdAt: asDate(doc.createdAt) || new Date() }
        });
        couponMap.set(legacyId, rec.id);

        const applicable = Array.isArray(doc.applicableMembershipIds) ? doc.applicableMembershipIds : [];
        for (const mLegacy of applicable) {
            const memPgId = membershipMap.get(oid(mLegacy));
            if (!memPgId) continue;
            await prisma.couponMembership.upsert({
                where: { couponId_membershipId: { couponId: rec.id, membershipId: memPgId } },
                update: {},
                create: { couponId: rec.id, membershipId: memPgId }
            });
        }
    }

    // 10. Payments
    for (const doc of payments) {
        const legacyId = oid(doc._id);
        const pgUserId = userMap.get(oid(doc.userId));
        if (!pgUserId) continue;
        const rawOrderId = doc.orderId ? String(doc.orderId).trim() : '';
        const data = {
            orderId: rawOrderId || null,
            userId: pgUserId,
            membershipId: doc.membershipId ? (membershipMap.get(oid(doc.membershipId)) || null) : null,
            provider: 'izipay',
            kind: String(doc.kind || 'checkout'),
            status: String(doc.status || 'pending'),
            amountCents: Number(doc.amountCents || 0),
            currency: String(doc.currency || 'USD').toUpperCase(),
            salesOwnerId: doc.salesOwnerId ? (userMap.get(oid(doc.salesOwnerId)) || null) : null,
            salesOwnerRole: doc.salesOwnerRole || null,
            teamDirectorId: doc.teamDirectorId ? (userMap.get(oid(doc.teamDirectorId)) || null) : null,
            raw: plainJson(doc.raw && typeof doc.raw === 'object' ? doc.raw : {})
        };
        await prisma.payment.upsert({
            where: { legacyMongoId: legacyId },
            update: data,
            create: { legacyMongoId: legacyId, ...data, createdAt: asDate(doc.createdAt) || new Date() }
        });
    }

    // 11. Transactions
    for (const doc of transactions) {
        const legacyId = oid(doc._id);
        const pgUserId = userMap.get(oid(doc.userId));
        if (!pgUserId) continue;
        const data = {
            userId: pgUserId,
            type: String(doc.type || 'commission'),
            amount: Number(doc.amount || 0),
            status: String(doc.status || 'completed'),
            description: doc.description ? String(doc.description) : null,
            orderId: String(doc.orderId || ''),
            sourceUserId: doc.sourceUserId ? (userMap.get(oid(doc.sourceUserId)) || null) : null,
            membershipId: doc.membershipId ? (membershipMap.get(oid(doc.membershipId)) || null) : null
        };
        await prisma.transaction.upsert({
            where: { legacyMongoId: legacyId },
            update: data,
            create: { legacyMongoId: legacyId, ...data, createdAt: asDate(doc.createdAt) || new Date() }
        });
    }

    // 12. CouponRedemptions
    for (const doc of couponRedemptions) {
        const legacyId = oid(doc._id);
        const pgCouponId = couponMap.get(oid(doc.couponId));
        const pgUserId = userMap.get(oid(doc.userId));
        const pgMemId = membershipMap.get(oid(doc.membershipId));
        if (!pgCouponId || !pgUserId || !pgMemId) continue;
        const rawOrderId = doc.orderId ? String(doc.orderId).trim() : '';
        await prisma.couponRedemption.upsert({
            where: { legacyMongoId: legacyId },
            update: { couponId: pgCouponId, userId: pgUserId, membershipId: pgMemId, orderId: rawOrderId || null },
            create: {
                legacyMongoId: legacyId,
                couponId: pgCouponId,
                userId: pgUserId,
                membershipId: pgMemId,
                orderId: rawOrderId || null,
                redeemedAt: asDate(doc.redeemedAt) || new Date()
            }
        });
    }

    // 13. TaxProfiles
    for (const doc of taxProfiles) {
        const pgUserId = userMap.get(oid(doc.userId));
        if (!pgUserId) continue;
        const data = {
            role: String(doc.role || 'vendedor'),
            legalName: String(doc.legalName || ''),
            citizenshipCountry: String(doc.citizenshipCountry || ''),
            taxId: String(doc.taxId || ''),
            street: String(doc.street || ''),
            city: String(doc.city || ''),
            state: String(doc.state || ''),
            postalCode: String(doc.postalCode || ''),
            declarationText: String(doc.declarationText || ''),
            declarationVersion: String(doc.declarationVersion || ''),
            accountEmail: String(doc.accountEmail || ''),
            ipAddress: String(doc.ipAddress || ''),
            usExclusionConfirmed: Boolean(doc.usExclusionConfirmed),
            truthCertified: Boolean(doc.truthCertified),
            signature: String(doc.signature || ''),
            signedAt: asDate(doc.signedAt) || new Date()
        };
        await prisma.taxProfile.upsert({
            where: { userId: pgUserId },
            update: data,
            create: { userId: pgUserId, ...data }
        });
    }

    // Reporte comparativo de paridad
    const rows = [
        ['categories', categories.length, await prisma.category.count()],
        ['memberships', memberships.length, await prisma.membership.count()],
        ['banners', banners.length, await prisma.banner.count()],
        ['legaldocuments', legalDocuments.length, await prisma.legalDocument.count()],
        ['landingconfigs', landingConfigs.length, await prisma.landingConfig.count()],
        ['settings', settingsList.length, await prisma.settings.count()],
        ['users', users.length, await prisma.user.count()],
        ['courses', courses.length, await prisma.course.count()],
        ['chapters', totalChaptersMongo, await prisma.chapter.count()],
        ['episodes', totalEpisodesMongo, await prisma.episode.count()],
        ['coupons', coupons.length, await prisma.coupon.count()],
        ['payments', payments.length, await prisma.payment.count()],
        ['transactions', transactions.length, await prisma.transaction.count()],
        ['couponredemptions', couponRedemptions.length, await prisma.couponRedemption.count()],
        ['taxprofiles', taxProfiles.length, await prisma.taxProfile.count()]
    ];

    console.log('\nColección           | MongoDB | PostgreSQL | Estado');
    console.log('--------------------+---------+------------+-------');
    let allOk = true;
    for (const [name, mCount, pCount] of rows) {
        const ok = mCount === pCount;
        if (!ok) allOk = false;
        console.log(`${name.padEnd(19)} | ${String(mCount).padStart(7)} | ${String(pCount).padStart(10)} | ${ok ? 'OK' : 'MISMATCH'}`);
    }

    if (!allOk) {
        console.error('\nERROR: Hay diferencias de conteo entre MongoDB y PostgreSQL.');
        process.exitCode = 1;
    } else {
        console.log('\nMigración verificada: 100% paridad entre MongoDB y PostgreSQL.');
    }
}

main()
    .catch((err) => {
        console.error('Error en migración ETL:', err);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
