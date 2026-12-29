// Pestaña «Métricas» del administrador: ventas, rendimiento y bono de liderazgo.
function metricsMonth() {
    const input = document.getElementById('metricsMonth');
    if (!input.value) input.value = new Date().toISOString().slice(0, 7);
    const [year, month] = input.value.split('-').map(Number);
    return { year, month };
}

async function loadMetrics() {
    const { year, month } = metricsMonth();
    try {
        const res = await fetch(apiUrl(`/api/admin/metrics?year=${year}&month=${month}`), { headers: authHeaders() });
        const data = await res.json();
        if (!data.success) throw new Error(data.message);
        renderMetrics(data.metrics);
    } catch (err) {
        showToast(err.message || 'No se pudieron cargar las métricas', 'error');
    }
}

function renderMetrics(m) {
    const usd = (n) => `$ ${Number(n).toFixed(2)}`;
    const t = m.totals;
    document.getElementById('metricsCards').innerHTML = [
        ['Ventas del mes', `${usd(t.monthSalesTotal)} · ${t.monthSalesCount}`],
        ['Ventas totales', `${usd(t.salesTotal)} · ${t.salesCount}`],
        ['Suscriptores activos', t.activeSubscribers],
        ['Bono 2 % por acreditar', usd(t.projectedBonus)]
    ].map(([label, value]) => `<div style="background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:12px;padding:1rem;">
        <div style="font-size:.75rem;color:#E5E7EB;">${label}</div><strong style="font-size:1.3rem;color:#4FFFB0;">${value}</strong></div>`).join('');

    const table = (heads, rows, empty) => `<div style="overflow-x:auto;"><table class="admin-table" style="width:100%;min-width:560px;color:#fff;">
        <thead><tr>${heads.map(h => `<th style="text-align:left;padding:.6rem;">${h}</th>`).join('')}</tr></thead>
        <tbody>${rows.map(r => `<tr>${r.map(c => `<td style="padding:.6rem;border-top:1px solid rgba(255,255,255,.08);">${c}</td>`).join('')}</tr>`).join('')
            || `<tr><td colspan="${heads.length}" style="padding:1rem;">${empty}</td></tr>`}</tbody></table></div>`;
    const performance = (r) => [escapeAdmin(r.name), r.salesCount, usd(r.salesTotal), r.activeSubscribers, usd(r.balance)];
    const heads = ['Nombre', 'Ventas del mes', 'Monto del mes', 'Suscriptores activos', 'Balance'];

    document.getElementById('metricsSellers').innerHTML = table(heads, m.sellers.map(performance), 'No hay vendedores');
    document.getElementById('metricsDirectors').innerHTML = table([...heads, 'Invitado por / Pertenece a'], m.directors.map(d => [
        ...performance(d),
        `<select onchange="setMentor('${d.id}', this.value)" style="padding:.4rem;border-radius:8px;background:#15152b;color:#fff;border:1px solid rgba(255,255,255,.2);">
            <option value="">🏢 Empresa</option>
            ${m.directors.filter(o => o.id !== d.id).map(o => `<option value="${o.id}" ${o.id === d.mentorId ? 'selected' : ''}>${escapeAdmin(o.name)}</option>`).join('')}
        </select>`
    ]), 'No hay directores');

    document.getElementById('metricsBonuses').innerHTML = table(['Director que recomendó', 'Director recomendado', 'Ventas de su red', 'Bono 2 %', 'Acción'], m.bonuses.map(b => [
        escapeAdmin(b.mentorName), escapeAdmin(b.directorName), usd(b.volume), usd(b.bonus),
        b.credited ? '✅ Acreditado'
            : !m.closed ? 'Se acredita al cerrar el mes'
            : b.bonus > 0 ? `<button class="btn-primary" onclick="approveBonus(this,'${b.directorId}',${b.bonus})">Aprobar y Acreditar Bono Mensual</button>`
            : 'Sin ventas'
    ]), 'Ningún director fue recomendado por otro director');
}

async function sendMetrics(path, method, body, ok) {
    try {
        const res = await fetch(apiUrl(path), { method, headers: authHeaders(), body: JSON.stringify(body) });
        const data = await res.json();
        if (!data.success) throw new Error(data.message);
        showToast(ok);
        await loadUsers();
    } catch (err) {
        showToast(err.message || 'No se pudo guardar', 'error');
    }
    if (document.getElementById('section-metrics').style.display !== 'none') loadMetrics();
}

// En tiempo real: se refresca mientras la pestaña está a la vista y no se está eligiendo nada
setInterval(() => {
    const section = document.getElementById('section-metrics');
    if (section && section.style.display !== 'none' && !document.hidden && !section.contains(document.activeElement)) loadMetrics();
}, 30000);

function setMentor(id, mentorId) {
    sendMetrics(`/api/admin/directores/${id}/mentor`, 'PUT', { mentorId }, 'Director actualizado');
}

function approveBonus(button, directorId, amount) {
    if (!confirm(`¿Acreditar el bono de $ ${amount.toFixed(2)}? Se sumará al balance del director que recomendó y no se puede deshacer.`)) return;
    button.disabled = true;
    sendMetrics('/api/admin/metrics/bonus', 'POST', { directorId, ...metricsMonth() }, 'Bono acreditado');
}
