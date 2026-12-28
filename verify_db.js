require('dotenv').config();
const mongoose = require('mongoose');
const Course = require('./models/Course');

const REMOTE_URI = process.env.MONGODB_URI;
if (!REMOTE_URI) {
    throw new Error('MONGODB_URI no está definido en variables de entorno');
}

async function checkDatabase() {
    try {
        console.log('📡 Conectando a Base de Datos Remota...');
        await mongoose.connect(REMOTE_URI);
        console.log('✅ Conexión exitosa.');

        const count = await Course.countDocuments();
        console.log(`📊 Total de cursos en la base de datos: ${count}`);

        const courses = await Course.find({}, 'name category totalChapters totalEpisodes _id').sort({ createdAt: -1 }).limit(5);
        
        console.log('\n📝 Últimos 5 cursos encontrados:');
        if (courses.length === 0) {
            console.log('   (Ninguno)');
        } else {
            courses.forEach(c => {
                console.log(`   - [${c._id}] ${c.name} (${c.category}) | Caps: ${c.totalChapters}, Eps: ${c.totalEpisodes}`);
            });
        }

    } catch (error) {
        console.error('❌ Error:', error);
    } finally {
        await mongoose.disconnect();
        console.log('\n👋 Desconectado.');
    }
}

checkDatabase();
