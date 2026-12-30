// Panel admin: título y subtítulo de la página de Membresía (pestaña Membresías)
// Usa apiUrl, authHeaders y showToast de config.js y admin-script.js
(async function () {
    const form = document.getElementById('membershipTextsForm');
    const button = form.querySelector('button');
    const fields = [
        { key: 'membresia_titulo', input: document.getElementById('membershipTitleInput') },
        { key: 'membresia_subtitulo', input: document.getElementById('membershipSubtitleInput') },
        { key: 'membresia_sello', input: document.getElementById('membershipSealInput') }
    ];
    const changed = f => !f.input.disabled && f.input.value.trim() !== f.saved;
    const refresh = () => { button.disabled = !fields.some(changed); };

    form.addEventListener('input', refresh);
    window.addEventListener('beforeunload', event => {
        if (fields.some(changed)) event.preventDefault();
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        button.disabled = true;
        try {
            for (const f of fields.filter(changed)) {
                const res = await fetch(apiUrl(`/api/admin/legal/${f.key}`), {
                    method: 'PUT', headers: authHeaders(), body: JSON.stringify({ content: f.input.value })
                });
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.message || 'No se pudo guardar');
                f.saved = data.document.content;
            }
            showToast('Textos de Membresía guardados');
        } catch (error) {
            showToast(error.message || 'No se pudo guardar', 'error');
        }
        refresh();
    });

    for (const f of fields) {
        try {
            const res = await fetch(apiUrl(`/api/legal/${f.key}`), { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error(data.message || 'Error');
            f.saved = f.input.value = data.document.content;
            f.input.disabled = false;
        } catch (error) {
            // Bloqueado para no borrar el texto guardado con un campo vacío
            f.input.placeholder = 'No se pudo cargar. Recarga la página para reintentar.';
            console.error('Error loading membership text:', error);
        }
    }
    refresh();
})();
