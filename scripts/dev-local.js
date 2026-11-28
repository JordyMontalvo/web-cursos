// Arranque seguro para desarrollo en tu PC: `npm run dev:local`
// Usa una base de datos local de pruebas y no envía correos.
// dotenv no reemplaza variables ya definidas, así que estos valores
// mandan sobre lo que haya en .env.
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
    console.error(`Se necesita Node 22 o superior (tienes ${process.versions.node}). Usa .\\iniciar-local.ps1`);
    process.exit(1);
}

process.env.USE_LOCAL_DB = 'true';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/iatibet_dev';
process.env.ENABLE_EMAIL = 'false';

require('../server.js');
