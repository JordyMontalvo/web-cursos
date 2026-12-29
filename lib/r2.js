const crypto = require('crypto');
const path = require('path');
const {
    S3Client,
    GetObjectCommand,
    PutObjectCommand,
    DeleteObjectCommand,
    ListObjectsV2Command
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const ALLOWED_FOLDERS = new Set(['banners', 'series', 'cursos', 'episodios', 'branding', 'general']);
const presignCache = new Map(); // key -> { url, expiresAtMs }

let cachedClient = null;
let cachedSignature = '';

function getR2Config() {
    const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
    const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
    const endpoint = (process.env.R2_ENDPOINT || '').trim().replace(/\/+$/, '');
    const bucket = (process.env.R2_BUCKET_NAME || '').trim();
    const ttlSeconds = Math.min(7200, Math.max(60, Number(process.env.R2_PRESIGN_TTL_SECONDS || 3600)));
    return { accessKeyId, secretAccessKey, endpoint, bucket, ttlSeconds };
}

function isR2Configured() {
    const cfg = getR2Config();
    return Boolean(cfg.accessKeyId && cfg.secretAccessKey && cfg.endpoint && cfg.bucket);
}

function getR2Client() {
    const cfg = getR2Config();
    if (!isR2Configured()) {
        throw new Error('Cloudflare R2 no está configurado en variables de entorno.');
    }
    const sig = `${cfg.endpoint}|${cfg.accessKeyId}|${cfg.bucket}`;
    if (!cachedClient || cachedSignature !== sig) {
        cachedClient = new S3Client({
            region: 'auto',
            endpoint: cfg.endpoint,
            forcePathStyle: true,
            credentials: {
                accessKeyId: cfg.accessKeyId,
                secretAccessKey: cfg.secretAccessKey
            }
        });
        cachedSignature = sig;
    }
    return { client: cachedClient, cfg };
}

function sanitizeKey(rawKey) {
    const key = String(rawKey || '').trim().replace(/^\/+/, '');
    if (!key) throw new Error('Clave de objeto R2 vacía.');
    if (key.includes('..') || key.includes('\\') || key.includes('\0')) {
        throw new Error('Clave de objeto R2 inválida.');
    }
    return key;
}

function isR2Reference(value) {
    const raw = String(value || '').trim();
    if (!raw) return false;
    if (raw.startsWith('r2://')) return true;
    if (/^(https?:|data:|blob:)/i.test(raw)) return false;
    if (raw.startsWith('/')) return false;
    return true;
}

function extractKeyFromPresignedUrl(value) {
    const raw = String(value || '').trim();
    if (!raw || !/^https?:\/\//i.test(raw)) return null;
    const cfg = getR2Config();
    if (!cfg.endpoint || !cfg.bucket) return null;
    try {
        const u = new URL(raw);
        const ep = new URL(cfg.endpoint);
        if (u.host !== ep.host) return null;
        const prefix = `/${cfg.bucket}/`;
        if (!u.pathname.startsWith(prefix)) return null;
        const key = decodeURIComponent(u.pathname.slice(prefix.length));
        return key ? sanitizeKey(key) : null;
    } catch {
        return null;
    }
}

/**
 * Normaliza la referencia de imagen que se guarda en PostgreSQL:
 * - Si es una Presigned URL de nuestro bucket R2 -> guarda 'r2://<key>' (nunca la URL temporal).
 * - Si empieza por 'r2://' -> limpia y devuelve 'r2://<key>'.
 * - Si es una clave relativa tipo 'carteleras-privada-t01/t1-ep01-c01.jpeg' -> 'r2://<key>'.
 * - Si es '/images/...', '/uploads/...', URL externa o data: -> se deja intacta.
 */
function normalizeStoredImageRef(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';

    const fromPresigned = extractKeyFromPresignedUrl(raw);
    if (fromPresigned) return `r2://${fromPresigned}`;

    if (raw.startsWith('r2://')) {
        return `r2://${sanitizeKey(raw.slice(5))}`;
    }

    if (isR2Reference(raw)) {
        return `r2://${sanitizeKey(raw)}`;
    }

    return raw;
}

function stripR2Prefix(keyOrRef) {
    const raw = String(keyOrRef || '').trim();
    const withoutPrefix = raw.startsWith('r2://') ? raw.slice(5) : raw;
    return sanitizeKey(withoutPrefix);
}

async function getPresignedReadUrl(keyOrRef, { ttlSeconds } = {}) {
    const { client, cfg } = getR2Client();
    const key = stripR2Prefix(keyOrRef);
    const ttl = Math.min(7200, Math.max(60, Number(ttlSeconds || cfg.ttlSeconds)));
    const now = Date.now();

    const cacheKey = `${cfg.bucket}:${key}:${ttl}`;
    const hit = presignCache.get(cacheKey);
    if (hit && hit.refreshAfterMs > now) {
        return { key, url: hit.url, expiresAt: new Date(hit.expiresAtMs).toISOString() };
    }

    const command = new GetObjectCommand({ Bucket: cfg.bucket, Key: key });
    const url = await getSignedUrl(client, command, { expiresIn: ttl });
    const expiresAtMs = now + ttl * 1000;
    const refreshAfterMs = now + Math.floor(ttl / 2) * 1000;

    if (presignCache.size > 1000) {
        const oldestKey = presignCache.keys().next().value;
        presignCache.delete(oldestKey);
    }
    presignCache.set(cacheKey, { url, expiresAtMs, refreshAfterMs });

    return { key, url, expiresAt: new Date(expiresAtMs).toISOString() };
}

async function resolveImageUrl(value, opts) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    if (!isR2Reference(raw)) return raw;
    if (!isR2Configured()) return raw;
    const { url } = await getPresignedReadUrl(raw, opts);
    return url;
}

async function uploadBufferToR2({ buffer, contentType, originalName, folder = 'general' }) {
    const { client, cfg } = getR2Client();
    const safeFolder = ALLOWED_FOLDERS.has(folder) ? folder : 'general';
    const rawExt = path.extname(String(originalName || '')).toLowerCase();
    const ext = /^\.(jpe?g|png|gif|webp)$/.test(rawExt) ? rawExt : '.jpg';
    const key = `${safeFolder}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`;

    await client.send(new PutObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType || 'application/octet-stream',
        CacheControl: 'private, max-age=31536000'
    }));

    const signed = await getPresignedReadUrl(key);
    return {
        key,
        r2Ref: `r2://${key}`,
        signedUrl: signed.url,
        expiresAt: signed.expiresAt
    };
}

