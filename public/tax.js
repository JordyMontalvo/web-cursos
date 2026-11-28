// ===================================
// Información fiscal (TAX) — panel de vendedor y director de ventas
// Pop-up obligatorio hasta enviarlo una vez, y consulta en "Mi perfil".
// Usa apiUrl (config.js) y LegalText (legal-text.js).
// ===================================
(function () {
    const ROLE_NAMES = { vendedor: 'Vendedor', director: 'Director de ventas' };
    const COUNTRY_CODES = ('AD AE AF AG AI AL AM AO AR AS AT AU AW AZ BA BB BD BE BF BG BH BI BJ BM BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CK CL CM CN CO CR CU CV CW CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FO FR GA GB GD GE GF GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR NZ OM PA PE PF PG PH PK PL PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY SZ TC TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WS XK YE ZA ZM ZW').split(' ');

    const CSS = `
        .tax-overlay { position: fixed; inset: 0; z-index: 3000; overflow-y: auto; padding: 1.25rem .75rem 2rem; background: rgba(11, 8, 24, .93); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); }
        .tax-wrap { width: 100%; max-width: 860px; margin: 0 auto; }
        .tax-top { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: .9rem; }
        .tax-brand { display: flex; align-items: center; gap: .65rem; color: #fff; font-weight: 800; font-size: 1.15rem; }
        .tax-brand img { width: 36px; height: 36px; border-radius: 9px; object-fit: cover; }
        .tax-logout { background: transparent; border: 1px solid rgba(255,255,255,.25); border-radius: 8px; color: rgba(255,255,255,.8); padding: .45rem .8rem; font: inherit; font-size: .8rem; cursor: pointer; }
        .tax-card { background: #1b1436; border: 1px solid rgba(168,85,247,.5); border-radius: 18px; padding: clamp(1.1rem, 4vw, 2.1rem); color: #fff; text-align: left; }
        .tax-head { display: flex; flex-wrap: wrap; gap: .75rem; align-items: flex-start; justify-content: space-between; margin-bottom: 1.25rem; }
        .tax-card h2 { margin: 0 0 .25rem; font-size: clamp(1.35rem, 4.5vw, 2rem); font-weight: 800; line-height: 1.2; }
        .tax-card h3 { margin: 1.1rem 0 .65rem; font-size: 1.25rem; font-weight: 800; }
        .tax-sub { margin: 0; color: rgba(255,255,255,.75); font-size: .95rem; }
        .tax-role { background: #6d1fd6; border-radius: 9px; padding: .55rem .9rem; font-size: .82rem; font-weight: 700; white-space: nowrap; }
        .tax-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: .85rem 1.1rem; }
        .tax-field { display: flex; flex-direction: column; gap: .35rem; grid-column: span 6; }
        .tax-field.half { grid-column: span 3; }
        .tax-field.third { grid-column: span 2; }
        .tax-field label { font-size: .9rem; font-weight: 700; }
        .tax-card input[type="text"], .tax-card select { width: 100%; box-sizing: border-box; padding: .7rem .85rem; border-radius: 8px; border: 1px solid rgba(196,181,253,.4); background: #2a2150; color: #fff; font: inherit; font-size: .95rem; }
        .tax-card select option { background: #1b1436; }
        .tax-card input:focus, .tax-card select:focus, .tax-scroll:focus { outline: 2px solid #d946ef; outline-offset: 1px; }
        .tax-card input:disabled { opacity: .5; cursor: not-allowed; }
        .tax-help { font-size: .78rem; color: rgba(255,255,255,.65); }
        .tax-help.error { color: #ff8a8f; }
        .tax-divider { border: 0; border-top: 1px solid rgba(168,85,247,.45); margin: 1.4rem 0 0; }
        .tax-scroll { height: 150px; overflow-y: auto; overflow-wrap: anywhere; padding: .9rem 1.1rem; border-radius: 9px; border: 1px solid rgba(196,181,253,.4); background: #241c47; font-size: .86rem; line-height: 1.6; color: rgba(255,255,255,.85); }
        .tax-scroll h4 { color: #d8b4fe; margin: .9rem 0 .4rem; }
        .tax-scroll p { margin: 0 0 .75rem; }
        .tax-scroll ul { margin: .4rem 0 .8rem 1.2rem; }
        .tax-scroll-hint { margin: .4rem 0 .8rem; font-size: .82rem; color: #e879f9; }
        .tax-scroll-hint.ok { color: #86efac; }
        .tax-check { display: flex; gap: .7rem; align-items: flex-start; margin: .5rem 0; font-size: .92rem; cursor: pointer; }
        .tax-check input { width: 19px; height: 19px; flex-shrink: 0; margin-top: 1px; accent-color: #a21caf; }
        .tax-intent { font-size: .88rem; margin: .75rem 0 .6rem; }
        .tax-error { display: none; margin: .5rem 0; padding: .7rem .9rem; border-radius: 9px; background: rgba(255,75,85,.15); border: 1px solid rgba(255,75,85,.4); color: #ffb3b7; font-size: .87rem; }
        .tax-error.show { display: block; }
        .tax-submit { width: 100%; padding: .95rem; border: 0; border-radius: 10px; background: linear-gradient(90deg, #7417e8, #d416e8); color: #fff; font: inherit; font-size: 1.1rem; font-weight: 800; cursor: pointer; }
        .tax-submit:disabled { opacity: .4; cursor: not-allowed; }
        @media (max-width: 640px) { .tax-field.half, .tax-field.third { grid-column: span 6; } .tax-brand { font-size: .95rem; } }

        .tax-profile { margin-bottom: 2rem; padding: 1.5rem; border-radius: 16px; border: 1px solid rgba(168,85,247,.45); background: #1b1436; color: #fff; }
        .tax-tab { display: inline-block; background: #6d1fd6; border-radius: 10px 10px 0 0; padding: .65rem 1.2rem; font-weight: 700; font-size: .95rem; }
        .tax-tabline { border-top: 2px solid #a855f7; margin-bottom: 1.25rem; }
        .tax-ok { display: flex; align-items: center; justify-content: center; gap: .6rem; padding: .85rem; border-radius: 10px; background: #a7f3d0; color: #06281c; font-weight: 800; margin-bottom: 1.1rem; }
        .tax-data { margin: 0 0 1.1rem; padding: .25rem 1rem; border: 1px solid rgba(196,181,253,.25); border-radius: 12px; }
        .tax-data div { display: flex; flex-wrap: wrap; gap: .35rem 1rem; justify-content: space-between; padding: .85rem 0; border-bottom: 1px solid rgba(255,255,255,.1); }
        .tax-data div:last-child { border-bottom: 0; }
        .tax-data dt { font-weight: 700; }
        .tax-data dd { margin: 0; color: rgba(255,255,255,.85); overflow-wrap: anywhere; }
        .tax-download { width: 100%; padding: .85rem; border-radius: 10px; border: 2px solid #d946ef; background: transparent; color: #fff; font: inherit; font-weight: 700; cursor: pointer; }
        .tax-download:disabled { opacity: .5; cursor: wait; }
        .tax-readonly { text-align: center; font-size: .82rem; color: rgba(255,255,255,.65); margin: .6rem 0 0; }
        .tax-note { margin: 1rem 0 0; padding-top: 1rem; border-top: 1px solid rgba(255,255,255,.15); font-size: .87rem; color: rgba(255,255,255,.8); }
    `;

    const byId = id => document.getElementById(id);
    const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
    const sameName = (a, b) => clean(a).normalize('NFC').toLocaleLowerCase('es') === clean(b).normalize('NFC').toLocaleLowerCase('es');
    const authHeader = () => ({ Authorization: `Bearer ${localStorage.getItem('authToken')}` });

    async function request(path, options = {}) {
        const res = await fetch(apiUrl(path), { cache: 'no-store', ...options, headers: { ...authHeader(), ...(options.headers || {}) } });
        const data = await res.json();
        return { ok: res.ok && data.success, data };
    }

    function field(id, label, size = '', extra = '', control = '') {
        return `<div class="tax-field ${size}"><label for="${id}">${label}</label>${control || `<input type="text" id="${id}" ${extra}>`}</div>`;
    }

    function countryOptions() {
        const names = new Intl.DisplayNames(['es'], { type: 'region' });
        return COUNTRY_CODES.map(code => names.of(code)).sort((a, b) => a.localeCompare(b, 'es'));
    }

    // ── Consulta en "Mi perfil" ──────────────────────────────────
    function renderProfile(profile) {
        const box = byId('taxProfileCard');
        if (!box) return;
        box.innerHTML = `<div class="tax-profile">
            <div class="tax-tab">Información fiscal (TAX)</div><div class="tax-tabline"></div>
            <div class="tax-body"></div></div>`;
        const body = box.querySelector('.tax-body');
        if (!profile) {
            body.innerHTML = '<p class="tax-sub">Todavía no hay información fiscal registrada.</p>';
            return;
        }
        body.innerHTML = `
            <div class="tax-ok"><span aria-hidden="true">✔</span> Información fiscal registrada</div>
            <dl class="tax-data">
                <div><dt>Nombre legal:</dt><dd data-v="legalName"></dd></div>
                <div><dt>País:</dt><dd data-v="citizenshipCountry"></dd></div>
                <div><dt>Identificación fiscal:</dt><dd data-v="taxIdMasked"></dd></div>
                <div><dt>Declaración firmada:</dt><dd aria-label="Sí">✅</dd></div>
                <div><dt>Fecha y hora:</dt><dd data-v="signedAt"></dd></div>
            </dl>
            <button type="button" class="tax-download">⬇ Descargar constancia PDF</button>
            <p class="tax-readonly">Consulta de solo lectura.</p>
            <p class="tax-note">ⓘ El formulario inicial no vuelve a mostrarse una vez enviado correctamente.</p>`;
        const values = { ...profile, signedAt: new Date(profile.signedAt).toLocaleString('es') };
        body.querySelectorAll('[data-v]').forEach(el => { el.textContent = values[el.dataset.v]; });

        const button = body.querySelector('.tax-download');
        button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                const res = await fetch(apiUrl('/api/seller/tax/constancia'), { headers: authHeader(), cache: 'no-store' });
                if (!res.ok) throw new Error('descarga');
                const url = URL.createObjectURL(await res.blob());
                const link = Object.assign(document.createElement('a'), { href: url, download: 'constancia-fiscal.pdf' });
                document.body.appendChild(link);
                link.click();
                link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 10000);
                button.textContent = '⬇ Descargar constancia PDF';
            } catch (err) {
                button.textContent = 'No se pudo descargar. Intentar de nuevo';
            } finally {
                button.disabled = false;
            }
        });
    }

    async function loadBrand(overlay) {
        try {
            const { settings } = await (await fetch(apiUrl('/api/settings'))).json();
            if (settings?.companyName) overlay.querySelector('.tax-brand span').textContent = settings.companyName;
            if (settings?.logoUrl) {
                const img = new Image();
                img.alt = '';
                img.onload = () => overlay.querySelector('.tax-brand').prepend(img);
                img.src = settings.logoUrl;
            }
        } catch (e) { /* se mantiene el nombre por defecto */ }
    }

    // ── Pop-up del primer ingreso ────────────────────────────────
    function openForm(role, firstDeclaration) {
        let declaration = firstDeclaration;
        let read = false;
        let sending = false;

        const overlay = document.createElement('div');
        overlay.className = 'tax-overlay';
        overlay.innerHTML = `
        <div class="tax-wrap">
            <div class="tax-top">
                <div class="tax-brand"><span>IATIBET ZUREON</span></div>
                <button type="button" class="tax-logout">Cerrar sesión</button>
            </div>
            <form class="tax-card" role="dialog" aria-modal="true" aria-labelledby="taxTitle" novalidate>
                <div class="tax-head">
                    <div>
                        <h2 id="taxTitle">Completa tu información fiscal</h2>
                        <p class="tax-sub">Confirma tus datos y firma tu declaración para completar tu perfil fiscal.</p>
                    </div>
                    <div class="tax-role">👤 ${ROLE_NAMES[role]}</div>
                </div>
                <div class="tax-grid">
                    ${field('taxLegalName', 'Nombre legal completo', '', 'maxlength="150" autocomplete="name"')}
                    ${field('taxCountry', 'País de ciudadanía', 'half', '', '<select id="taxCountry"><option value="">Selecciona un país</option></select>')}
                    <div class="tax-field half"><label for="taxId">Número de identificación fiscal local</label>
                        <input type="text" id="taxId" maxlength="40" autocomplete="off">
                        <span class="tax-help">Identificación tributaria según tu país.</span></div>
                    ${field('taxStreet', 'Dirección: calle y número', '', 'maxlength="200" autocomplete="street-address"')}
                    ${field('taxCity', 'Ciudad', 'third', 'maxlength="100" autocomplete="address-level2"')}
                    ${field('taxState', 'Estado o provincia', 'third', 'maxlength="100" autocomplete="address-level1"')}
                    ${field('taxPostal', 'Código postal', 'third', 'maxlength="20" autocomplete="postal-code"')}
                </div>
                <hr class="tax-divider">
                <h3>Declaraciones y condiciones fiscales</h3>
                <div class="tax-scroll" id="taxScroll" tabindex="0"></div>
                <div class="tax-scroll-hint" id="taxScrollHint">Desplázate hasta el final para continuar.</div>
                <label class="tax-check"><input type="checkbox" id="taxUsExclusion" disabled> Confirmo la declaración de exclusión de EE. UU.</label>
                <label class="tax-check"><input type="checkbox" id="taxTruth" disabled> Certifico la veracidad de la información declarada.</label>
                <h3>Firma electrónica</h3>
                <input type="text" id="taxSignature" placeholder="Escribe tu nombre legal completo" aria-label="Firma electrónica" maxlength="150" autocomplete="off" disabled>
                <div class="tax-help" id="taxSignatureHelp">Debe coincidir con el nombre indicado arriba.</div>
                <p class="tax-intent">Al pulsar el botón confirmo mi intención de firmar electrónicamente.</p>
                <div class="tax-error" id="taxError" role="alert"></div>
                <button type="submit" class="tax-submit" id="taxSubmit" disabled>Firmar y guardar información fiscal</button>
                <div class="tax-help" style="margin-top:.55rem">Se registrará la fecha y hora de la firma.</div>
            </form>
        </div>`;

        // El panel queda bloqueado detrás hasta enviar el formulario
        const behind = [...document.body.children].filter(el => !['SCRIPT', 'STYLE'].includes(el.tagName));
        behind.forEach(el => { el.inert = true; });
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        document.body.appendChild(overlay);
        loadBrand(overlay);

        const select = byId('taxCountry');
        countryOptions().forEach(name => select.add(new Option(name, name)));

        const scrollBox = byId('taxScroll');
        const values = () => ({
            legalName: clean(byId('taxLegalName').value),
            citizenshipCountry: select.value,
            taxId: clean(byId('taxId').value),
            street: clean(byId('taxStreet').value),
            city: clean(byId('taxCity').value),
            state: clean(byId('taxState').value),
            postalCode: clean(byId('taxPostal').value)
        });

        function validate() {
            const data = values();
            const signature = byId('taxSignature').value;
            const matches = sameName(signature, data.legalName);
            const help = byId('taxSignatureHelp');
            help.classList.toggle('error', !!clean(signature) && !matches);
            byId('taxSubmit').disabled = sending || !(read && Object.values(data).every(Boolean)
                && byId('taxUsExclusion').checked && byId('taxTruth').checked && data.legalName && matches);
        }

        function checkRead() {
            if (read || !scrollBox.clientHeight) return;
            if (scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight > 15) return;
            read = true;
            ['taxUsExclusion', 'taxTruth', 'taxSignature'].forEach(id => { byId(id).disabled = false; });
            const hint = byId('taxScrollHint');
            hint.textContent = '✓ Llegaste al final. Ya puedes continuar.';
            hint.classList.add('ok');
            validate();
        }

        // Muestra el texto vigente; si cambia, hay que volver a leer y confirmar
        function showDeclaration() {
            read = false;
            LegalText.render(scrollBox, declaration.content);
            scrollBox.scrollTop = 0;
            ['taxUsExclusion', 'taxTruth'].forEach(id => { byId(id).checked = false; byId(id).disabled = true; });
            byId('taxSignature').disabled = true;
            const hint = byId('taxScrollHint');
            hint.textContent = 'Desplázate hasta el final para continuar.';
            hint.classList.remove('ok');
            validate();
            // Un texto corto no genera desplazamiento
            requestAnimationFrame(checkRead);
        }

        function close() {
            window.removeEventListener('resize', checkRead);
            overlay.remove();
            behind.forEach(el => { el.inert = false; });
            document.body.style.overflow = previousOverflow;
        }

        function showError(message) {
            const box = byId('taxError');
            box.textContent = message || '';
            box.classList.toggle('show', !!message);
        }

        scrollBox.addEventListener('scroll', checkRead);
        window.addEventListener('resize', checkRead);
        const form = overlay.querySelector('form');
        form.addEventListener('input', validate);
        form.addEventListener('change', validate);
        overlay.querySelector('.tax-logout').addEventListener('click', () => {
            localStorage.removeItem('authToken');
            localStorage.removeItem('authUser');
            window.location.href = '/vendedor-login';
        });

        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (byId('taxSubmit').disabled) return;
            sending = true;
            validate();
            showError('');
            byId('taxSubmit').textContent = 'Guardando...';
            try {
                const { ok, data } = await request('/api/seller/tax', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        ...values(),
                        usExclusionConfirmed: byId('taxUsExclusion').checked,
                        truthCertified: byId('taxTruth').checked,
                        signature: byId('taxSignature').value,
                        declarationVersion: declaration.version
                    })
                });
                if (ok) {
                    close();
                    renderProfile(data.profile);
                    return;
                }
                if (data.alreadyRegistered) {
                    close();
                    init(role);
                    return;
                }
                if (data.declarationChanged) {
                    const status = await request('/api/seller/tax');
                    if (status.data.declaration) { declaration = status.data.declaration; showDeclaration(); }
                }
                showError(data.message || 'No se pudo guardar. Inténtalo de nuevo.');
            } catch (err) {
                showError('Error de conexión. Tus datos siguen en el formulario; inténtalo de nuevo.');
            }
            sending = false;
            byId('taxSubmit').textContent = 'Firmar y guardar información fiscal';
            validate();
        });

        showDeclaration();
        byId('taxLegalName').focus();
    }

    async function init(role) {
        if (!ROLE_NAMES[role]) return;
        if (!byId('taxStyles')) {
            const style = Object.assign(document.createElement('style'), { id: 'taxStyles', textContent: CSS });
            document.head.appendChild(style);
        }
        try {
            const { ok, data } = await request('/api/seller/tax');
            if (!ok) throw new Error(data.message);
            renderProfile(data.profile);
            if (data.required && !document.querySelector('.tax-overlay')) openForm(role, data.declaration);
        } catch (err) {
            console.error('[TAX] No se pudo consultar la información fiscal', err);
            const box = byId('taxProfileCard');
            if (box) box.textContent = 'No se pudo cargar tu información fiscal. Recarga la página para reintentar.';
        }
    }

    window.TaxInfo = { init };
})();
