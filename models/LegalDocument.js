const mongoose = require('mongoose');

// Un registro por documento legal: guardar uno nunca modifica los otros.
const legalDocumentSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    content: { type: String, required: true },
    updatedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.models.LegalDocument || mongoose.model('LegalDocument', legalDocumentSchema);
