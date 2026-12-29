// ===================================
// Configuración de API
// ===================================
// En localhost: rutas relativas (servidor Express local)
// En Vercel: llama a /api/config para obtener BACKEND_URL

let API_BASE = '';
let IZIPAY_PUBLIC_KEY = '';
let IZIPAY_SHOP_ID = '';

// Dirección con la que se arman los enlaces que se comparten (invitaciones y ventas):
// siempre el dominio oficial, salvo al probar en la propia computadora.
const PUBLIC_SITE_URL = ['localhost', '127.0.0.1'].includes(window.location.hostname)
    ? window.location.origin
    : 'https://series.iatibet.com';

// Promesa que resuelve cuando la config está lista
const configReady = (async () => {
    // FORZAMOS RUTAS RELATIVAS:
    API_BASE = '';
    
    try {
        const res = await fetch('/api/config');
        const data = await res.json();
        if (data.izipayPublicKey) IZIPAY_PUBLIC_KEY = data.izipayPublicKey;
        if (data.izipayShopId) IZIPAY_SHOP_ID = data.izipayShopId;
    } catch (e) {
        console.error('Error loading config:', e);
    }
})();

function apiUrl(path) {
    return `${API_BASE}${path}`;
}
