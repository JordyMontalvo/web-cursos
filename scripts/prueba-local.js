// Prueba de humo local: registro, login y paneles.
// Uso (con Node 22+): node scripts/prueba-local.js
//                     node scripts/prueba-local.js --mantener   (deja el servidor y los datos para probar en el navegador)
// Necesita un PostgreSQL en este mismo equipo. Indica su conexión en PRUEBA_DATABASE_URL:
//   postgresql://usuario:clave@127.0.0.1:5432/postgres
// Crea una base temporal, la borra al terminar, no envía correos ni toca otras bases.
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const bcrypt = require('bcryptjs');
const { PrismaClient } = require('@prisma/client');

const PORT = Number(process.env.PRUEBA_PORT) || 3100;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_URL = new URL(process.env.PRUEBA_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/postgres');
// Protección: estas pruebas crean y borran datos, así que solo se permiten en este equipo
if (!['127.0.0.1', 'localhost'].includes(SERVER_URL.hostname)) {
    console.error('PRUEBA_DATABASE_URL debe apuntar a un PostgreSQL de este equipo.');
    process.exit(1);
}
const DB_NAME = `iatibet_prueba_${Date.now()}`;
const DB_URL = Object.assign(new URL(SERVER_URL), { pathname: `/${DB_NAME}` }).href;
let db;
const PASS = 'Prueba-Local-123'; // valor ficticio, solo para esta base temporal
const ADMIN = 'admin-prueba@iatibet.test';
const KEEP = process.argv.includes('--mantener');

let server;
let log = '';

async function onServer(sql) {
    const client = new PrismaClient({ datasourceUrl: SERVER_URL.href });
    try { await client.$executeRawUnsafe(sql); } finally { await client.$disconnect(); }
}

// Base temporal vacía con las tablas del proyecto, el administrador y un plan
async function prepare() {
    await onServer(`CREATE DATABASE "${DB_NAME}"`);
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
        { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: DB_URL }, stdio: 'pipe' });
    db = new PrismaClient({ datasourceUrl: DB_URL });
    await db.user.create({ data: { name: 'Administrador', email: ADMIN, passwordHash: await bcrypt.hash(PASS, 10), role: 'admin' } });
    await db.membership.create({ data: { name: 'Mensual', price: 10, planType: 'mensual', durationDays: 30 } });

    server = spawn(process.execPath, ['server.js'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(PORT), DATABASE_URL: DB_URL,
            JWT_SECRET: 'secreto-solo-para-pruebas-locales',
            ENABLE_EMAIL: 'false', SMTP_USER: '', SMTP_PASS: '',
            STRIPE_SECRET_KEY: '', R2_ACCESS_KEY_ID: '', BUNNY_API_KEY: ''
        }
    });
    server.stdout.on('data', d => (log += d));
    server.stderr.on('data', d => (log += d));
}

