// Título y subtítulo de los planes del final de Membresía, editables en el panel.
// Si no hay texto guardado (o no responde), queda el escrito en la página.
(async function () {
    const targets = { membresia_titulo: 'bottomPlansTitle', membresia_subtitulo: 'bottomPlansSubtitle' };
    for (const [key, id] of Object.entries(targets)) {
        try {
            const res = await fetch(`/api/legal/${key}`, { cache: 'no-store' });
            const text = (await res.json()).document?.content;
            if (res.ok && text) document.getElementById(id).textContent = text;
        } catch (error) {
            console.error('No se pudo cargar el texto de membresía:', error);
        }
    }
})();
