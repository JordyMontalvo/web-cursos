const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getBunnyConfig() {
    return {
        libraryId: (process.env.BUNNY_LIBRARY_ID || '').trim(),
        cdnHostname: (process.env.BUNNY_CDN_HOSTNAME || '').trim(),
        tokenAuthKey: (process.env.BUNNY_TOKEN_AUTH_KEY || '').trim(),
        ttlSeconds: Math.min(10800, Math.max(60, Number(process.env.BUNNY_TOKEN_TTL_SECONDS || 3600)))
    };
}

/**
 * Extrae { libraryId, videoId } desde un UUID directo de Bunny o desde una URL
 * iframe.mediadelivery.net/embed/{lib}/{uuid} o {host}.b-cdn.net/{uuid}/...
 */
function extractBunnyVideoInfo(input) {
    const raw = String(input || '').trim();
    if (!raw) return null;

    if (UUID_RE.test(raw)) {
        return { libraryId: getBunnyConfig().libraryId || null, videoId: raw.toLowerCase() };
    }

    const embedMatch = raw.match(/mediadelivery\.net\/(?:embed|play)\/(\d+)\/([0-9a-f-]{36})/i);
    if (embedMatch && UUID_RE.test(embedMatch[2])) {
        return { libraryId: embedMatch[1], videoId: embedMatch[2].toLowerCase() };
    }

    const cdnMatch = raw.match(/b-cdn\.net\/([0-9a-f-]{36})\//i);
    if (cdnMatch && UUID_RE.test(cdnMatch[1])) {
        return { libraryId: getBunnyConfig().libraryId || null, videoId: cdnMatch[1].toLowerCase() };
    }

    return null;
}

/**
 * Genera una URL de reproducción embed firmada temporalmente para Bunny Stream:
 *   token = SHA256(tokenAuthKey + videoId + expires) (hex)
 */
function generateSignedEmbedUrl(videoId, { libraryId, ttlSeconds } = {}) {
    const cfg = getBunnyConfig();
    const lib = (libraryId || cfg.libraryId || '').trim();
    const vid = String(videoId || '').trim().toLowerCase();

    if (!cfg.tokenAuthKey) {
        throw new Error('BUNNY_TOKEN_AUTH_KEY no está configurado.');
    }
    if (!lib) {
        throw new Error('BUNNY_LIBRARY_ID no está configurado.');
    }
    if (!UUID_RE.test(vid)) {
        throw new Error('El video ID de Bunny Stream no es válido.');
    }

    const ttl = Math.min(10800, Math.max(60, Number(ttlSeconds || cfg.ttlSeconds)));
    const expires = Math.floor(Date.now() / 1000) + ttl;
    const token = crypto
        .createHash('sha256')
        .update(`${cfg.tokenAuthKey}${vid}${expires}`)
        .digest('hex');

    const embedUrl = `https://iframe.mediadelivery.net/embed/${lib}/${vid}?token=${token}&expires=${expires}&autoplay=false&preload=true`;
    return {
        libraryId: lib,
        videoId: vid,
        embedUrl,
        expires,
        expiresAt: new Date(expires * 1000).toISOString()
    };
}

/**
 * Genera URL HLS firmada directamente contra el CDN de Bunny (Base64URL SHA-256).
 */
function generateSignedCdnUrl(videoId, { filePath, ttlSeconds } = {}) {
    const cfg = getBunnyConfig();
    const vid = String(videoId || '').trim().toLowerCase();
    if (!cfg.tokenAuthKey || !cfg.cdnHostname) {
        throw new Error('BUNNY_TOKEN_AUTH_KEY o BUNNY_CDN_HOSTNAME no están configurados.');
    }
    const targetPath = filePath || `/${vid}/playlist.m3u8`;
    const ttl = Math.min(10800, Math.max(60, Number(ttlSeconds || cfg.ttlSeconds)));
    const expires = Math.floor(Date.now() / 1000) + ttl;
    const token = crypto
        .createHash('sha256')
        .update(`${cfg.tokenAuthKey}${targetPath}${expires}`)
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');

    return {
        url: `https://${cfg.cdnHostname}${targetPath}?token=${token}&expires=${expires}`,
        expires,
        expiresAt: new Date(expires * 1000).toISOString()
    };
}

module.exports = {
    getBunnyConfig,
    extractBunnyVideoInfo,
    generateSignedEmbedUrl,
    generateSignedCdnUrl
};
