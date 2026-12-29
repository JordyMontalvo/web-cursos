// Los nombres y datos de contacto se muestran dentro del panel: sin estos caracteres
// no pueden convertirse en código al pintarse en pantalla.
function safeText(value) {
    return typeof value === 'string' ? value.replace(/[<>"`\\]/g, '').replace(/'/g, '’') : value;
}

module.exports = { safeText };
