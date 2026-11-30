#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/11bb768c40cd08db680ab1e3055ec0a841c0e259245d467ecbc92b1b668e3318/contract';
import endContract from '../../snapshots/11bb768c40cd08db680ab1e3055ec0a841c0e259245d467ecbc92b1b668e3318/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/3f88bdebd36de34d8eeab530498fcbe53b561f5accd376bcd7b991a52aa254cc/contract';
import startContract from '../../snapshots/3f88bdebd36de34d8eeab530498fcbe53b561f5accd376bcd7b991a52aa254cc/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'payments',
        column: col('amount_refunded', 'int8', {
          notNull: true,
          default: lit('0'),
          codecRef: { codecId: 'pg/int8@1' },
        }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
