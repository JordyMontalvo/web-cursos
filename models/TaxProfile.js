const mongoose = require('mongoose');

// Información fiscal (TAX) firmada por un vendedor o director. Una sola por cuenta.
const taxProfileSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    role: { type: String, enum: ['vendedor', 'director'], required: true },
    legalName: { type: String, required: true },
    citizenshipCountry: { type: String, required: true },
    taxId: { type: String, required: true },
    street: { type: String, required: true },
    city: { type: String, required: true },
    state: { type: String, required: true },
    postalCode: { type: String, required: true },
    // Copia exacta del texto firmado: no cambia aunque la empresa edite el texto después
    declarationText: { type: String, required: true },
    declarationVersion: { type: String, required: true }, // fecha de publicación de ese texto
    // Constancia del envío
    accountEmail: { type: String, required: true },       // cuenta que lo envió (además de userId)
    ipAddress: { type: String, required: true },
    usExclusionConfirmed: { type: Boolean, required: true },
    truthCertified: { type: Boolean, required: true },
    signature: { type: String, required: true },
    signedAt: { type: Date, required: true }
});

module.exports = mongoose.models.TaxProfile || mongoose.model('TaxProfile', taxProfileSchema);
