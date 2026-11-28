// ===================================
// Compra de membresía: lectura y aceptación obligatoria
// Misma dinámica que el registro de vendedor y director.
// ===================================
(function () {
    const DOCS = [
        { key: 'cliente_terminos', containerId: 'checkoutLegalTerms' },
        { key: 'cliente_privacidad', containerId: 'checkoutLegalPrivacy' }
    ];
    let accepted = false;
    let ready = false;   // los dos textos vigentes ya están en pantalla
    let loading = false;

    const byId = id => document.getElementById(id);

    function setNotice(text, ok) {
        const notice = byId('checkoutLegalNotice');
        notice.textContent = text;
        notice.classList.toggle('ok', ok);
    }

    // Estado del bloque dentro del modal de compra y del botón de pago
    function sync() {
        const badge = byId('checkoutLegalBadge');
        badge.textContent = accepted ? '✓ Aceptados' : 'Pendiente de aceptación';
        badge.classList.toggle('accepted', accepted);
        byId('checkoutLegalHint').textContent = accepted
            ? '✓ Documentos aceptados. Ya puedes continuar con tu compra.'
            : '🔒 Lee hasta el final y acepta para habilitar el pago.';
        byId('checkoutLegalHint').classList.toggle('ok', accepted);
        byId('btnConfirm').disabled = !accepted;
    }

    function checkScroll() {
        if (accepted || !ready) return;
        const box = byId('checkoutLegalScroll');
        if (!box.clientHeight) return; // pop-up cerrado
        if (box.scrollHeight - box.scrollTop - box.clientHeight <= 25) {
            byId('checkoutLegalAccept').disabled = false;
            setNotice('✅ Has llegado al final. Ya puedes aceptar.', true);
        }
    }

    async function load() {
        if (ready || loading) return;
        loading = true;
        const status = byId('checkoutLegalStatus');
        status.hidden = false;
        status.textContent = 'Cargando documentos...';
        try {
            const docs = await Promise.all(DOCS.map(d => LegalText.fetchDocument(d.key)));
            if (docs.some(doc => !doc.content)) {
                status.textContent = 'Los documentos todavía no están disponibles. Inténtalo más tarde.';
                return;
            }
            DOCS.forEach((d, i) => LegalText.render(byId(d.containerId), docs[i].content));
            status.hidden = true;
            byId('checkoutLegalBody').hidden = false;
            ready = true;
            requestAnimationFrame(checkScroll);
        } catch (err) {
            status.textContent = 'No se pudieron cargar los documentos. Cierra esta ventana y vuelve a abrirla para reintentar.';
        } finally {
            loading = false;
        }
    }

    function open() {
        byId('checkoutLegalModal').classList.add('active');
        load();
        // Un texto corto no genera desplazamiento: se comprueba también al abrir
        requestAnimationFrame(checkScroll);
    }

    function close() {
        byId('checkoutLegalModal').classList.remove('active');
    }

    function accept() {
        if (!ready) return;
        accepted = true;
        setNotice('✅ Ya has aceptado estos documentos.', true);
        sync();
        close();
    }

    // Al cambiar de cuenta, la nueva persona debe leer y aceptar
    function reset() {
        accepted = false;
        byId('checkoutLegalAccept').disabled = true;
        byId('checkoutLegalScroll').scrollTop = 0;
        setNotice('📜 Por favor desplázate hasta el final para habilitar la aceptación.', false);
        sync();
    }

    byId('checkoutLegalScroll').addEventListener('scroll', checkScroll);
    window.addEventListener('resize', checkScroll);

    window.CheckoutLegal = { open, close, accept, reset, sync, isAccepted: () => accepted };
    sync();
})();
