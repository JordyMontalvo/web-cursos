/**
 * Helper compartido para el límite estricto de 3 sesiones simultáneas (Numeral 4A)
 * y cierre de sesión real en el backend.
 */
(function () {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    function isTokenStructurallyValid(token) {
        if (!token || typeof token !== 'string') return false;
        const parts = token.split('.');
        if (parts.length !== 3) return false;
        try {
            let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            while (base64.length % 4) base64 += '=';
            const payload = JSON.parse(atob(base64));
            if (!payload || !UUID_RE.test(payload.id || '')) return false;
            if (typeof payload.jti !== 'string' || payload.jti.length === 0) return false;
            if (payload.exp && payload.exp * 1000 <= Date.now()) return false;
            return true;
        } catch {
            return false;
        }
    }

    function purgeInvalidSession() {
        try {
            const token = localStorage.getItem('authToken');
            if (token && !isTokenStructurallyValid(token)) {
                localStorage.removeItem('authToken');
                localStorage.removeItem('authUser');
                localStorage.removeItem('adminToken');
                return true;
            }
        } catch { /* ignore */ }
        return false;
    }

    // Vendedores y directores no usan el catálogo: van a su panel
    function redirectSalesAccount() {
        try {
            const user = JSON.parse(localStorage.getItem('authUser') || 'null');
            const catalog = /^\/($|index\.html|serie(\/|\.html|$)|curso(\/|\.html|$))/.test(window.location.pathname);
            if (catalog && localStorage.getItem('authToken') && (user?.role === 'vendedor' || user?.role === 'director')) {
                window.location.replace(user.role === 'director' ? '/director' : '/vendedor');
            }
        } catch { /* ignore */ }
    }
    redirectSalesAccount();

    // Purgar inmediatamente sesiones heredadas (MongoDB ObjectId sin jti o expiradas)
    purgeInvalidSession();

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[ch]));
    }

    function ensureStyles() {
        if (document.getElementById('sessionGuardStyles')) return;
        const style = document.createElement('style');
        style.id = 'sessionGuardStyles';
        style.textContent = `
            #sessionLimitBackdrop {
                position: fixed; inset: 0; background: rgba(5, 5, 15, 0.82);
                backdrop-filter: blur(8px); z-index: 99999; display: flex;
                align-items: center; justify-content: center; padding: 1rem;
            }
            #sessionLimitModal {
                background: #141422; border: 1px solid rgba(167, 139, 250, 0.35);
                border-radius: 18px; padding: 1.75rem; max-width: 480px; width: 100%;
                color: #f3f4f6; font-family: inherit; box-shadow: 0 24px 60px rgba(0,0,0,0.6);
            }
            #sessionLimitModal h3 { margin: 0 0 0.5rem; font-size: 1.25rem; font-weight: 800; color: #fff; }
            #sessionLimitModal p { margin: 0 0 1.25rem; font-size: 0.9rem; color: rgba(255,255,255,0.7); line-height: 1.5; }
            .sg-device-item {
                display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
                background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1);
                border-radius: 12px; padding: 0.85rem 1rem; margin-bottom: 0.65rem;
            }
            .sg-device-title { font-weight: 700; font-size: 0.9rem; color: #fff; }
            .sg-device-meta { font-size: 0.76rem; color: rgba(255,255,255,0.55); margin-top: 0.2rem; }
            .sg-btn-revoke {
                background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #fff; border: none;
                border-radius: 8px; padding: 0.5rem 0.8rem; font-size: 0.78rem; font-weight: 700;
                cursor: pointer; white-space: nowrap;
            }
            .sg-btn-revoke:hover { opacity: 0.92; }
            .sg-btn-revoke:disabled { opacity: 0.5; cursor: not-allowed; }
            .sg-btn-cancel {
                width: 100%; margin-top: 0.75rem; background: transparent;
                border: 1px solid rgba(255,255,255,0.2); color: rgba(255,255,255,0.75);
                padding: 0.65rem; border-radius: 10px; cursor: pointer; font-weight: 600;
            }
            #sgError { color: #fca5a5; font-size: 0.82rem; margin: 0.5rem 0 0; display: none; }
        `;
        document.head.appendChild(style);
    }

    function openSessionLimitModal({ message, activeSessions, sessionLimitToken, onSuccess, onCancel }) {
        ensureStyles();
        const existing = document.getElementById('sessionLimitBackdrop');
        if (existing) existing.remove();

        const backdrop = document.createElement('div');
        backdrop.id = 'sessionLimitBackdrop';
        const itemsHtml = (activeSessions || []).map((s) => {
            const seen = s.lastSeenAt ? new Date(s.lastSeenAt).toLocaleString('es-PE') : '—';
            return `
                <div class="sg-device-item">
                    <div>
                        <div class="sg-device-title">${escapeHtml(s.deviceLabel || 'Dispositivo')}</div>
                        <div class="sg-device-meta">IP: ${escapeHtml(s.ipAddress || '—')} · Última actividad: ${escapeHtml(seen)}</div>
                    </div>
                    <button type="button" class="sg-btn-revoke" data-session-id="${escapeHtml(s.id)}">Cerrar e ingresar</button>
                </div>
            `;
        }).join('');

        backdrop.innerHTML = `
            <div id="sessionLimitModal" role="dialog" aria-modal="true">
                <h3>Límite de dispositivos alcanzado</h3>
                <p>${escapeHtml(message || 'Has alcanzado el límite máximo de 3 dispositivos simultáneos. Cierra una sesión activa para continuar.')}</p>
                <div id="sgDeviceList">${itemsHtml}</div>
                <div id="sgError"></div>
                <button type="button" class="sg-btn-cancel" id="sgCancelBtn">Cancelar</button>
            </div>
        `;
        document.body.appendChild(backdrop);

        const errEl = backdrop.querySelector('#sgError');
        backdrop.querySelector('#sgCancelBtn').addEventListener('click', () => {
            backdrop.remove();
            if (typeof onCancel === 'function') onCancel();
        });

        backdrop.querySelectorAll('.sg-btn-revoke').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const sessionId = btn.getAttribute('data-session-id');
                backdrop.querySelectorAll('.sg-btn-revoke').forEach((b) => { b.disabled = true; });
                btn.textContent = 'Cerrando...';
                errEl.style.display = 'none';
                try {
                    const url = typeof apiUrl === 'function' ? apiUrl('/api/auth/sessions/revoke-and-login') : '/api/auth/sessions/revoke-and-login';
                    const res = await fetch(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionLimitToken, sessionId })
                    });
                    const data = await res.json();
                    if (!res.ok || !data.success) {
                        errEl.textContent = data.message || 'No se pudo cerrar la sesión seleccionada.';
                        errEl.style.display = 'block';
                        backdrop.querySelectorAll('.sg-btn-revoke').forEach((b) => { b.disabled = false; });
                        btn.textContent = 'Cerrar e ingresar';
                        return;
                    }
                    backdrop.remove();
                    if (typeof onSuccess === 'function') onSuccess(data);
                } catch {
                    errEl.textContent = 'Error de conexión. Intenta nuevamente.';
                    errEl.style.display = 'block';
                    backdrop.querySelectorAll('.sg-btn-revoke').forEach((b) => { b.disabled = false; });
                    btn.textContent = 'Cerrar e ingresar';
                }
            });
        });
    }

    async function logoutSession() {
        const token = localStorage.getItem('authToken');
        if (token) {
            try {
                const url = typeof apiUrl === 'function' ? apiUrl('/api/auth/logout') : '/api/auth/logout';
                await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
            } catch { /* ignore */ }
        }
        localStorage.removeItem('authToken');
        localStorage.removeItem('authUser');
    }

    window.SessionGuard = {
        openSessionLimitModal,
        logoutSession,
        isTokenStructurallyValid,
        purgeInvalidSession
    };
})();
