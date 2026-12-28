// ===================================
// Panel admin: Textos legales
// Usa apiUrl, authHeaders y showToast de config.js y admin-script.js
// ===================================
const LEGAL_ADMIN_DOCS = [
    { key: 'vendedor_terminos', title: 'Términos y condiciones del vendedor', where: 'Pop-up del registro de vendedor' },
    { key: 'director_terminos', title: 'Términos y condiciones del director de ventas', where: 'Pop-up del registro de director (incluye el contrato)' },
    { key: 'cliente_enlace', title: 'Enlace de términos y política de privacidad del cliente final', where: 'Casilla de aceptación al comprar una membresía y registro de cliente', isLink: true },
    { key: 'vendedor_fiscal', title: 'Declaraciones fiscales (TAX) del vendedor', where: 'Formulario fiscal del primer ingreso del vendedor',
        empty: 'Sin publicar: el formulario fiscal no se pedirá a los vendedores hasta que guardes un texto.' },
    { key: 'director_fiscal', title: 'Declaraciones fiscales (TAX) del director de ventas', where: 'Formulario fiscal del primer ingreso del director',
        empty: 'Sin publicar: el formulario fiscal no se pedirá a los directores hasta que guardes un texto.' }
];

const legalSaved = {}; // último texto guardado de cada documento
let legalLoaded = false;

function legalEl(tag, props = {}, parent) {
    const el = Object.assign(document.createElement(tag), props);
    if (parent) parent.appendChild(el);
    return el;
}

function legalStatusText(doc, info) {
    if (info.isLink && !doc.updatedAt) return 'Enlace original de la plataforma (todavía no lo has modificado).';
    if (doc.updatedAt) return `Último guardado: ${new Date(doc.updatedAt).toLocaleString()}`;
    return doc.content
        ? 'Texto original de la plataforma (todavía no lo has modificado).'
        : (info.empty || 'Sin publicar: las compras quedan bloqueadas hasta que guardes un texto.');
}

function buildLegalCard(info, doc, container) {
    legalSaved[info.key] = doc.content;

    const card = legalEl('details', { className: 'legal-card', id: `legal-card-${info.key}` }, container);
    const summary = legalEl('summary', {}, card);
    legalEl('strong', { textContent: info.title }, summary);
    legalEl('span', { textContent: `Se muestra en: ${info.where}` }, summary);

    const status = legalEl('p', { className: 'legal-status', textContent: legalStatusText(doc, info) }, card);
    // El cliente final solo tiene un enlace; los demás documentos son texto
    const textarea = info.isLink
        ? legalEl('input', {
            id: `legal-text-${info.key}`, type: 'url', value: doc.content, maxLength: 2000,
            placeholder: 'https://...'
        }, card)
        : legalEl('textarea', {
            id: `legal-text-${info.key}`, value: doc.content, rows: 16, maxLength: 100000,
            placeholder: 'Escribe o pega aquí el texto...'
        }, card);
    textarea.setAttribute('aria-label', info.title);

    const actions = legalEl('div', { className: 'legal-actions' }, card);
    const previewBtn = legalEl('button', { type: 'button', className: 'btn-secondary', textContent: info.isLink ? 'Abrir enlace' : 'Vista previa' }, actions);
    const saveBtn = legalEl('button', { type: 'button', className: 'btn-primary', textContent: info.isLink ? 'Guardar enlace' : 'Guardar este texto', disabled: true }, actions);
    const preview = legalEl('div', { className: 'legal-preview', hidden: true }, card);

    textarea.addEventListener('input', () => {
        const changed = textarea.value !== legalSaved[info.key];
        saveBtn.disabled = !changed || !textarea.value.trim();
        status.textContent = changed ? '● Cambios sin guardar' : legalStatusText(doc, info);
        if (!preview.hidden) LegalText.render(preview, textarea.value);
    });

    previewBtn.addEventListener('click', () => {
        if (info.isLink) {
            const url = textarea.value.trim();
            if (url.startsWith('https://')) window.open(url, '_blank', 'noopener');
            return;
        }
        preview.hidden = !preview.hidden;
        previewBtn.textContent = preview.hidden ? 'Vista previa' : 'Ocultar vista previa';
        if (!preview.hidden) LegalText.render(preview, textarea.value);
    });

    saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        const sent = textarea.value;
        try {
            const res = await fetch(apiUrl(`/api/admin/legal/${info.key}`), {
                method: 'PUT', headers: authHeaders(), body: JSON.stringify({ content: sent })
            });
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error(data.message || 'No se pudo guardar');
            doc = data.document;
            legalSaved[info.key] = doc.content;
            // Si se siguió escribiendo mientras se guardaba, no se pisa lo nuevo
            if (textarea.value === sent) textarea.value = doc.content;
            textarea.dispatchEvent(new Event('input'));
            showToast(`Guardado: ${info.title}`);
        } catch (error) {
            saveBtn.disabled = false;
            showToast(error.message || 'No se pudo guardar', 'error');
        }
    });
}

async function loadLegalDocs() {
    if (legalLoaded) return; // al volver a la pestaña se conserva lo que se esté escribiendo
    const container = document.getElementById('legalDocsContainer');
    container.textContent = 'Cargando textos...';
    try {
        const res = await fetch(apiUrl('/api/admin/legal'), { headers: authHeaders(), cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || 'Error');
        container.textContent = '';
        LEGAL_ADMIN_DOCS.forEach(info => {
            buildLegalCard(info, data.documents.find(d => d.key === info.key), container);
        });
        legalLoaded = true;
    } catch (error) {
        container.textContent = 'No se pudieron cargar los textos. Vuelve a abrir esta pestaña para reintentar.';
        console.error('Error loading legal docs:', error);
    }
}

window.addEventListener('beforeunload', event => {
    const dirty = Object.keys(legalSaved).some(key =>
        document.getElementById(`legal-text-${key}`)?.value !== legalSaved[key]);
    if (dirty) event.preventDefault();
});