async function deleteObjectFromR2(keyOrRef) {
    const { client, cfg } = getR2Client();
    const key = stripR2Prefix(keyOrRef);
    await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }));
    for (const k of presignCache.keys()) {
        if (k.startsWith(`${cfg.bucket}:${key}:`)) presignCache.delete(k);
    }
    return { deleted: true, key };
}

async function listObjectsInR2({ prefix = '', maxKeys = 100 } = {}) {
    const { client, cfg } = getR2Client();
    const safePrefix = prefix ? sanitizeKey(prefix) : undefined;
    const limit = Math.max(1, Math.min(500, Number(maxKeys) || 100));
    const resp = await client.send(new ListObjectsV2Command({
        Bucket: cfg.bucket,
        Prefix: safePrefix,
        MaxKeys: limit
    }));

    const items = resp.Contents || [];
    return Promise.all(items.map(async (item) => {
        const signed = await getPresignedReadUrl(item.Key);
        return {
            key: item.Key,
            r2Ref: `r2://${item.Key}`,
            size: item.Size || 0,
            lastModified: item.LastModified ? item.LastModified.toISOString() : null,
            url: signed.url,
            expiresAt: signed.expiresAt
        };
    }));
}

module.exports = {
    getR2Config,
    isR2Configured,
    getR2Client,
    sanitizeKey,
    isR2Reference,
    extractKeyFromPresignedUrl,
    normalizeStoredImageRef,
    getPresignedReadUrl,
    resolveImageUrl,
    uploadBufferToR2,
    deleteObjectFromR2,
    listObjectsInR2
};
