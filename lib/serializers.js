const { resolveImageUrl } = require('./r2');

function num(v, fallback = 0) {
    if (v === null || v === undefined) return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

function userHasActiveMembership(user) {
    if (!user || !user.activeMembershipId || !user.membershipExpiresAt) return false;
    return new Date() < new Date(user.membershipExpiresAt);
}

const { safeText } = require('./safeText');

function serializeUser(u) {
    if (!u) return null;
    const hasMembership = userHasActiveMembership(u);
    const isAutoRenewEnabled = Boolean(
        u.membershipAutoRenew &&
        hasMembership &&
        (u.stripeCustomerId || u.izipayPaymentMethodToken)
    );
    return {
        id: u.id,
        _id: u.id,
        name: safeText(u.name),
        lastName: safeText(u.lastName || ''),
        email: u.email,
        phone: safeText(u.phone || ''),
        country: safeText(u.country || ''),
        city: safeText(u.city || ''),
        address: safeText(u.address || ''),
        documentType: u.documentType || 'DNI',
        documentNumber: safeText(u.documentNumber || ''),
        birthDate: u.birthDate || '',
        avatar: u.avatar || null,
        provider: u.provider || 'local',
        role: u.role,
        sellerCode: u.sellerCode || null,
        referredBy: u.referredById || null,
        registeredRole: u.registeredRole || null,
        invitedByRole: u.invitedByRole || null,
        teamDirectorId: u.teamDirectorId || null,
        sellerBalance: num(u.sellerBalance, 0),
        sellerCommission: num(u.sellerCommission, 10),
        activeMembership: u.activeMembershipId || null,
        membershipExpiresAt: u.membershipExpiresAt || null,
        membershipPlan: u.membershipPlan || null,
        membershipAutoRenew: Boolean(u.membershipAutoRenew),
        membershipCanceledAt: u.membershipCanceledAt || null,
        membershipCancelReason: u.membershipCancelReason || '',
        hasMembership,
        isAutoRenewEnabled,
        hasPassword: Boolean(u.passwordHash),
        termsAccepted: Boolean(u.termsAccepted),
        termsAcceptedAt: u.termsAcceptedAt || null,
        termsVersion: u.termsVersion || '1.0',
        contractVersion: u.contractVersion || null,
        contractAcceptedAt: u.contractAcceptedAt || null,
        progress: u.progress && typeof u.progress === 'object' ? u.progress : {},
        permissions: Array.isArray(u.permissions) ? u.permissions : [],
        canCreate: u.canCreate !== undefined ? Boolean(u.canCreate) : true,
        canEdit: u.canEdit !== undefined ? Boolean(u.canEdit) : true,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt
    };
}

function serializeMembership(m) {
    if (!m) return null;
    return {
        id: m.id,
        _id: m.id,
        name: m.name,
        planType: m.planType || null,
        description: m.description || '',
        price: num(m.price, 0),
        currency: m.currency || 'USD',
        durationDays: m.durationDays,
        stripePriceId: m.stripePriceId || null,
        badge: m.badge || '',
        color: m.color || '#7C3AED',
        buttonColor: m.buttonColor || '#7C3AED',
        buttonText: m.buttonText || '',
        maxConcurrentStreams: m.maxConcurrentStreams || 3,
        icon: m.icon || '🚀',
        features: Array.isArray(m.features) ? m.features : [],
        sellerCommission: num(m.sellerCommission, 0),
        isActive: Boolean(m.isActive),
        order: m.order || 0,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt
    };
}

function serializeEpisode(ep, { includeAdminFields = false } = {}) {
    if (!ep) return null;
    const hasBunnyVideo = Boolean(ep.bunnyVideoId);
    const base = {
        id: ep.id,
        _id: ep.id,
        title: ep.title,
        duration: ep.duration || '',
        description: ep.description || '',
        thumbnail: ep.thumbnail || '',
        order: ep.order || 0,
        hasBunnyVideo,
        // No exponer URLs privadas ni tokens en el catálogo público
        videoUrl: includeAdminFields ? (ep.videoUrl || '') : (hasBunnyVideo ? '' : (ep.videoUrl || ''))
    };
    if (includeAdminFields) {
        base.bunnyLibraryId = ep.bunnyLibraryId || '';
        base.bunnyVideoId = ep.bunnyVideoId || '';
    }
    return base;
}

function serializeChapter(ch, opts = {}) {
    if (!ch) return null;
    const episodes = Array.isArray(ch.episodes)
        ? [...ch.episodes].sort((a, b) => (a.order || 0) - (b.order || 0)).map((e) => serializeEpisode(e, opts))
        : [];
    return {
        id: ch.id,
        _id: ch.id,
        title: ch.title,
        description: ch.description || '',
        order: ch.order || 0,
        episodes
    };
}

function serializeCourse(c, opts = {}) {
    if (!c) return null;
    const chapters = Array.isArray(c.chapters)
        ? [...c.chapters].sort((a, b) => (a.order || 0) - (b.order || 0)).map((ch) => serializeChapter(ch, opts))
        : [];
    const totalEpisodes = chapters.reduce((acc, ch) => acc + ch.episodes.length, 0);
    return {
        id: c.id,
        _id: c.id,
        name: c.name,
        category: c.category,
        categoryId: c.categoryId || null,
        especializacion: c.especializacion || 'basico',
        order: c.order || 0,
        thumbnail: c.thumbnail || '/images/default-course.jpg',
        description: c.description || '',
        videoUrl: c.videoUrl || '',
        bunnyLibraryId: opts.includeAdminFields ? (c.bunnyLibraryId || '') : undefined,
        bunnyTrailerVideoId: opts.includeAdminFields ? (c.bunnyTrailerVideoId || '') : undefined,
        featured: Boolean(c.featured),
        chapters,
        totalChapters: chapters.length,
        totalEpisodes,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt
    };
}

function serializeCategory(cat) {
    if (!cat) return null;
    return {
        id: cat.id,
        _id: cat.id,
        name: cat.name,
        createdAt: cat.createdAt,
        updatedAt: cat.updatedAt
    };
}

function serializeBanner(b) {
    if (!b) return null;
    return {
        id: b.id,
        _id: b.id,
        title: b.title || '',
        subtitle: b.subtitle || '',
        imageUrl: b.imageUrl,
        linkUrl: b.linkUrl || '',
        order: b.order || 0,
        isActive: Boolean(b.isActive),
        createdAt: b.createdAt,
        updatedAt: b.updatedAt
    };
}

function serializeCoupon(c) {
    if (!c) return null;
    const applicableMembershipIds = Array.isArray(c.memberships)
        ? c.memberships.map((m) => m.membershipId)
        : [];
    return {
        id: c.id,
        _id: c.id,
        code: c.code,
        description: c.description || '',
        type: c.type,
        value: num(c.value, 0),
        currency: c.currency || 'USD',
        startsAt: c.startsAt || null,
        endsAt: c.endsAt || null,
        isActive: Boolean(c.isActive),
        maxRedemptions: c.maxRedemptions || 0,
        redeemedCount: c.redeemedCount || 0,
        perUserLimit: c.perUserLimit || 0,
        applicableMembershipIds,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt
    };
}

function serializeSettings(s) {
    if (!s) return null;
    return {
        id: s.id,
        _id: s.id,
        presentationVideoUrl: s.presentationVideoUrl || '',
        presentationVideoTitle: s.presentationVideoTitle || '',
        companyName: s.companyName || 'IATIBET ZUREON',
        logoUrl: s.logoUrl || '',
        membershipOfferBannerText: s.membershipOfferBannerText || '',
        membershipOfferDurationHours: s.membershipOfferDurationHours || 0,
        membershipOfferDurationMinutes: s.membershipOfferDurationMinutes || 0,
        membershipShowFaq: s.membershipShowFaq !== undefined ? Boolean(s.membershipShowFaq) : true,
        membershipOfferEndsAt: s.membershipOfferEndsAt || null,
        updatedAt: s.updatedAt
    };
}

function serializeLandingConfig(lc) {
    if (!lc) return null;
    return {
        id: lc.id,
        _id: lc.id,
        heroTitle: lc.heroTitle,
        heroSubtitle: lc.heroSubtitle,
        heroTrustItems: Array.isArray(lc.heroTrustItems) ? lc.heroTrustItems : [],
        featuresTitle: lc.featuresTitle,
        featuresSubtitle: lc.featuresSubtitle,
        features: Array.isArray(lc.features) ? lc.features : [],
        faqTitle: lc.faqTitle,
        faqSubtitle: lc.faqSubtitle,
        faqs: Array.isArray(lc.faqs) ? lc.faqs : [],
        guaranteeTitle: lc.guaranteeTitle,
        guaranteeDescription: lc.guaranteeDescription,
        guaranteeIcon: lc.guaranteeIcon,
        updatedAt: lc.updatedAt
    };
}

function serializeTransaction(t) {
    if (!t) return null;
    return {
        id: t.id,
        _id: t.id,
        userId: t.userId,
        type: t.type,
        amount: num(t.amount, 0),
        status: t.status,
        description: t.description || '',
        orderId: t.orderId || '',
        sourceUserId: t.sourceUserId || null,
        membershipId: t.membershipId || null,
        createdAt: t.createdAt
    };
}

async function resolveBannerMedia(banner) {
    if (!banner) return null;
    const serialized = serializeBanner(banner);
    serialized.imageUrl = await resolveImageUrl(serialized.imageUrl);
    return serialized;
}

async function resolveSettingsMedia(settings) {
    if (!settings) return null;
    const serialized = serializeSettings(settings);
    serialized.logoUrl = await resolveImageUrl(serialized.logoUrl);
    return serialized;
}

async function resolveCourseMedia(course, opts = {}) {
    if (!course) return null;
    const serialized = serializeCourse(course, opts);
    serialized.thumbnail = await resolveImageUrl(serialized.thumbnail);
    await Promise.all(
        (serialized.chapters || []).map(async (ch) => {
            await Promise.all(
                (ch.episodes || []).map(async (ep) => {
                    if (ep.thumbnail) ep.thumbnail = await resolveImageUrl(ep.thumbnail);
                })
            );
        })
    );
    return serialized;
}

module.exports = {
    num,
    userHasActiveMembership,
    serializeUser,
    serializeMembership,
    serializeEpisode,
    serializeChapter,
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
};
