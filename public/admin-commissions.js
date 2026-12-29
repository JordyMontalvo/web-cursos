// «Comisiones y Retiros»: vendedores, directores y bono mensual de liderazgo.
let commRole = 'vendedor';

function loadCommissionsData() {
    switchCommSubTab(commRole === 'director' ? 'director' : 'vendedor');
}

function switchCommSubTab(tab) {
    ['vendedor', 'director', 'bonus'].forEach((key) => {
        const button = document.getElementById(`csub-tab-${key}`);
        button.style.background = key === tab ? 'rgba(79,255,176,.15)' : 'transparent';
        button.style.color = key === tab ? '#4FFFB0' : 'rgba(255,255,255,.6)';
    });
    document.getElementById('comsub-accounts').style.display = tab === 'bonus' ? 'none' : '';
    document.getElementById('comsub-bonus').style.display = tab === 'bonus' ? '' : 'none';
    if (tab === 'bonus') return loadBonus();
    commRole = tab;
    loadAccountMovements();
}

const commBadge = (text, color) => `<span style="white-space:nowrap;font-size:.72rem;font-weight:800;padding:.2rem .6rem;border-radius:6px;background:${color}22;color:${color};border:1px solid ${color}55;">${text}</span>`;
const commUsd = (n) => `$ ${Number(n || 0).toFixed(2)}`;
const commName = (u) => escapeAdmin(u ? `${u.name} ${u.lastName || ''}`.trim() : 'Desconocido');

function movementState(t) {
    if (t.type === 'commission') return t.held ? commBadge('Saldo Pendiente', '#FBBF24') : commBadge('Disponible para Liquidación', '#4FFFB0');
    if (t.type === 'reversal') return commBadge('Descontada', '#FF9BA0');
    return t.status === 'pending' ? commBadge('Solicitado', '#FBBF24') : t.status === 'rejected' ? commBadge('Rechazado', '#FF9BA0') : commBadge('Pagado', '#93C5FD');
}

async function loadAccountMovements() {
    const role = commRole;
    try {
        const get = async (path) => (await fetch(apiUrl(path), { headers: authHeaders() })).json();
        const [history, requests] = await Promise.all([get('/api/admin-users/transactions'), get('/api/admin-users/withdrawals')]);
        if (!history.success || !requests.success) throw new Error(history.message || requests.message);
        if (role !== commRole) return;
        renderWithdrawalsAdmin(requests.withdrawals.filter((w) => w.userId?.role === role));
        renderCommissions(history.transactions.filter((t) => t.userId?.role === role));
    } catch (err) {
        showToast(err.message || 'No se pudieron cargar las comisiones', 'error');
    }
}

function renderCommissions(transactions) {
    const types = { commission: 'COMISIÓN', reversal: 'REEMBOLSO', withdrawal: 'RETIRO' };
    document.getElementById('commissionsTableBody').innerHTML = transactions.map((t) => {
        const plus = t.type === 'commission';
        return `<tr>
            <td style="font-size:.85rem;opacity:.7;">${new Date(t.createdAt).toLocaleString('es-PE')}</td>
            <td style="font-weight:600;">${commName(t.userId)}</td>
            <td><strong style="color:${plus ? '#4FFFB0' : '#93C5FD'};">${types[t.type] || escapeAdmin(t.type)}</strong></td>
            <td style="font-size:.85rem;">${escapeAdmin(t.description)}</td>
            <td style="font-weight:800;white-space:nowrap;color:${plus ? '#4FFFB0' : '#FF9BA0'};">${plus ? '+' : '-'} ${commUsd(t.amount)}</td>
            <td>${movementState(t)}</td></tr>`;
    }).join('') || '<tr><td colspan="6" style="text-align:center;padding:2rem;opacity:.6;">Sin movimientos todavía.</td></tr>';
}

