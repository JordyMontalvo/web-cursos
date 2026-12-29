// Muestra en la portada el mensaje de bienvenida guardado en el panel.
(async function () {
    try {
        const res = await fetch('/api/legal/portada_bienvenida', { cache: 'no-store' });
        const text = (await res.json()).document?.content;
        if (!res.ok || !text) return;
        // textContent: lo escrito se muestra como texto, nunca se ejecuta
        document.getElementById('welcomeText').textContent = text;
        document.getElementById('welcomeSection').hidden = false;
    } catch (error) {
        console.error('No se pudo cargar el mensaje de bienvenida:', error);
    }
})();
