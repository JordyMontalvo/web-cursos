// Pantallas simultáneas: avisa al servidor mientras se reproduce y muestra el aviso de límite.
(function () {
    let current = null;

    const token = () => localStorage.getItem('authToken');
    const post = (body, extra) => fetch(apiUrl('/api/stream/heartbeat'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
        body: JSON.stringify(body),
        ...extra
    });
    const info = (s, action) => ({ action, episodeId: s.episodeId, seconds: s.seconds, duration: s.duration });

    // Protocolo player.js (lo usa el reproductor de Bunny)
    function send(s, method, value) {
        s.iframe.contentWindow?.postMessage(JSON.stringify({ context: 'player.js', version: '0.0.11', method, value, listener: `sg-${value}` }), '*');
    }

    async function ping(s) {
        try {
            const res = await post(info(s, 'ping'));
            if (s !== current) return;
            if (res.status === 401) {
                // La sesión se cerró desde otro dispositivo
                detach(false);
                s.iframe.remove();
                localStorage.removeItem('authToken');
                localStorage.removeItem('authUser');
                window.location.href = '/login';
                return;
            }
            const data = await res.json();
            if (data.code === 'MAX_STREAMS_REACHED') {
                send(s, 'pause');
                detach(false);
                s.iframe.remove();
                showLimit(data.message, s.retry);
            }
        } catch { /* sin conexión: se reintenta en el siguiente latido */ }
    }

    function start(s) {
        if (s.playing) return;
        s.playing = true;
        ping(s);
    }

    function stop(s) {
        if (!s.playing) return;
        s.playing = false;
        post(info(s, 'stop'), { keepalive: true }).catch(() => {});
    }

    function onMessage(event) {
        const s = current;
        if (!s || event.source !== s.iframe.contentWindow) return;
        let message;
        try { message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; } catch { return; }
        if (message?.context !== 'player.js') return;

        if (message.event === 'ready' && !s.ready) {
            s.ready = true;
            clearTimeout(s.fallback);
            ['play', 'pause', 'ended', 'timeupdate'].forEach((name) => send(s, 'addEventListener', name));
            if (s.resume > 5) send(s, 'setCurrentTime', s.resume);
        } else if (message.event === 'play') {
            s.toggled = true;
            start(s);
        } else if (message.event === 'pause' || message.event === 'ended') {
            s.toggled = true;
            stop(s);
        } else if (message.event === 'timeupdate') {
            const value = message.value || {};
            s.seconds = value.seconds;
            s.duration = value.duration;
            if (!s.toggled) start(s); // empezó solo, antes de poder escuchar «play»
        }
    }

    function detach(release = true) {
        if (!current) return;
        clearInterval(current.timer);
        clearTimeout(current.fallback);
        if (release) stop(current);
        current = null;
    }

    function attach(iframe, { episodeId, resume = 0, retry }) {
        detach();
        if (!token()) return;
        const s = { iframe, episodeId, resume, retry, playing: false, seconds: 0, duration: 0 };
        current = s;
        iframe.addEventListener('load', () => send(s, 'addEventListener', 'ready'));
        // Si el reproductor no informa sus estados, cuenta mientras el video esté abierto
        s.fallback = setTimeout(() => { if (!s.ready) start(s); }, 6000);
        s.timer = setInterval(() => { if (s.playing) ping(s); }, 30000);
    }

    function showLimit(message, retry) {
        document.getElementById('streamLimit')?.remove();
        const box = document.createElement('div');
        box.id = 'streamLimit';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(5,3,20,.92);display:flex;align-items:center;justify-content:center;padding:1.25rem;';
        const button = 'width:100%;padding:.85rem 1rem;border-radius:10px;font-weight:700;font-family:inherit;font-size:.9rem;cursor:pointer;color:#fff;margin-top:.75rem;';
        box.innerHTML = `<div style="max-width:440px;width:100%;background:#15152b;border:1px solid rgba(255,255,255,.15);border-radius:16px;padding:1.75rem;text-align:center;color:#fff;">
            <h3 style="margin:0 0 .75rem;">Límite de pantallas alcanzado</h3>
            <p id="streamLimitText" style="color:#E5E7EB;font-size:.95rem;line-height:1.5;margin:0 0 .5rem;"></p>
            <button type="button" data-action="takeover" style="${button}background:#7C3AED;border:none;">Cerrar sesión en otros dispositivos y ver aquí</button>
            <button type="button" data-action="retry" style="${button}background:transparent;border:1px solid rgba(255,255,255,.3);">Reintentar</button>
        </div>`;
        box.querySelector('#streamLimitText').textContent = message;
        box.addEventListener('click', async (event) => {
            const action = event.target.dataset?.action;
            if (!action) return;
            event.target.disabled = true;
            if (action === 'takeover') await post({ action: 'takeover' }).catch(() => {});
            box.remove();
            retry?.();
        });
        document.body.appendChild(box);
    }

    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', () => detach());
    window.StreamGuard = { attach, detach, showLimit };
})();
