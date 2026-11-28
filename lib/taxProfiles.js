// Información fiscal (TAX) de vendedores y directores de ventas.
// Se usa en server.js y en api/seller.js (Vercel), por eso recibe los modelos como parámetro.
const { getLegalDocument } = require('./legalDocs');

const ROLES = { vendedor: 'Vendedor', director: 'Director de ventas' };
const FIELDS = {
    legalName: ['Nombre legal completo', 150],
    citizenshipCountry: ['País de ciudadanía', 80],
    taxId: ['Número de identificación fiscal local', 40],
    street: ['Dirección: calle y número', 200],
    city: ['Ciudad', 100],
    state: ['Estado o provincia', 100],
    postalCode: ['Código postal', 20]
};
const US_EXCLUSION_LABEL = 'Confirmo la declaración de exclusión de EE. UU.';
const TRUTH_LABEL = 'Certifico la veracidad de la información declarada.';

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// La firma coincide sin distinguir mayúsculas ni espacios repetidos (las tildes sí cuentan)
const sameName = (a, b) => clean(a).normalize('NFC').toLocaleLowerCase('es') === clean(b).normalize('NFC').toLocaleLowerCase('es');
const maskTaxId = id => '•••••••' + (id.length > 3 ? id.slice(-3) : id.slice(-1));
const fail = (status, message, extra = {}) => ({ status, body: { success: false, message, ...extra } });

// IP desde la que llega el envío. Nunca se toma del contenido del formulario.
// En Vercel las cabeceras las escribe la plataforma. En un servidor propio solo se
// aceptan si la conexión viene de un proxy en la misma máquina (por ejemplo Nginx).
function clientIp(req, { vercel = false } = {}) {
    const headers = req.headers || {};
    const list = value => String(value || '').split(',').map(v => v.trim()).filter(Boolean);
    if (vercel) return list(headers['x-real-ip'])[0] || list(headers['x-forwarded-for'])[0] || '';
    const direct = req.socket?.remoteAddress || '';
    if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(direct)) {
        return list(headers['x-real-ip'])[0] || list(headers['x-forwarded-for']).pop() || direct;
    }
    return direct;
}

// Texto fiscal vigente del rol. version cambia cada vez que la empresa lo guarda.
async function currentDeclaration(LegalDocument, role) {
    const { body } = await getLegalDocument(LegalDocument, `${role}_fiscal`);
    const { content, updatedAt } = body.document;
    return { content, version: updatedAt ? new Date(updatedAt).toISOString() : '' };
}

// Vista de consulta: nunca devuelve el número fiscal completo
function publicProfile(profile) {
    return {
        legalName: profile.legalName,
        citizenshipCountry: profile.citizenshipCountry,
        taxIdMasked: maskTaxId(profile.taxId),
        signed: true,
        signedAt: profile.signedAt
    };
}

async function getTaxStatus(TaxProfile, LegalDocument, user) {
    if (!user || !ROLES[user.role]) return fail(403, 'Solo disponible para vendedores y directores de ventas.');
    const profile = await TaxProfile.findOne({ userId: user._id }).lean();
    if (profile) return { status: 200, body: { success: true, required: false, profile: publicProfile(profile) } };
    const declaration = await currentDeclaration(LegalDocument, user.role);
    // Sin texto publicado no hay nada que firmar: no se exige todavía
    return { status: 200, body: { success: true, required: !!declaration.content, profile: null, declaration } };
}

