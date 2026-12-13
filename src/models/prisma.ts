import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.ts';

const connectionString = process.env.DATABASE_URL;
if (!connectionString?.trim()) throw new Error('DATABASE_URL is required');

export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }, {
    schema: new URL(connectionString).searchParams.get('schema') ?? undefined,
  }),
});
