const mongoose = require('mongoose');

const categorySchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        unique: true,
        trim: true
    },
    createdAt: {
        type: Date,
        default: Date.now
    },
    updatedAt: {
        type: Date,
        default: Date.now
    }
});

// Mongoose 9: los hooks asíncronos o sin "next" no reciben ese parámetro
categorySchema.pre('save', function() {
    this.updatedAt = Date.now();
});

module.exports = mongoose.model('Category', categorySchema);