function renderWithdrawalsAdmin(withdrawals) {
    document.getElementById('withdrawalsAdminTableBody').innerHTML = withdrawals.map((w) => {
        const u = w.userId;
        const payout = u.payout
            ? `Stripe · ${escapeAdmin(u.payout.email)}<br><span style="opacity:.7;">${escapeAdmin(u.payout.name)} · ${escapeAdmin(u.payout.country)}</span>`
            : commBadge('Sin datos de cobro', '#FBBF24');
        const ready = u.taxCompleted && u.payout;
        const actions = w.status !== 'pending' ? '<span style="opacity:.5;font-size:.75rem;">Procesada</span>' : `<div style="display:flex;gap:.4rem;flex-wrap:wrap;">
            <button class="btn-primary" style="padding:.4rem .8rem;font-size:.75rem;" ${ready ? '' : 'disabled title="Falta TAX o datos de cobro"'} onclick="processWithdrawal('${w._id}','approved',${Number(w.amount)})">Aprobar</button>
            <button onclick="processWithdrawal('${w._id}','rejected',${Number(w.amount)})" style="padding:.4rem .8rem;font-size:.75rem;border-radius:8px;cursor:pointer;background:rgba(239,68,68,.15);border:1px solid rgba(239,68,68,.4);color:#FF9BA0;">Rechazar</button></div>`;
        return `<tr>
            <td style="font-size:.85rem;opacity:.7;">${new Date(w.createdAt).toLocaleDateString('es-PE')}</td>
            <td style="font-weight:700;">${commName(u)}<br><span style="font-weight:400;font-size:.8rem;opacity:.7;">${escapeAdmin(u.email)}</span></td>
            <td style="font-weight:800;white-space:nowrap;">${commUsd(w.amount)}</td>
            <td style="white-space:nowrap;">${commUsd(u.balance - u.held)}</td>
            <td>${u.taxCompleted ? commBadge('TAX Verificado', '#4FFFB0') : commBadge('Pendiente', '#FBBF24')}</td>
            <td style="font-size:.8rem;">${payout}</td>
            <td>${movementState(w)}</td>
            <td>${actions}</td></tr>`;
    }).join('') || '<tr><td colspan="8" style="text-align:center;padding:2rem;opacity:.6;">No hay solicitudes de retiro.</td></tr>';
}

async function processWithdrawal(id, status, amount) {
    const question = status === 'approved'
        ? `¿Aprobar el retiro de ${commUsd(amount)}?\n\nSe descontará del balance y no se puede deshacer. El dinero lo envías tú desde Stripe.`
        : `¿Rechazar la solicitud de ${commUsd(amount)}?`;
    if (!confirm(question)) return;
    try {
        const res = await fetch(apiUrl('/api/admin-users/withdrawals'), { method: 'PUT', headers: authHeaders(), body: JSON.stringify({ transactionId: id, status }) });
        const data = await res.json();
        if (!data.success) throw new Error(data.message);
        showToast(status === 'approved' ? 'Retiro aprobado' : 'Solicitud rechazada');
    } catch (err) {
        showToast(err.message || 'No se pudo procesar el retiro', 'error');
    }
    loadAccountMovements();
}

// Historial en tiempo real mientras la pestaña está a la vista
setInterval(() => {
    const section = document.getElementById('section-commissions');
    const accounts = document.getElementById('comsub-accounts');
    if (section && section.style.display !== 'none' && accounts.style.display !== 'none' && !document.hidden) loadAccountMovements();
}, 30000);

// ── Bono mensual de liderazgo ───────────────────────────────
function bonusMonth() {
    const input = document.getElementById('bonusMonth');
    if (!input.value) {
        const last = new Date();
        last.setDate(0); // el mes que toca cerrar
        input.value = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}`;
    }
    const [year, month] = input.value.split('-').map(Number);
    return { year, month };
}

async function loadBonus() {
    const { year, month } = bonusMonth();
    try {
        const res = await fetch(apiUrl(`/api/admin/metrics?year=${year}&month=${month}`), { headers: authHeaders() });
        const data = await res.json();
        if (!data.success) throw new Error(data.message);
        const m = data.metrics;
        document.getElementById('bonusTableBody').innerHTML = m.bonuses.map((b) => `<tr>
            <td>${escapeAdmin(b.mentorName)}</td><td>${escapeAdmin(b.directorName)}</td><td>${commUsd(b.volume)}</td><td style="font-weight:800;">${commUsd(b.bonus)}</td>
            <td>${b.credited ? commBadge('Acreditado', '#4FFFB0')
                : !m.closed ? 'Se acredita al cerrar el mes'
                : b.bonus > 0 ? `<button class="btn-primary" onclick="approveBonus(this,'${b.directorId}',${b.bonus})">Aprobar y Acreditar Bono Mensual</button>`
                : 'Sin ventas'}</td></tr>`).join('')
            || '<tr><td colspan="5" style="text-align:center;padding:2rem;opacity:.6;">Ningún director fue recomendado por otro director.</td></tr>';
    } catch (err) {
        showToast(err.message || 'No se pudo cargar el bono', 'error');
    }
}

async function approveBonus(button, directorId, amount) {
    if (!confirm(`¿Acreditar el bono de ${commUsd(amount)}? Confirma que ya revisaste ética y cumplimiento. No se puede deshacer.`)) return;
    button.disabled = true;
    try {
        const res = await fetch(apiUrl('/api/admin/metrics/bonus'), { method: 'POST', headers: authHeaders(), body: JSON.stringify({ directorId, ...bonusMonth() }) });
        const data = await res.json();
        if (!data.success) throw new Error(data.message);
        showToast('Bono acreditado');
    } catch (err) {
        showToast(err.message || 'No se pudo acreditar', 'error');
    }
    loadBonus();
}
