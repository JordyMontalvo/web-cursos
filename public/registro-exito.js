// ===================================
// Pop-up de agradecimiento del registro (vendedor y director de ventas).
// La cuenta queda creada, pero no se inicia sesión: se entra por /vendedor-login.
// ===================================
(function () {
    const LOGIN_URL = '/vendedor-login';

    const CSS = `
        .reg-ok-overlay { position: fixed; inset: 0; z-index: 2000; display: flex; padding: 1rem; overflow-y: auto; background: rgba(8, 6, 18, .72); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); }
        .reg-ok-card { margin: auto; width: 100%; max-width: 600px; padding: clamp(1.5rem, 5vw, 2.25rem) clamp(1.25rem, 6vw, 4rem); text-align: center; background: #141222; border: 1px solid rgba(168, 85, 247, .75); border-radius: 22px; box-shadow: 0 25px 60px rgba(0, 0, 0, .65), 0 0 40px rgba(124, 58, 237, .18); }
        .reg-ok-brand { display: flex; align-items: center; justify-content: center; gap: .75rem; margin-bottom: 1.5rem; text-align: left; }
        .reg-ok-logo { width: 48px; height: 48px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; border-radius: 12px; overflow: hidden; background: linear-gradient(135deg, #5b21f0, #d01fd0); font-size: 1.4rem; }
        .reg-ok-logo img { width: 100%; height: 100%; object-fit: cover; }
        .reg-ok-name { color: #fff; font-weight: 800; font-size: 1.15rem; line-height: 1.2; }
        .reg-ok-tagline { color: rgba(255, 255, 255, .7); font-size: .85rem; }
        .reg-ok-check { width: 68px; height: 68px; margin: 0 auto 1.25rem; display: flex; align-items: center; justify-content: center; border: 3px solid #4ade9f; border-radius: 50%; color: #4ade9f; box-shadow: 0 0 22px rgba(74, 222, 159, .3); }
        .reg-ok-card h2 { color: #fff; font-size: clamp(1.5rem, 6vw, 2.1rem); font-weight: 800; line-height: 1.2; margin: 0 0 1rem; }
        .reg-ok-card p { color: rgba(255, 255, 255, .85); font-size: 1rem; line-height: 1.6; margin: 0 auto 1.25rem; max-width: 430px; }
        .reg-ok-btn { display: flex; align-items: center; justify-content: center; gap: .9rem; width: 100%; padding: 1.1rem; margin-top: .5rem; border-radius: 12px; background: linear-gradient(90deg, #5b16e0, #8b1fe0 50%, #c516cf); color: #fff; font-size: 1.15rem; font-weight: 700; text-decoration: none; }
        .reg-ok-btn:hover { filter: brightness(1.12); }
        .reg-ok-btn:focus-visible { outline: 3px solid #fff; outline-offset: 3px; }
        .reg-ok-card .reg-ok-note { font-size: .85rem; color: rgba(255, 255, 255, .65); margin: 1.25rem auto 0; }
    `;

    // Si quedaba abierta otra sesión comercial, el acceso entraría solo: se cierra
    // para que siempre se pidan correo y contraseña. La de administrador no se toca.
    function clearCommercialSession() {
        let user = null;
        try { user = JSON.parse(localStorage.getItem('authUser') || 'null'); } catch (e) { /* dato dañado */ }
        if (!user || user.role === 'vendedor' || user.role === 'director') {
            localStorage.removeItem('authToken');
            localStorage.removeItem('authUser');
        }
    }

    // Nombre y logo configurados por la empresa en el administrador
    async function applyBranding(card) {
        try {
            const res = await fetch('/api/settings');
            const { settings } = await res.json();
            if (settings?.companyName) card.querySelector('.reg-ok-name').textContent = settings.companyName;
            if (settings?.logoUrl) {
                const img = new Image();
                img.alt = '';
                img.onload = () => card.querySelector('.reg-ok-logo').replaceChildren(img);
                img.src = settings.logoUrl;
            }
        } catch (e) { /* se mantiene el nombre por defecto */ }
    }

    // role: texto que aparece en el mensaje ("vendedor" o "director de ventas")
    function show(role) {
        const style = document.createElement('style');
        style.textContent = CSS;
        document.head.appendChild(style);

        const overlay = document.createElement('div');
        overlay.className = 'reg-ok-overlay';
        overlay.innerHTML = `
            <div class="reg-ok-card" role="dialog" aria-modal="true" aria-labelledby="regOkTitle">
                <div class="reg-ok-brand">
                    <div class="reg-ok-logo" aria-hidden="true">🚀</div>
                    <div>
                        <div class="reg-ok-name">IATIBET ZUREON</div>
                        <div class="reg-ok-tagline">Educación</div>
                    </div>
                </div>
                <div class="reg-ok-check" aria-hidden="true">
                    <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
                </div>
                <h2 id="regOkTitle">¡Gracias por registrarte!</h2>
                <p>Tu cuenta de <span class="reg-ok-role"></span> ha sido creada correctamente.</p>
                <p>Inicia sesión con tu correo y contraseña para acceder a tu panel.</p>
                <a class="reg-ok-btn" href="${LOGIN_URL}">Iniciar sesión <span aria-hidden="true">→</span></a>
                <p class="reg-ok-note">Accede con los datos que registraste.</p>
            </div>`;
        overlay.querySelector('.reg-ok-role').textContent = role;

        const button = overlay.querySelector('.reg-ok-btn');
        button.addEventListener('click', clearCommercialSession);

        // El formulario queda difuminado detrás y no se puede volver a usar
        const form = document.querySelector('.card-container');
        if (form) form.inert = true;
        document.body.appendChild(overlay);
        button.focus();
        applyBranding(overlay);
    }

    window.RegistroExito = { show };
})();
