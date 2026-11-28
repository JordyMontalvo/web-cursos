// Muestra los documentos legales en pantalla.
// Construye los elementos con textContent: lo que se escriba nunca se ejecuta como HTML.
(function () {
    // **negrita** dentro de una línea
    function addInline(el, text) {
        text.split(/\*\*(.+?)\*\*/g).forEach((part, i) => {
            if (!part) return;
            if (i % 2) {
                const strong = document.createElement('strong');
                strong.textContent = part;
                el.appendChild(strong);
            } else {
                el.appendChild(document.createTextNode(part));
            }
        });
    }

    // "## " título · "- " lista · línea en blanco separa párrafos
    function render(container, content) {
        container.textContent = '';
        let paragraph = null;
        let list = null;
        String(content || '').split(/\r?\n/).forEach(raw => {
            const line = raw.trim();
            if (!line) { paragraph = list = null; return; }
            if (line.startsWith('## ')) {
                paragraph = list = null;
                const title = document.createElement('h4');
                addInline(title, line.slice(3));
                container.appendChild(title);
            } else if (line.startsWith('- ')) {
                paragraph = null;
                if (!list) list = container.appendChild(document.createElement('ul'));
                addInline(list.appendChild(document.createElement('li')), line.slice(2));
            } else {
                list = null;
                if (!paragraph) paragraph = container.appendChild(document.createElement('p'));
                else paragraph.appendChild(document.createElement('br'));
                addInline(paragraph, line);
            }
        });
    }

    // Siempre pide la versión vigente (sin caché)
    async function fetchDocument(key) {
        const res = await fetch(`/api/legal/${encodeURIComponent(key)}`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || 'No se pudo cargar el documento');
        return data.document;
    }

    window.LegalText = { render, fetchDocument };
})();
