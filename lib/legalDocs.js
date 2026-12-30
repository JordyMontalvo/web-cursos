// Documentos legales que la empresa administra desde el panel — Prisma/PostgreSQL.
const { prisma } = require('./prisma');

const MAX_LENGTH = 100000;

// El cliente final no tiene textos propios en la plataforma: se le muestra un único
// enlace (términos y política de privacidad juntos) que se cambia desde el panel.
const LINK_KEY = 'cliente_enlace';
const DEFAULT_LINK = 'https://iatibet.com/terminos-y-condiciones-y-politica-de-privacidad-iatibet-llc/';

const DEFAULTS = {
    vendedor_terminos: `## 1. Objeto y Alcance del Programa
El presente acuerdo establece las condiciones de colaboración comercial entre el solicitante ("Vendedor") y la plataforma **IATIBET ZUREON** ("La Empresa"). Al registrarse, el Vendedor obtiene el derecho no exclusivo de recomendar y promover membresías oficiales de la plataforma.

## 2. Generación y Uso del Código de Vendedor
El sistema asignará de forma automática e irrevocable un código alfanumérico único para cada Vendedor (ej. TB7K92Q4). El Vendedor no podrá alterar, transferir ni sustituir dicho identificador. Cualquier intento de manipulación técnica causará la anulación de la cuenta comercial.

## 3. Atribución de Ventas y Comisiones
Las compras de membresías efectuadas por clientes finales a través del enlace del Vendedor quedarán vinculadas permanentemente al mismo. Las comisiones generadas se acreditarán según el porcentaje comercial fijado y serán liquidables bajo las reglas del apartado de retiros.

## 4. Conducta Ética y Representación
El Vendedor se compromete a promocionar la plataforma de forma veraz y transparente, sin ofrecer promesas financieras engañosas, spam ni conductas desleales. Queda prohibido publicitar enlaces haciéndose pasar por la cuenta principal de la empresa.

## 5. Aceptación Formal y Registro
Al pulsar "Aceptar", usted declara bajo juramento haber leído en su totalidad este documento, ser mayor de edad en su país de residencia y aceptar de manera vinculante los derechos y obligaciones estipulados. La fecha, hora y versión del presente acuerdo se registrarán en su perfil.`,

    director_terminos: `## Parte I — Términos y Condiciones

## 1. Objeto y Alcance
El presente documento regula la relación comercial entre el solicitante ("Director de Ventas" o "Director") y la plataforma **IATIBET ZUREON** ("La Empresa"). El Director obtiene el derecho no exclusivo de promover membresías oficiales y de formar un equipo comercial propio.

## 2. Alcance del Rol
El Director puede: (a) vender membresías a sus propios clientes finales; (b) invitar vendedores a su equipo y consultar sus ventas; y (c) recomendar a otros directores, cada uno con su propio equipo. El Director **no** administra series, planes ni configuraciones, y no tiene acceso general a la plataforma ni a la cuenta empresa.

## 3. Código de Director
El sistema asignará de forma automática un código alfanumérico único (ej. TD7K92Q4), que no contiene nombres ni datos del documento y no puede editarse, transferirse ni sustituirse.

## 4. Conducta Ética y Representación
El Director y su equipo promocionarán la plataforma de forma veraz y transparente, sin promesas financieras engañosas, spam ni conductas desleales. Queda prohibido presentarse como la cuenta principal de la Empresa.

## Parte II — Contrato del Director de Ventas

## 5. Atribución de Ventas y Equipo
Las compras realizadas mediante el enlace del Director quedan vinculadas a él. Los vendedores que se registren con su enlace de invitación forman parte de su equipo y el Director podrá consultar sus ventas. Los directores que se registren con su enlace figurarán como recomendados por él.

## 6. Comisiones y Liquidación
Las comisiones se acreditarán según el porcentaje comercial vigente fijado por la Empresa y serán liquidables bajo las reglas del apartado de retiros.

## 7. Responsabilidad sobre el Equipo
El Director se compromete a orientar a su equipo en el cumplimiento de estos términos. La Empresa podrá suspender cuentas que incumplan las normas de conducta.

## 8. Aceptación Formal y Registro
Al pulsar "Aceptar", usted declara haber leído en su totalidad los Términos y Condiciones y el Contrato del Director, ser mayor de edad en su país de residencia y aceptar de manera vinculante los derechos y obligaciones estipulados. La versión del contrato aceptado, junto con su fecha y hora, se registrará en su perfil.`,

    [LINK_KEY]: DEFAULT_LINK,

    // Declaraciones del formulario de información fiscal (TAX): las escribe la empresa
    vendedor_fiscal: '',
    director_fiscal: ''
};

// Textos de las páginas editables desde el panel: son opcionales y más cortos.
// Vacío = no se muestra el mensaje de bienvenida, o queda el título original de Membresía.
const PAGE_TEXT_LIMITS = { portada_bienvenida: 2000, membresia_titulo: 80, membresia_subtitulo: 200, membresia_sello: 300 };
for (const key of Object.keys(PAGE_TEXT_LIMITS)) DEFAULTS[key] = '';

const KEYS = Object.keys(DEFAULTS);
const isValidKey = (key) => KEYS.includes(key);

function toResponse(key, saved) {
    return {
        key,
        content: saved ? saved.content : DEFAULTS[key],
        updatedAt: saved ? saved.updatedAt : null
    };
}

function isWebLink(value) {
    if (value.length > 2000 || /\s/.test(value)) return false;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.hostname.includes('.');
    } catch {
        return false;
    }
}

async function getLegalDocument(key) {
    if (!isValidKey(key)) return { status: 404, body: { success: false, message: 'Documento no encontrado' } };
    const saved = await prisma.legalDocument.findUnique({ where: { key } });
    return { status: 200, body: { success: true, document: toResponse(key, saved) } };
}

async function listLegalDocuments() {
    const saved = await prisma.legalDocument.findMany({ where: { key: { in: KEYS } } });
    return {
        status: 200,
        body: { success: true, documents: KEYS.map((key) => toResponse(key, saved.find((d) => d.key === key))) }
    };
}

async function saveLegalDocument(key, content) {
    if (!isValidKey(key)) return { status: 404, body: { success: false, message: 'Documento no encontrado' } };
    if (typeof content !== 'string' || (!content.trim() && !PAGE_TEXT_LIMITS[key])) {
        return { status: 400, body: { success: false, message: 'El texto no puede quedar vacío.' } };
    }
    if (content.length > MAX_LENGTH) {
        return { status: 400, body: { success: false, message: `El texto supera el máximo de ${MAX_LENGTH} caracteres.` } };
    }
    const cleanContent = content.replace(/\r\n/g, '\n').trim();
    if (PAGE_TEXT_LIMITS[key] && cleanContent.length > PAGE_TEXT_LIMITS[key]) {
        return { status: 400, body: { success: false, message: `El texto supera el máximo de ${PAGE_TEXT_LIMITS[key]} caracteres.` } };
    }
    if (key === LINK_KEY && !isWebLink(cleanContent)) {
        return { status: 400, body: { success: false, message: 'Escribe un enlace completo que empiece con https://' } };
    }
    const saved = await prisma.legalDocument.upsert({
        where: { key },
        update: { content: cleanContent, updatedAt: new Date() },
        create: { key, content: cleanContent, updatedAt: new Date() }
    });
    return { status: 200, body: { success: true, document: toResponse(key, saved) } };
}

module.exports = { KEYS, DEFAULTS, LINK_KEY, DEFAULT_LINK, getLegalDocument, listLegalDocuments, saveLegalDocument };