async function submitTaxProfile(TaxProfile, LegalDocument, user, input = {}, { ip } = {}) {
    if (!user || !ROLES[user.role]) return fail(403, 'Solo disponible para vendedores y directores de ventas.');
    if (await TaxProfile.exists({ userId: user._id })) return fail(409, 'Tu información fiscal ya fue registrada.', { alreadyRegistered: true });

    const data = {};
    for (const [key, [label, max]] of Object.entries(FIELDS)) {
        if (typeof input[key] !== 'string' || !clean(input[key])) return fail(400, `Completa el campo "${label}".`);
        data[key] = clean(input[key]);
        if (data[key].length > max) return fail(400, `"${label}" admite hasta ${max} caracteres.`);
    }
    if (input.usExclusionConfirmed !== true || input.truthCertified !== true) {
        return fail(400, 'Debes marcar las dos declaraciones.');
    }
    if (typeof input.signature !== 'string' || !sameName(input.signature, data.legalName)) {
        return fail(400, 'La firma debe coincidir con tu nombre legal completo.');
    }
    const declaration = await currentDeclaration(LegalDocument, user.role);
    if (!declaration.content) return fail(409, 'El texto fiscal todavía no está disponible.');
    if (input.declarationVersion !== declaration.version) {
        return fail(409, 'El texto fiscal cambió. Vuelve a leerlo antes de firmar.', { declarationChanged: true });
    }

    try {
        const profile = await TaxProfile.create({
            ...data,
            userId: user._id,
            role: user.role,
            declarationText: declaration.content,
            declarationVersion: declaration.version,
            accountEmail: user.email,
            ipAddress: ip || 'no disponible',
            usExclusionConfirmed: true,
            truthCertified: true,
            signature: clean(input.signature),
            signedAt: new Date() // la fecha y hora las pone el sistema
        });
        return { status: 201, body: { success: true, required: false, profile: publicProfile(profile) } };
    } catch (error) {
        if (error.code === 11000) return fail(409, 'Tu información fiscal ya fue registrada.', { alreadyRegistered: true });
        throw error;
    }
}

const utcDate = value => new Date(value).toISOString().replace('T', ' ').slice(0, 19) + ' (UTC)';

function renderPdf(profile) {
    // Se carga solo al generar la constancia: si la librería fallara en el servidor,
    // no debe impedir que arranquen el resto de las rutas del vendedor
    const PDFDocument = require('pdfkit');
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: 'Constancia de información fiscal (TAX)' } });
        const chunks = [];
        doc.on('data', c => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const heading = text => doc.moveDown(0.8).font('Helvetica-Bold').fontSize(12).fillColor('#4c1d95').text(text).moveDown(0.3).fillColor('#111111');
        const row = (label, value) => doc.fontSize(10).font('Helvetica-Bold').text(`${label}: `, { continued: true }).font('Helvetica').text(value);
        const signedAt = utcDate(profile.signedAt);

        doc.font('Helvetica-Bold').fontSize(18).fillColor('#4c1d95').text('IATIBET ZUREON');
        doc.fontSize(13).fillColor('#111111').text('Constancia de información fiscal (TAX)');

        heading('Datos declarados');
        row('Rol', ROLES[profile.role]);
        row('Nombre legal', profile.legalName);
        row('País de ciudadanía', profile.citizenshipCountry);
        row('Identificación fiscal', maskTaxId(profile.taxId).replace(/•/g, '*'));
        row('Calle y número', profile.street);
        row('Ciudad', profile.city);
        row('Estado o provincia', profile.state);
        row('Código postal', profile.postalCode);

        heading('Declaraciones y condiciones fiscales (texto firmado)');
        if (profile.declarationVersion) {
            row('Versión de las condiciones', utcDate(profile.declarationVersion));
            doc.moveDown(0.4);
        }
        doc.font('Helvetica').fontSize(10).text(profile.declarationText.replace(/^## /gm, '').replace(/\*\*(.+?)\*\*/g, '$1'), { lineGap: 2 });

        heading('Confirmaciones');
        doc.font('Helvetica').fontSize(10).text(`[X] ${US_EXCLUSION_LABEL}`).text(`[X] ${TRUTH_LABEL}`);

        heading('Firma electrónica');
        row('Firmado por', profile.signature);
        row('Fecha y hora', signedAt);
        row('Código de constancia', String(profile._id));
        doc.end();
    });
}

// Devuelve { status, body } si no hay constancia, o { pdf, fileName }
async function getTaxConstancy(TaxProfile, user) {
    if (!user || !ROLES[user.role]) return fail(403, 'Solo disponible para vendedores y directores de ventas.');
    const profile = await TaxProfile.findOne({ userId: user._id }).lean();
    if (!profile) return fail(404, 'Todavía no registraste tu información fiscal.');
    return { pdf: await renderPdf(profile), fileName: 'constancia-fiscal.pdf' };
}

module.exports = { getTaxStatus, submitTaxProfile, getTaxConstancy, clientIp };
