// Panel admin: mensaje de bienvenida de la portada (pestaña Banners)
// Usa apiUrl, authHeaders y showToast de config.js y admin-script.js
(async function () {
    const form = document.getElementById('welcomeForm');
    const input = document.getElementById('welcomeInput');
    const count = document.getElementById('welcomeCount');
    const button = form.querySelector('button');
    let saved = '';

    const refresh = () => {
        count.textContent = `${input.value.length} / ${input.maxLength}`;
        button.disabled = input.disabled || input.value === saved;
    };

    input.addEventListener('input', refresh);
    window.addEventListener('beforeunload', event => {
        if (!input.disabled && input.value !== saved) event.preventDefault();
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        button.disabled = true;
        const sent = input.value;
        try {
            const res = await fetch(apiUrl('/api/admin/legal/portada_bienvenida'), {
                method: 'PUT', headers: authHeaders(), body: JSON.stringify({ content: sent })
            });
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error(data.message || 'No se pudo guardar');
            saved = data.document.content;
            // Si se siguió escribiendo mientras se guardaba, no se pisa lo nuevo
            if (input.value === sent) input.value = saved;
            showToast(saved ? 'Mensaje de bienvenida guardado' : 'Mensaje de bienvenida oculto');
        } catch (error) {
            showToast(error.message || 'No se pudo guardar', 'error');
        }
        refresh();
    });

    try {
        const res = await fetch(apiUrl('/api/legal/portada_bienvenida'), { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || 'Error');
        saved = input.value = data.document.content;
        input.disabled = false;
        input.placeholder = 'Escribe aquí el mensaje de bienvenida...';
    } catch (error) {
        // Se deja bloqueado para no sobrescribir el mensaje guardado con un cuadro vacío
        input.placeholder = 'No se pudo cargar el mensaje. Recarga la página para reintentar.';
        console.error('Error loading welcome text:', error);
    }
    refresh();
})();
