const { PrismaClient } = require('@prisma/client');

const globalForPrisma = globalThis;

const prisma = globalForPrisma.__iatibetPrisma || new PrismaClient({
    log: process.env.PRISMA_LOG_QUERIES === 'true' ? ['query', 'error', 'warn'] : ['error', 'warn']
});

if (process.env.NODE_ENV !== 'production') {
    globalForPrisma.__iatibetPrisma = prisma;
}

module.exports = { prisma };
