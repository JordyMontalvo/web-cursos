const SENSITIVE_KEYS = /password|pass|token|secret|key|authorization|cookie|credit|card/i;

function sanitize(value) {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map(sanitize);
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (SENSITIVE_KEYS.test(k)) {
                out[k] = '[REDACTED]';
            } else if (v instanceof Error) {
                out[k] = { message: v.message, name: v.name };
            } else {
                out[k] = sanitize(v);
            }
        }
        return out;
    }
    return value;
}

function log(level, event, meta = {}) {
    const entry = {
        timestamp: new Date().toISOString(),
        level,
        service: 'iatibet-api',
        event,
        ...sanitize(meta)
    };
    const line = JSON.stringify(entry);
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
}

module.exports = {
    info: (event, meta) => log('info', event, meta),
    warn: (event, meta) => log('warn', event, meta),
    error: (event, meta) => log('error', event, meta)
};
