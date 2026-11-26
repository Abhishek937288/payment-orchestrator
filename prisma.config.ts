import 'dotenv/config';
import { definePrismaConfig } from '@prisma/cli-engine';
import { defineConfig as ormConfig } from '@prisma/orm-postgres/config';

export default definePrismaConfig({
  orm: ormConfig({
    contract: './prisma/contract.prisma',
    db: {
      // Migrations use the direct Neon URL, not the pooler.
      connection: process.env['DIRECT_URL']!,
    },
  }),
});
