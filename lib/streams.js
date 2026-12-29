// Pantallas simultáneas (máximo 3) e historial de reproducción.
const { prisma } = require('./prisma');

const STALE_SECONDS = 75; // sin señal durante este tiempo, la pantalla queda libre
const MAX_STREAMS = 3;

async function streamLimit(user, client = prisma) {
    const plan = user.activeMembershipId
        ? await client.membership.findUnique({ where: { id: user.activeMembershipId }, select: { maxConcurrentStreams: true } })
        : null;
    return Math.min(MAX_STREAMS, Math.max(1, plan?.maxConcurrentStreams || MAX_STREAMS));
}

const otherScreens = (client, userId, jti) => client.userSession.count({
    where: {
        userId, revokedAt: null, isPlaying: true, expiresAt: { gt: new Date() },
        lastPing: { gt: new Date(Date.now() - STALE_SECONDS * 1000) },
        NOT: { jti }
    }
});

// claim = ocupar la pantalla; sin claim solo consulta. La empresa (admin) no tiene tope.
async function checkScreen(user, jti, { claim = false } = {}) {
    return prisma.$transaction(async (tx) => {
        // Bloquea la fila del usuario: dos equipos a la vez no pueden tomar el mismo cupo
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
        const limit = await streamLimit(user, tx);
        if (user.role !== 'admin' && await otherScreens(tx, user.id, jti) >= limit) return { allowed: false, limit };
        if (claim) await tx.userSession.updateMany({ where: { jti }, data: { isPlaying: true, lastPing: new Date() } });
        return { allowed: true, limit };
    });
}

const releaseScreen = (jti) => prisma.userSession.updateMany({ where: { jti }, data: { isPlaying: false } });

const limitMessage = (limit) => `Tu cuenta ya se está utilizando en el máximo de ${limit} ${limit === 1 ? 'dispositivo' : 'dispositivos simultáneos'} permitidos por tu membresía.`;

async function saveProgress(userId, episodeId, seconds, duration) {
    const progressSeconds = Math.max(0, Math.round(Number(seconds) || 0));
    const durationSeconds = Math.max(0, Math.round(Number(duration) || 0));
    // Sin posición (reproductor que no la informa) solo se anota que se vio
    const known = durationSeconds > 0
        ? { progressSeconds, durationSeconds, completed: progressSeconds >= durationSeconds * 0.9 }
        : {};
    await prisma.watchHistory.upsert({
        where: { userId_episodeId: { userId, episodeId } },
        update: { ...known, lastWatchedAt: new Date() },
        create: { userId, episodeId, ...known }
    });
}

async function resumeSeconds(userId, episodeId) {
    const row = await prisma.watchHistory.findUnique({ where: { userId_episodeId: { userId, episodeId } } });
    return row && !row.completed ? row.progressSeconds : 0;
}

async function lastWatched(userId) {
    const row = await prisma.watchHistory.findFirst({
        where: { userId },
        orderBy: { lastWatchedAt: 'desc' },
        include: { episode: { include: { chapter: { include: { course: true } } } } }
    });
    if (!row) return null;
    const course = row.episode.chapter.course;
    return {
        courseId: course.id,
        courseName: course.name,
        courseThumbnail: course.thumbnail,
        lastEpisodeName: row.episode.title,
        progress: row.durationSeconds ? Math.min(100, Math.round(row.progressSeconds * 100 / row.durationSeconds)) : 0
    };
}

async function viewersLastDays(days = 7) {
    const rows = await prisma.watchHistory.findMany({
        where: { lastWatchedAt: { gt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) } },
        distinct: ['userId'],
        select: { userId: true }
    });
    return rows.length;
}

module.exports = { STALE_SECONDS, streamLimit, checkScreen, releaseScreen, limitMessage, saveProgress, resumeSeconds, lastWatched, viewersLastDays };
