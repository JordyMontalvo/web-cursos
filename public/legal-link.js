// Pone en los enlaces marcados con data-legal-link la dirección de términos y
// privacidad guardada en el panel. Si no responde, queda la escrita en la página.
(async function () {
    try {
        const res = await fetch('/api/legal/cliente_enlace', { cache: 'no-store' });
        const url = (await res.json()).document?.content;
        if (!res.ok || !url || !url.startsWith('https://')) return;
        document.querySelectorAll('a[data-legal-link]').forEach(a => { a.href = url; });
    } catch (error) {
        console.error('No se pudo cargar el enlace legal:', error);
    }
})();
