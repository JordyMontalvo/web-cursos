#!/usr/bin/env node
/**
 * Backup de solo lectura de MongoDB de producción (cursos_db) a JSON local.
 * No imprime credenciales ni PII: únicamente nombres de colección y conteos.
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const DEFAULT_OUT = path.resolve(
    '/Users/jordymontalvo/.gemini/antigravity/brain/63a4b052-3827-428b-b0c7-1c09ab7fb676/scratch/mongo_backup_cursos_db.json'
);

const outArg = process.argv.find((a) => a.startsWith('--out='));
const outPath = outArg ? path.resolve(outArg.slice('--out='.length)) : DEFAULT_OUT;

function serializeValue(val) {
    if (val === null || val === undefined) return val;
    if (val instanceof Date) return { $date: val.toISOString() };
    if (val && typeof val === 'object' && val._bsontype === 'ObjectId') {
        return { $oid: val.toHexString() };
    }
    if (val && typeof val === 'object' && val.constructor && val.constructor.name === 'ObjectId') {
        return { $oid: val.toString() };
    }
    if (Array.isArray(val)) return val.map(serializeValue);
    if (typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
            out[k] = serializeValue(v);
        }
        return out;
    }
    return val;
}

async function main() {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
        console.error('MONGODB_URI no está definido en .env');
        process.exit(1);
    }

    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
    const db = mongoose.connection.db;
    const cols = await db.listCollections().toArray();
    const names = cols.map((c) => c.name).sort((a, b) => a.localeCompare(b));

    const dump = {
        database: db.databaseName,
        exportedAt: new Date().toISOString(),
        collections: {}
    };

    console.log(`Respaldando base de datos: ${db.databaseName}`);
    for (const name of names) {
        const docs = await db.collection(name).find({}).toArray();
        dump.collections[name] = docs.map(serializeValue);
        console.log(`  - ${name}: ${docs.length}`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(dump, null, 2), { encoding: 'utf8', mode: 0o600 });
    console.log(`Backup guardado en: ${outPath}`);

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Error en backup:', err.message);
    try { await mongoose.disconnect(); } catch {}
    process.exit(1);
});