let ok = 0;
const failures = [];
function check(name, cond, detail = '') {
    if (cond) { ok++; console.log(`  OK    ${name}`); }
    else { failures.push(name); console.log(`  FALLA ${name} ${detail}`); }
}
async function api(method, url, body, token) {
    const res = await fetch(BASE + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch { /* respuesta sin JSON */ }
    return { status: res.status, data: data || {} };
}
async function expect(name, status, method, url, body, token) {
    const r = await api(method, url, body, token);
    check(name, r.status === status, `(esperado ${status}, llegó ${r.status}: ${r.data.message || ''} ${r.data.error || ''})`);
    return r.data;
}
async function waitForServer() {
    for (let i = 0; i < 60; i++) {
        if (log.includes('server_started')) return;
        if (server.exitCode !== null) break;
        await new Promise(r => setTimeout(r, 500));
    }
    throw new Error('El servidor no arrancó:\n' + log);
}

async function run() {
    await waitForServer();
    const person = (email, extra = {}) => ({
        name: 'Prueba', lastName: 'Local', email, password: PASS, country: 'Perú',
        phone: '+51 987654321', address: 'Calle Ficticia 1', documentType: 'DNI',
        documentNumber: '00000000', termsAccepted: true, contractAccepted: true, ...extra
    });

    console.log('\nRegistro y login');
    await expect('registro de director', 201, 'POST', '/api/auth/register-director', person('director@iatibet.test'));
    const director = await expect('login de director', 200, 'POST', '/api/auth/login', { email: 'director@iatibet.test', password: PASS });
    const directorMe = await expect('perfil del director', 200, 'GET', '/api/auth/me', null, director.token);
    const seller = await expect('registro de vendedor invitado por director', 201, 'POST', '/api/auth/register-vendedor',
        person('vendedor@iatibet.test', { ref: directorMe.user?.sellerCode }));
    const client = await expect('registro de cliente invitado por vendedor', 201, 'POST', '/api/auth/register',
        person('cliente@iatibet.test', { ref: seller.user?.sellerCode }));
    await expect('correo repetido rechazado', 409, 'POST', '/api/auth/register', person('cliente@iatibet.test'));
    await expect('vendedor no puede invitar vendedores', 403, 'POST', '/api/auth/register-vendedor',
        person('otro@iatibet.test', { ref: seller.user?.sellerCode }));
    await expect('login con clave incorrecta rechazado', 401, 'POST', '/api/auth/login', { email: 'cliente@iatibet.test', password: 'incorrecta' });
    const clientLogin = await expect('login de cliente', 200, 'POST', '/api/auth/login', { email: 'cliente@iatibet.test', password: PASS });
    const ct = clientLogin.token || client.token;
    await expect('cliente edita su perfil', 200, 'PUT', '/api/auth/me', { city: 'Lima' }, ct);
    const admin = await expect('login de administrador', 200, 'POST', '/api/auth/login', { email: ADMIN, password: PASS });
    const at = admin.token;

    console.log('\nPanel de administración');
    for (const p of ['settings', 'banners', 'memberships', 'coupons', 'users', 'categories', 'vendedores']) {
        await expect(`listar ${p}`, 200, 'GET', `/api/admin/${p}`, null, at);
    }
    await expect('guardar configuración', 200, 'PUT', '/api/admin/settings', { companyName: 'Prueba' }, at);
    await expect('guardar portada', 200, 'PUT', '/api/admin/landing-config', { heroTitle: 'Prueba' }, at);
    const banner = await expect('crear banner', 201, 'POST', '/api/admin/banners', { imageUrl: '/images/default-course.jpg' }, at);
    await expect('editar banner', 200, 'PUT', `/api/admin/banners/${banner.banner?._id}`, { title: 'Editado' }, at);
    await expect('borrar banner', 200, 'DELETE', `/api/admin/banners/${banner.banner?._id}`, null, at);
    const cat = await expect('crear categoría', 201, 'POST', '/api/admin/categories', { name: 'Temporal' }, at);
    await expect('editar categoría', 200, 'PUT', `/api/admin/categories/${cat.category?._id}`, { name: 'Temporal 2' }, at);
    await expect('borrar categoría', 200, 'DELETE', `/api/admin/categories/${cat.category?._id}`, null, at);
    const plans = await expect('planes públicos', 200, 'GET', '/api/memberships');
    const plan = plans.memberships?.[0];
    await expect('editar plan', 200, 'PUT', `/api/admin/memberships/${plan?._id}`, { description: 'Editado' }, at);
    const coupon = await expect('crear cupón', 201, 'POST', '/api/admin/coupons', { code: 'PRUEBA10', type: 'percent', value: 10 }, at);
    await expect('cupón repetido rechazado', 409, 'POST', '/api/admin/coupons', { code: 'PRUEBA10', type: 'percent', value: 10 }, at);
    for (const [u, to] of [['/curso/abc?ref=X', '/serie/abc?ref=X'], ['/curso.html?id=1', '/serie.html?id=1']]) {
        const r = await fetch(BASE + u, { redirect: 'manual' });
        check('dirección antigua ' + u + ' redirige', r.status === 301 && r.headers.get('location') === to, r.headers.get('location'));
    }
    await expect('cliente valida cupón', 200, 'POST', '/api/coupons/validate', { code: 'prueba10', membershipId: plan?._id }, ct);
    const guest = await expect('visitante sin cuenta valida cupón', 200, 'POST', '/api/coupons/validate', { code: ' prueba 10 ', membershipId: plan?._id });
    check('descuento del 10% calculado', guest.pricing && Math.abs(guest.pricing.discount - guest.pricing.original * 0.1) < 0.01);
    await expect('cupón inexistente rechazado', 404, 'POST', '/api/coupons/validate', { code: 'NOEXISTE', membershipId: plan?._id });
    const day = 86400000;
    await expect('crear cupón futuro', 201, 'POST', '/api/admin/coupons', { code: 'FUTURO', type: 'percent', value: 5, startsAt: new Date(Date.now() + day).toISOString() }, at);
    await expect('cupón aún no vigente', 400, 'POST', '/api/coupons/validate', { code: 'FUTURO', membershipId: plan?._id });
    await expect('crear cupón en otra moneda', 201, 'POST', '/api/admin/coupons', { code: 'SOLES', type: 'fixed', value: 5, currency: 'XXX' }, at);
    await expect('cupón en otra moneda rechazado', 400, 'POST', '/api/coupons/validate', { code: 'SOLES', membershipId: plan?._id });
    await expect('editar texto del botón', 200, 'PUT', `/api/admin/memberships/${plan?._id}`, { buttonText: '  Quiero este plan  ' }, at);
    const withText = await expect('planes con texto nuevo', 200, 'GET', '/api/memberships');
    check('el texto del botón se guarda', (withText.memberships || []).some((m) => m._id === plan?._id && m.buttonText === 'Quiero este plan'));
    const who = (await expect('lista de clientes', 200, 'GET', '/api/admin/users', null, at)).users?.find((u) => u.email === 'cliente@iatibet.test');
    await expect('fijar vencimiento a mano', 200, 'PUT', `/api/admin/users/${who?._id}/membership`, { membershipId: plan?._id, expiresOn: '2030-05-20' }, at);
    const after = (await expect('lista tras cambiar fecha', 200, 'GET', '/api/admin/users', null, at)).users?.find((u) => u._id === who?._id);
    check('la fecha elegida se guarda', String(after?.membershipExpiresAt).startsWith('2030-05-21T04:59'), after?.membershipExpiresAt);
    await expect('fecha no válida rechazada', 400, 'PUT', `/api/admin/users/${who?._id}/membership`, { membershipId: plan?._id, expiresOn: 'mañana' }, at);
    await expect('registro con código en el nombre', 201, 'POST', '/api/auth/register', { name: '<img src=x onerror=alert(1)>', email: 'codigo@iatibet.test', password: 'Prueba-Local-123' });
    const dirty = (await expect('lista con nombre limpio', 200, 'GET', '/api/admin/users', null, at)).users?.find((u) => u.email === 'codigo@iatibet.test');
    check('el nombre no conserva etiquetas', dirty && !/[<>]/.test(dirty.name), dirty?.name);
    await expect('eliminar cuenta de prueba', 200, 'DELETE', `/api/admin/users/${dirty?._id}`, null, at);
    await expect('borrar cupón', 200, 'DELETE', `/api/admin/coupons/${coupon.coupon?._id}`, null, at);
    const created = await expect('admin crea un cliente', 201, 'POST', '/api/admin/users', person('creado@iatibet.test'), at);
    await expect('admin asigna membresía', 200, 'PUT', `/api/admin/users/${created.user?.id}/membership`, { membershipId: plan?._id }, at);
    await expect('admin quita membresía', 200, 'PUT', `/api/admin/users/${created.user?.id}/membership`, { action: 'revoke' }, at);
    await expect('acceso a cursos del cliente', 200, 'GET', '/api/auth/check-access', null, ct);

    console.log('\nCursos (con sesión de administrador)');
    const course = await expect('crear curso', 201, 'POST', '/api/courses', { name: 'Curso de prueba', category: 'FINANZA' }, at);
    const cid = course.course?._id;
    await expect('editar curso', 200, 'PUT', `/api/courses/${cid}`, { name: 'Curso editado' }, at);
    const ch = await expect('crear capítulo', 201, 'POST', `/api/courses/${cid}/chapters`, { title: 'Capítulo' }, at);
    const chId = ch.course?.chapters?.[0]?._id;
    const ep = await expect('crear episodio', 201, 'POST', `/api/courses/${cid}/chapters/${chId}/episodes/new`, { title: 'Episodio', videoUrl: 'https://example.test/v' }, at);
    await expect('borrar episodio', 200, 'DELETE', `/api/courses/${cid}/chapters/${chId}/episodes/${ep.course?.chapters?.[0]?.episodes?.[0]?._id}`, null, at);
    await expect('borrar capítulo', 200, 'DELETE', `/api/courses/${cid}/chapters/${chId}`, null, at);
    await expect('borrar curso', 200, 'DELETE', `/api/courses/${cid}`, null, at);

    console.log('\nPaneles de vendedor y director');
    const sellerLogin = await expect('login de vendedor', 200, 'POST', '/api/auth/login', { email: 'vendedor@iatibet.test', password: PASS });
    for (const p of ['stats', 'profile', 'referrals', 'monthly-summary', 'transactions']) {
        await expect(`vendedor: ${p}`, 200, 'GET', `/api/seller/${p}`, null, sellerLogin.token);
    }
    await expect('perfil de vendedor es solo lectura', 403, 'PUT', '/api/seller/profile', {}, sellerLogin.token);
    const team = await expect('director: equipo', 200, 'GET', '/api/director/team', null, director.token);
    check('el vendedor aparece en el equipo', (team.sellers || []).length === 1);
    await expect('director: ventas del equipo', 200, 'GET', '/api/director/team-summary', null, director.token);
    await expect('director: detalle del vendedor', 200, 'GET', `/api/director/team/${sellerLogin.user?.id}`, null, director.token);
    await expect('director: directores', 200, 'GET', '/api/director/directors', null, director.token);

    console.log('\nTextos legales');
    const keys = ['vendedor_terminos', 'director_terminos', 'cliente_enlace'];
    const sample = k => k === 'cliente_enlace' ? 'https://example.com/terminos' : `## Nuevo ${k}\n\nTexto de prueba`;
    const readAll = async () => {
        const all = {};
        for (const k of keys) all[k] = (await api('GET', `/api/legal/${k}`)).data.document?.content;
        return all;
    };
    let before = await readAll();
    check('vendedor y director conservan su texto original',
        before.vendedor_terminos?.includes('Programa') && before.director_terminos?.includes('Contrato del Director de Ventas'));
    check('el cliente tiene un único enlace ya puesto',
        before.cliente_enlace === 'https://iatibet.com/terminos-y-condiciones-y-politica-de-privacidad-iatibet-llc/');
    await expect('admin lista los textos', 200, 'GET', '/api/admin/legal', null, at);
    for (const k of keys) {
        await expect(`guardar ${k}`, 200, 'PUT', `/api/admin/legal/${k}`, { content: sample(k) }, at);
        const after = await readAll();
        check(`  cambia ${k} y no los demás`,
            keys.every(o => (o === k ? after[o] === sample(k) : after[o] === before[o])));
        before = after;
    }
    await expect('modificar un texto ya guardado', 200, 'PUT', '/api/admin/legal/vendedor_terminos', { content: 'Segunda versión' }, at);
    check('  se ve la versión modificada', (await readAll()).vendedor_terminos === 'Segunda versión');
    await expect('texto vacío rechazado', 400, 'PUT', '/api/admin/legal/vendedor_terminos', { content: '   ' }, at);
    for (const bad of ['texto suelto', 'javascript:alert(1)', 'http://example.com']) {
        await expect(`enlace no válido rechazado (${bad})`, 400, 'PUT', '/api/admin/legal/cliente_enlace', { content: bad }, at);
    }
    await expect('los textos antiguos del cliente ya no existen', 404, 'GET', '/api/legal/cliente_terminos');
    await expect('documento inexistente', 404, 'GET', '/api/legal/otro');
    await expect('guardar documento inexistente', 404, 'PUT', '/api/admin/legal/otro', { content: 'x' }, at);
    await expect('guardar texto sin sesión', 401, 'PUT', '/api/admin/legal/vendedor_terminos', { content: 'x' });
    await expect('cliente no puede guardar textos', 403, 'PUT', '/api/admin/legal/vendedor_terminos', { content: 'x' }, ct);
    await expect('vendedor no puede listar textos de admin', 403, 'GET', '/api/admin/legal', null, sellerLogin.token);

    console.log('\nMensaje de bienvenida');
    const welcome = async () => (await api('GET', '/api/legal/portada_bienvenida')).data.document?.content;
    const putWelcome = (name, status, content, token) => expect(name, status, 'PUT', '/api/admin/legal/portada_bienvenida', { content }, token);
    check('empieza vacío (no se muestra)', (await welcome()) === '');
    await putWelcome('admin guarda el mensaje', 200, 'Hola\n\nSegundo párrafo', at);
    check('  se publica con sus párrafos', (await welcome()) === 'Hola\n\nSegundo párrafo');
    await putWelcome('acepta exactamente 2000 caracteres', 200, 'a'.repeat(2000), at);
    await putWelcome('rechaza 2001 caracteres', 400, 'a'.repeat(2001), at);
    await putWelcome('sin sesión no se puede cambiar', 401, 'x');
    await putWelcome('un cliente no puede cambiarlo', 403, 'x', ct);
    await putWelcome('vacío lo oculta', 200, '', at);
    check('  queda vacío', (await welcome()) === '');

    for (const [key, max] of [['membresia_titulo', 80], ['membresia_subtitulo', 200]]) {
        const put = (name, status, content, token) => expect(`${key}: ${name}`, status, 'PUT', `/api/admin/legal/${key}`, { content }, token);
        check(`${key} empieza vacío (usa el original)`, (await api('GET', `/api/legal/${key}`)).data.document?.content === '');
        await put('guardar', 200, 'Nuevo texto', at);
        await put('demasiado largo', 400, 'a'.repeat(max + 1), at);
        await put('cliente no puede', 403, 'x', ct);
        await put('vacío vuelve al original', 200, '', at);
    }

    console.log('\nInformación fiscal (TAX)');
    const sT = sellerLogin.token;
    const dT = director.token;
    let st = await expect('estado sin texto fiscal publicado', 200, 'GET', '/api/seller/tax', null, sT);
    check('  sin texto publicado no se exige', st.required === false && !st.profile);
    for (const role of ['vendedor', 'director']) {
        await expect(`publicar declaración de ${role}`, 200, 'PUT', `/api/admin/legal/${role}_fiscal`, { content: `Declaración fiscal de ${role}` }, at);
    }
    st = await expect('estado del vendedor', 200, 'GET', '/api/seller/tax', null, sT);
    check('  se exige y muestra el texto de su rol', st.required === true && st.declaration.content === 'Declaración fiscal de vendedor');
    const stD = await expect('estado del director', 200, 'GET', '/api/seller/tax', null, dT);
    check('  el director ve el texto del director', stD.declaration?.content === 'Declaración fiscal de director');

    const taxData = {
        legalName: 'María José Núñez Prueba', citizenshipCountry: 'Perú', taxId: 'FICTICIO-000123', street: 'Calle Ficticia 1',
        city: 'Lima', state: 'Lima', postalCode: '15001', usExclusionConfirmed: true, truthCertified: true,
        signature: 'maría josé  núñez prueba', declarationVersion: st.declaration?.version
    };
    for (const k of ['legalName', 'citizenshipCountry', 'taxId', 'street', 'city', 'state', 'postalCode']) {
        await expect(`campo obligatorio: ${k}`, 400, 'POST', '/api/seller/tax', { ...taxData, [k]: '  ' }, sT);
    }
    await expect('sin declaración de exclusión', 400, 'POST', '/api/seller/tax', { ...taxData, usExclusionConfirmed: false }, sT);
    await expect('sin certificar veracidad', 400, 'POST', '/api/seller/tax', { ...taxData, truthCertified: false }, sT);
    await expect('firma que no coincide', 400, 'POST', '/api/seller/tax', { ...taxData, signature: 'Otra Persona' }, sT);
    await expect('texto leído desactualizado', 409, 'POST', '/api/seller/tax', { ...taxData, declarationVersion: 'antigua' }, sT);
    await expect('constancia antes de firmar', 404, 'GET', '/api/seller/tax/constancia', null, sT);
    // La IP, la fecha y la versión enviadas por el navegador no deben aceptarse como dato del servidor
    const saved = await expect('vendedor firma y guarda', 201, 'POST', '/api/seller/tax',
        { ...taxData, ipAddress: '203.0.113.99', signedAt: '2000-01-01', accountEmail: 'otro@iatibet.test', userId: '000000000000000000000000' }, sT);
    const readRecord = () => db.taxProfile.findFirst({ where: { legalName: taxData.legalName } });
    const record = await readRecord();
    const sellerUser = await db.user.findUnique({ where: { email: 'vendedor@iatibet.test' } });
    check('  guarda todos los datos declarados', ['legalName', 'citizenshipCountry', 'taxId', 'street', 'city', 'state', 'postalCode'].every(k => record?.[k] === taxData[k]));
    check('  guarda casillas y firma', record?.usExclusionConfirmed === true && record?.truthCertified === true && record?.signature?.length > 0);
    check('  guarda la versión y el texto de las condiciones', record?.declarationVersion === taxData.declarationVersion && record?.declarationText === 'Declaración fiscal de vendedor');
    check('  guarda la cuenta que envió', record?.userId === sellerUser?.id && record?.accountEmail === 'vendedor@iatibet.test');
    check('  guarda la IP de la conexión, no la del formulario', ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(record?.ipAddress), record?.ipAddress);
    check('  guarda fecha y hora del servidor', Math.abs(Date.now() - record?.signedAt) < 60000);
    check('  el perfil no devuelve la IP', !JSON.stringify(saved).includes('ipAddress'));
    check('  la identificación se devuelve oculta', saved.profile?.taxIdMasked === '•••••••123' && !JSON.stringify(saved).includes('FICTICIO'));
    check('  fecha y hora puestas por el sistema', Math.abs(Date.now() - new Date(saved.profile?.signedAt)) < 60000);
    await expect('segundo envío rechazado', 409, 'POST', '/api/seller/tax', taxData, sT);
    await expect('cambiar el texto después de firmar', 200, 'PUT', '/api/admin/legal/vendedor_fiscal', { content: 'Texto nuevo' }, at);
    const unchanged = await readRecord();
    check('  la declaración firmada no cambia', JSON.stringify(unchanged) === JSON.stringify(record));
    st = await expect('estado tras firmar', 200, 'GET', '/api/seller/tax', null, sT);
    check('  no vuelve a exigirse', st.required === false && !!st.profile && !JSON.stringify(st).includes('FICTICIO'));
    const again = await expect('nuevo inicio de sesión', 200, 'POST', '/api/auth/login', { email: 'vendedor@iatibet.test', password: PASS });
    check('  tampoco en el siguiente ingreso', (await api('GET', '/api/seller/tax', null, again.token)).data.required === false);
    check('  el director sigue pendiente', (await api('GET', '/api/seller/tax', null, dT)).data.required === true);
    const pdf = await fetch(BASE + '/api/seller/tax/constancia', { headers: { Authorization: `Bearer ${sT}` } });
    const bytes = Buffer.from(await pdf.arrayBuffer());
    check('descarga de constancia PDF', pdf.status === 200 && bytes.subarray(0, 5).toString() === '%PDF-' && (pdf.headers.get('content-type') || '').includes('pdf'));
    await expect('constancia sin sesión', 401, 'GET', '/api/seller/tax/constancia');
    await expect('cliente sin acceso a TAX', 403, 'GET', '/api/seller/tax', null, ct);
    await expect('administrador no llena TAX', 403, 'GET', '/api/seller/tax', null, at);
    const adminUsers = await api('GET', '/api/admin/users', null, at);
    check('la lista de usuarios no expone datos fiscales', !JSON.stringify(adminUsers.data).includes('FICTICIO'));

    console.log('\nCambio de contraseña desde el perfil');
    await api('POST', '/api/auth/register-vendedor', person('clave@iatibet.test', { ref: directorMe.user?.sellerCode }));
    const pw = (await api('POST', '/api/auth/login', { email: 'clave@iatibet.test', password: PASS })).data.token;
    const NEW_PASS = 'Otra-Clave-456'; // valor ficticio, solo para esta base temporal
    await expect('contraseña: faltan datos', 400, 'PUT', '/api/seller/password', { currentPassword: PASS }, pw);
    await expect('contraseña: actual incorrecta', 400, 'PUT', '/api/seller/password', { currentPassword: 'incorrecta', newPassword: NEW_PASS }, pw);
    await expect('contraseña: nueva demasiado corta', 400, 'PUT', '/api/seller/password', { currentPassword: PASS, newPassword: '123' }, pw);
    await expect('contraseña: sin sesión', 401, 'PUT', '/api/seller/password', { currentPassword: PASS, newPassword: NEW_PASS });
    await expect('contraseña: un cliente no puede', 403, 'PUT', '/api/seller/password', { currentPassword: PASS, newPassword: NEW_PASS }, ct);
    await expect('contraseña: cambio correcto', 200, 'PUT', '/api/seller/password', { currentPassword: PASS, newPassword: NEW_PASS }, pw);
    await expect('  la clave anterior ya no sirve', 401, 'POST', '/api/auth/login', { email: 'clave@iatibet.test', password: PASS });
    await expect('  la clave nueva sirve', 200, 'POST', '/api/auth/login', { email: 'clave@iatibet.test', password: NEW_PASS });

    console.log('\nPagos de comisiones');
    const sellerRow = (await expect('lista con estado fiscal', 200, 'GET', '/api/admin/users', null, at)).users?.find((u) => u.email === 'clave@iatibet.test');
    check('el estado fiscal viene en la lista', sellerRow?.taxCompleted === false);
    await db.user.update({ where: { id: sellerRow._id }, data: { sellerBalance: 50 } });
    const pay = `/api/admin/vendedores/${sellerRow._id}/payouts`;
    await expect('pago mayor que el balance rechazado', 400, 'POST', pay, { amount: 80, method: 'PayPal' }, at);
    await expect('pago sin método rechazado', 400, 'POST', pay, { amount: 10 }, at);
    await expect('pago negativo rechazado', 400, 'POST', pay, { amount: -5, method: 'PayPal' }, at);
    await expect('un cliente no registra pagos', 403, 'POST', pay, { amount: 1, method: 'PayPal' }, ct);
    const paid = await expect('registrar pago', 201, 'POST', pay, { amount: 20, method: 'Transferencia', note: 'op 123' }, at);
    check('el balance queda descontado', paid.balance === 30, paid.balance);
    const detail = await expect('detalle del vendedor', 200, 'GET', `/api/admin/vendedores/${sellerRow._id}/detail`, null, at);
    check('el pago queda en el historial', detail.movements?.[0]?.type === 'withdrawal' && detail.movements[0].amount === 20);

    console.log('\nDatos de cobro');
    const sellerTok = (await api('POST', '/api/auth/login', { email: 'clave@iatibet.test', password: NEW_PASS })).data.token;
    const empty = await expect('sin datos de cobro al inicio', 200, 'GET', '/api/seller/payout', null, sellerTok);
    check('  no hay datos', empty.payout === null);
    await expect('datos incompletos rechazados', 400, 'PUT', '/api/seller/payout', { name: 'Ana', country: 'Perú' }, sellerTok);
    await expect('correo no válido rechazado', 400, 'PUT', '/api/seller/payout', { name: 'Ana', country: 'Perú', email: 'ana' }, sellerTok);
    await expect('un cliente no guarda datos de cobro', 403, 'PUT', '/api/seller/payout', { name: 'Ana', country: 'Perú', email: 'a@iatibet.test' }, ct);
    await expect('guardar datos de cobro', 200, 'PUT', '/api/seller/payout', { name: 'Ana <b>', country: 'Perú', email: ' COBRO@iatibet.test ' }, sellerTok);
    await expect('cambiarlos después', 200, 'PUT', '/api/seller/payout', { name: 'Ana Prueba', country: 'Chile', email: 'cobro2@iatibet.test' }, sellerTok);
    const withPayout = await expect('el administrador los ve', 200, 'GET', `/api/admin/vendedores/${sellerRow._id}/detail`, null, at);
    check('  muestra los datos vigentes', withPayout.payout?.email === 'cobro2@iatibet.test' && withPayout.payout.country === 'Chile' && Boolean(withPayout.payout.updatedAt));
    const list = await api('GET', '/api/admin/users', null, at);
    check('la lista general no expone datos de cobro', !JSON.stringify(list.data).includes('cobro2@'));

    console.log('\nRoles, métricas y bono de liderazgo');
    const mkDirector = (email, extra = {}) => db.user.create({ data: { name: 'Lider', email, role: 'director', sellerCode: email.slice(0, 8).toUpperCase(), ...extra } });
    const mentor = await mkDirector('mentor01@iatibet.test');
    const junior = await mkDirector('junior01@iatibet.test');
    const grandchild = await mkDirector('nieto001@iatibet.test', { referredById: junior.id });
    const buyer = await db.user.create({ data: { name: 'Comprador', email: 'comprador-bono@iatibet.test', referredById: junior.id } });
    const past = new Date(); past.setMonth(past.getMonth() - 1, 15);
    await db.payment.create({ data: { userId: buyer.id, salesOwnerId: junior.id, amountCents: 20000, status: 'paid', createdAt: past } });
    const setMentor = (id) => `/api/admin/directores/${id}/mentor`;
    await expect('vincular director recomendado', 200, 'PUT', setMentor(junior.id), { mentorId: mentor.id }, at);
    await expect('no pueden recomendarse entre sí', 400, 'PUT', setMentor(mentor.id), { mentorId: junior.id }, at);
    await expect('un cliente no ve las métricas', 403, 'GET', '/api/admin/metrics', null, ct);
    const q = { year: past.getFullYear(), month: past.getMonth() + 1 };
    const month = await expect('métricas de la empresa', 200, 'GET', `/api/admin/metrics?year=${q.year}&month=${q.month}`, null, at);
    const bonusRow = month.metrics?.bonuses?.find((b) => b.directorId === junior.id);
    check('el bono es el 2 % de la red', bonusRow?.bonus === 4, bonusRow);
    check('sin segundo nivel', !month.metrics.bonuses.some((b) => b.directorId === grandchild.id && b.mentorName === 'Lider' && b.bonus > 0));
    const now = new Date();
    await expect('el mes en curso no se acredita', 400, 'POST', '/api/admin/metrics/bonus', { directorId: junior.id, year: now.getFullYear(), month: now.getMonth() + 1 }, at);
    await expect('acreditar el bono', 201, 'POST', '/api/admin/metrics/bonus', { directorId: junior.id, ...q }, at);
    await expect('no se acredita dos veces', 400, 'POST', '/api/admin/metrics/bonus', { directorId: junior.id, ...q }, at);
    check('el balance del mentor sube', Number((await db.user.findUnique({ where: { id: mentor.id } })).sellerBalance) === 4);

    console.log('\nComisión de equipo del director');
    process.env.DATABASE_URL = DB_URL;
    const { processStripeEvent } = require('../lib/stripe');
    const boss = await mkDirector('jefe0001@iatibet.test');
    const worker = await db.user.create({ data: { name: 'Vende', email: 'equipo-comision@iatibet.test', role: 'vendedor', sellerCode: 'EQCOM001', sellerCommission: 10, referredById: boss.id } });
    const teamPlan = await db.membership.findFirst();
    await db.user.create({ data: { name: 'Cliente', email: 'renueva@iatibet.test', referredById: worker.id, stripeCustomerId: 'cus_equipo', activeMembershipId: teamPlan.id } });
    await processStripeEvent({ id: 'evt_equipo', type: 'invoice.paid', data: { object: { id: 'in_equipo', customer: 'cus_equipo', amount_paid: 10000, currency: 'usd', billing_reason: 'subscription_cycle' } } });
    const bossAfter = await db.user.findUnique({ where: { id: boss.id } });
    check('el director recibe el 5 % de su equipo', Number(bossAfter.sellerBalance) === 5, bossAfter.sellerBalance);
    const workerAfter = await db.user.findUnique({ where: { id: worker.id } });
    check('el vendedor conserva su comisión', Number(workerAfter.sellerBalance) > 0, workerAfter.sellerBalance);
    const { getPanelMetrics } = require('../lib/salesMetrics');
    const panel = await getPanelMetrics(bossAfter);
    check('se ve como comisión de equipo, no directa', panel.teamCommissions === 5 && panel.directCommissions === 0, panel);

    console.log('\nTabla oficial de comisiones, reembolsos y retiros');
    const rulePlans = {};
    for (const [key, days, price] of [['mensual', 30, 10], ['anual', 365, 100], ['trianual', 1095, 180]]) {
        rulePlans[key] = await db.membership.create({ data: { name: 'Tabla ' + key, price, durationDays: days, stripePriceId: 'price_tabla_' + key, isActive: false } });
    }
    let n = 0;
    const account = (role, extra = {}) => db.user.create({ data: { name: 'Cuenta', email: `tabla${++n}@iatibet.test`, role, sellerCode: 'TABLA' + n, ...extra } });
    const dir = await account('director');
    const sel = await account('vendedor', { referredById: dir.id });
    const balanceOf = async (u) => Number((await db.user.findUnique({ where: { id: u.id } })).sellerBalance);
    const newClient = async (owner) => account('user', { referredById: owner.id, sellerCode: null, stripeCustomerId: 'cus_tabla' + n });
    const charge = async (client, key) => {
        const id = 'in_tabla' + (++n);
        const before = { sel: await balanceOf(sel), dir: await balanceOf(dir) };
        await processStripeEvent({ id: 'evt_' + id, type: 'invoice.paid', data: { object: { id, customer: client.stripeCustomerId, charge: 'ch_' + id, amount_paid: Number(rulePlans[key].price) * 100, currency: 'usd', billing_reason: 'subscription_cycle', lines: { data: [{ price: { id: rulePlans[key].stripePriceId } }] } } } });
        return { id, sel: Math.round((await balanceOf(sel) - before.sel) * 100) / 100, dir: Math.round((await balanceOf(dir) - before.dir) * 100) / 100 };
    };

    const a = await newClient(sel);
    let r = await charge(a, 'mensual');
    check('vendedor: mensual nueva 50 %', r.sel === 5 && r.dir === 0.5, r);
    r = await charge(a, 'mensual');
    check('vendedor: renovación mensual 0 %, equipo 5 %', r.sel === 0 && r.dir === 0.5, r);
    r = await charge(a, 'anual');
    check('vendedor: upgrade a anual 30 %', r.sel === 30 && r.dir === 5, r);
    r = await charge(a, 'anual');
    check('vendedor: renovación anual 5 %', r.sel === 5, r);
    r = await charge(a, 'mensual');
    check('vendedor: baja a mensual 0 %', r.sel === 0, r);
    const b = await newClient(sel);
    const tri = await charge(b, 'trianual');
    check('vendedor: trianual nueva 30 %', tri.sel === 54 && tri.dir === 9, tri);
    r = await charge(b, 'trianual');
    check('vendedor: renovación trianual 5 %', r.sel === 9, r);
    const c = await newClient(dir);
    r = await charge(c, 'mensual');
    check('director: venta propia 30 %', r.dir === 3, r);
    r = await charge(c, 'mensual');
    check('director: renovación 5 %', r.dir === 0.5, r);
    r = await charge(c, 'trianual');
    check('director: upgrade 30 %', r.dir === 54, r);

    const { getBalance } = require('../lib/commissions');
    let money = await getBalance(sel.id);
    check('lo recién cobrado queda en garantía', money.balance === 103 && money.held === 103 && money.available === 0, money);
    const refund = (amount) => processStripeEvent({ id: 'evt_ref_' + (++n), type: 'charge.refunded', data: { object: { id: 'ch_' + tri.id, invoice: tri.id, customer: b.stripeCustomerId, amount: 18000, amount_refunded: amount, currency: 'usd' } } });
    await refund(9000);
    check('reembolso parcial descuenta la mitad', await balanceOf(sel) === 76, await balanceOf(sel));
    await refund(18000);
    check('reembolso total descuenta el resto, sin repetir', await balanceOf(sel) === 49, await balanceOf(sel));
    money = await getBalance(sel.id);
    check('lo devuelto sale de la garantía', money.held === 49 && money.available === 0, money);

    // Retiros: cuenta creada por registro, con las comisiones ya fuera de garantía
    const payee = await db.user.findUnique({ where: { email: 'clave@iatibet.test' } });
    await db.user.update({ where: { id: payee.id }, data: { sellerBalance: 60, payoutName: '', payoutEmail: '' } });
    await db.userSession.deleteMany({ where: { userId: payee.id } });
    await db.taxProfile.deleteMany({ where: { userId: payee.id } });
    await db.transaction.deleteMany({ where: { userId: payee.id } });
    const payeeToken = (await api('POST', '/api/auth/login', { email: 'clave@iatibet.test', password: NEW_PASS })).data?.token;
    if (payeeToken) {
        await expect('retiro sin TAX rechazado', 400, 'POST', '/api/seller/withdraw', { amount: 10 }, payeeToken);
        await db.taxProfile.create({ data: { userId: payee.id, role: 'vendedor', legalName: 'X', citizenshipCountry: 'Perú', taxId: '1', street: 'a', city: 'b', state: 'c', postalCode: '1', accountEmail: 'clave@iatibet.test', signature: 'X', signedAt: new Date(), declarationText: 'x', declarationVersion: '1', ipAddress: '127.0.0.1', usExclusionConfirmed: true, truthCertified: true } });
        await expect('retiro sin datos de cobro rechazado', 400, 'POST', '/api/seller/withdraw', { amount: 10 }, payeeToken);
        await db.user.update({ where: { id: payee.id }, data: { payoutName: 'X', payoutCountry: 'Perú', payoutEmail: 'x@iatibet.test', payoutUpdatedAt: new Date() } });
        await expect('retiro mayor que lo disponible rechazado', 400, 'POST', '/api/seller/withdraw', { amount: 61 }, payeeToken);
        await expect('solicitar retiro', 201, 'POST', '/api/seller/withdraw', { amount: 40 }, payeeToken);
        await expect('lo solicitado queda reservado', 400, 'POST', '/api/seller/withdraw', { amount: 30 }, payeeToken);
        const list = await expect('retiros en el administrador', 200, 'GET', '/api/admin-users/withdrawals', null, at);
        const row = list.withdrawals?.find((w) => w.status === 'pending' && w.userId?._id === payee.id);
        check('con estado fiscal y método de pago', row?.userId.taxCompleted === true && row.userId.payout?.email === 'x@iatibet.test', row);
        await expect('aprobar retiro', 200, 'PUT', '/api/admin-users/withdrawals', { transactionId: row?._id, status: 'approved' }, at);
        await expect('no se aprueba dos veces', 400, 'PUT', '/api/admin-users/withdrawals', { transactionId: row?._id, status: 'approved' }, at);
        check('el balance baja al aprobar', await balanceOf(payee) === 20, await balanceOf(payee));
    } else {
        check('el vendedor de prueba inicia sesión', false);
    }

    console.log('\nPantallas simultáneas e historial');
    {
        const plan = await db.membership.create({ data: { name: 'Pantallas', price: 10, durationDays: 30, isActive: false } });
        const admin = await db.user.findUnique({ where: { email: ADMIN } });
        const viewer = await db.user.create({ data: { name: 'Mira', email: 'pantallas@iatibet.test', passwordHash: admin.passwordHash, activeMembershipId: plan.id, membershipExpiresAt: new Date(Date.now() + 864e5) } });
        const course = await db.course.create({ data: { name: 'Serie de prueba', category: 'Prueba' } });
        const chapter = await db.chapter.create({ data: { courseId: course.id, title: 'T1' } });
        const episode = await db.episode.create({ data: { chapterId: chapter.id, title: 'E1' } });
        const screens = [];
        for (let i = 0; i < 4; i++) screens.push((await api('POST', '/api/auth/login', { email: 'pantallas@iatibet.test', password: PASS })).data?.token);
        check('un cuarto equipo puede iniciar sesión', screens.every(Boolean));
        const beat = (label, status, token, extra = {}) => expect(label, status, 'POST', '/api/stream/heartbeat', { action: 'ping', episodeId: episode.id, seconds: 40, duration: 600, ...extra }, token);
        for (let i = 0; i < 3; i++) await beat('pantalla ' + (i + 1) + ' reproduce', 200, screens[i]);
        const fourth = await beat('la cuarta queda bloqueada', 403, screens[3]);
        check('con el mensaje de límite', fourth.code === 'MAX_STREAMS_REACHED' && /3 dispositivos/.test(fourth.message), fourth);
        await expect('tampoco recibe el video', 403, 'GET', `/api/episodes/${episode.id}/play`, null, screens[3]);
        await beat('al detener una', 200, screens[0], { action: 'stop' });
        await beat('la cuarta ya puede', 200, screens[3]);
        await db.userSession.updateMany({ where: { userId: viewer.id }, data: { lastPing: new Date(Date.now() - 80000) } });
        await beat('sin señal por 75 s se libera', 200, screens[0]);
        for (const i of [1, 2]) await beat('vuelve a reproducir', 200, screens[i]);
        await beat('lleno otra vez', 403, screens[3]);
        await beat('cerrar en otros dispositivos', 200, screens[3], { action: 'takeover' });
        await beat('y ver aquí', 200, screens[3]);
        await beat('los otros quedan desconectados', 401, screens[0]);
        await db.membership.update({ where: { id: plan.id }, data: { maxConcurrentStreams: 1 } });
        const extra = (await api('POST', '/api/auth/login', { email: 'pantallas@iatibet.test', password: PASS })).data?.token;
        await beat('un plan de 1 pantalla bloquea la segunda', 403, extra);
        const resumed = await expect('el video vuelve a su punto', 200, 'GET', `/api/episodes/${episode.id}/play`, null, screens[3]);
        check('con los segundos guardados', (await db.watchHistory.findFirst({ where: { userId: viewer.id } }))?.progressSeconds === 40, resumed);
        const history = await expect('seguir viendo desde otro equipo', 200, 'GET', '/api/auth/watch-history', null, extra);
        check('indica serie y episodio', history.last?.courseName === 'Serie de prueba' && history.last.lastEpisodeName === 'E1', history);
        const metrics = await expect('usuarios que vieron en 7 días', 200, 'GET', '/api/admin/metrics', null, at);
        check('cuenta al menos uno', metrics.metrics.viewers7d >= 1, metrics.metrics.viewers7d);
        await expect('cerrar sesión en todos', 200, 'DELETE', '/api/auth/sessions', null, extra);
        await expect('ya no queda ninguna', 401, 'GET', '/api/auth/sessions', null, screens[3]);
    }

    console.log('\nSello de pago');
    {
        const destino = async () => (await fetch(BASE + '/api/public/payment-seal', { redirect: 'manual' })).headers.get('location');
        check('sin configurar usa el sello incluido', await destino() === '/img/sello-pago.png');
        const save = (content) => expect('guardar sello', 200, 'PUT', '/api/admin/legal/membresia_sello', { content }, at);
        await save('https://example.com/sello.png');
        check('un enlace https se respeta', await destino() === 'https://example.com/sello.png');
        await save('../secreto.env');
        check('una ruta que no es imagen se ignora', await destino() === '/img/sello-pago.png');
        await expect('un cliente no puede cambiarlo', 403, 'PUT', '/api/admin/legal/membresia_sello', { content: 'x.png' }, ct);
        await save('');
    }
    await require('../lib/prisma').prisma.$disconnect();

    console.log('\nPermisos: estas acciones deben rechazarse');
    await expect('admin sin sesión', 401, 'GET', '/api/admin/users');
    await expect('cliente en panel admin', 403, 'GET', '/api/admin/users', null, ct);
    await expect('cliente en panel vendedor', 403, 'GET', '/api/seller/stats', null, ct);
    await expect('vendedor en panel director', 403, 'GET', '/api/director/team', null, sellerLogin.token);
    const anon = await expect('crear curso sin sesión', 401, 'POST', '/api/courses', { name: 'Intruso', category: 'FINANZA' });
    const target = anon.course?._id || '000000000000000000000000';
    await expect('editar curso sin sesión', 401, 'PUT', `/api/courses/${target}`, { name: 'Intruso 2' });
    await expect('borrar curso sin sesión', 401, 'DELETE', `/api/courses/${target}`);
    await expect('subir imagen sin sesión', 401, 'POST', '/api/upload', {}); // sin archivo: no escribe nada

    console.log('\nProtección contra registros masivos'); // al final: deja bloqueada la IP de prueba
    let blocked = 0;
    for (let i = 0; i < 20 && !blocked; i++) {
        const r = await api('POST', '/api/auth/register', { name: 'x', email: 'no', password: '1' });
        if (r.status === 429) blocked = i + 1;
    }
    check('registro masivo bloqueado', blocked > 0);

    console.log(`\nResultado: ${ok} correctas, ${failures.length} con fallo`);
}

async function cleanup() {
    server?.kill();
    await db?.$disconnect();
    await onServer(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`); // solo la base de esta ejecución
}

prepare().then(run)
    .then(async () => {
        if (KEEP) {
            console.log(`\nServidor de prueba activo en ${BASE} (Ctrl+C para terminar). Base: ${DB_NAME}`);
            return;
        }
        await cleanup();
    })
    .catch(async err => { console.error(err); await cleanup(); process.exitCode = 1; });
