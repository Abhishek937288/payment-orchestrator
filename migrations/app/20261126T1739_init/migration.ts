#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/3f88bdebd36de34d8eeab530498fcbe53b561f5accd376bcd7b991a52aa254cc/contract';
import endContract from '../../snapshots/3f88bdebd36de34d8eeab530498fcbe53b561f5accd376bcd7b991a52aa254cc/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  fn,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<never, End> {
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createSchema({ schema: 'public' }),
      this.createTable({
        schema: 'public',
        table: 'idempotency_keys',
        columns: [
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('key', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('merchant_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('request_hash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('response_body', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('response_code', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['merchant_id', 'key']),
          checkExpression(
            'idempotency_keys_status_check_d625c9f0',
            sql`"status" IN ('in_progress', 'completed')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'ledger_entries',
        columns: [
          col('amount', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('currency', 'character(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 3 } },
          }),
          col('event_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('merchant_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payment_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'ledger_entries_type_check_451bee1c',
            sql`"type" IN ('charge', 'refund')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'merchants',
        columns: [
          col('api_key_hash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('webhook_data_key_enc', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('webhook_secret_enc', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('webhook_url', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'outbox',
        columns: [
          col('aggregate_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('event_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('event_type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('payload', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('published', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'payments',
        columns: [
          col('amount', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('currency', 'character(3)', {
            notNull: true,
            codecRef: { codecId: 'sql/char@1', typeParams: { length: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('merchant_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('metadata', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('provider', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('provider_payment_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updated_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('version', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'payments_provider_check_77faa4a3',
            sql`"provider" IN ('razorpay', 'stripe')`,
          ),
          checkExpression(
            'payments_status_check_96c5ba66',
            sql`"status" IN ('created', 'authorized', 'captured', 'failed', 'refunded')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'provider_configs',
        columns: [
          col('credentials_enc', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('data_key_enc', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('is_active', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('key_hint', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('merchant_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('priority', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('provider', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'provider_configs_provider_check_77faa4a3',
            sql`"provider" IN ('razorpay', 'stripe')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'provider_webhook_events',
        columns: [
          col('payload', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('provider', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('provider_event_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('received_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['provider', 'provider_event_id']),
          checkExpression(
            'provider_webhook_events_provider_check_77faa4a3',
            sql`"provider" IN ('razorpay', 'stripe')`,
          ),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'webhook_deliveries',
        columns: [
          col('attempt', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('created_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('event_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('last_error', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('last_status_code', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('merchant_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('next_retry_at', 'timestamptz(3)', {
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
          col('payload', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('state', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updated_at', 'timestamptz(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamptz-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [
          primaryKey(['id']),
          checkExpression(
            'webhook_deliveries_state_check_566e136e',
            sql`"state" IN ('pending', 'delivered', 'retrying', 'failed')`,
          ),
        ],
      }),
      this.addUnique({
        schema: 'public',
        table: 'ledger_entries',
        constraint: 'ledger_entries_event_id_key',
        columns: ['event_id'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'merchants',
        constraint: 'merchants_api_key_hash_key',
        columns: ['api_key_hash'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'outbox',
        constraint: 'outbox_event_id_key',
        columns: ['event_id'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'provider_configs',
        constraint: 'provider_configs_merchant_id_provider_key',
        columns: ['merchant_id', 'provider'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'webhook_deliveries',
        constraint: 'webhook_deliveries_event_id_merchant_id_key',
        columns: ['event_id', 'merchant_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'idempotency_keys',
        index: 'idempotency_keys_merchant_id_idx_92be5ce7',
        columns: ['merchant_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ledger_entries',
        index: 'ledger_entries_merchant_id_idx_92be5ce7',
        columns: ['merchant_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'ledger_entries',
        index: 'ledger_entries_payment_id_idx_7931cf41',
        columns: ['payment_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'outbox',
        index: 'outbox_aggregate_id_idx_e07a2b46',
        columns: ['aggregate_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'outbox',
        index: 'outbox_published_id_idx_015420df',
        columns: ['published', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_merchant_id_idx_92be5ce7',
        columns: ['merchant_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'payments',
        index: 'payments_status_idx_e98638ab',
        columns: ['status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'provider_configs',
        index: 'provider_configs_merchant_id_idx_92be5ce7',
        columns: ['merchant_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'webhook_deliveries',
        index: 'webhook_deliveries_merchant_id_idx_92be5ce7',
        columns: ['merchant_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'webhook_deliveries',
        index: 'webhook_deliveries_state_next_retry_at_idx_236923e4',
        columns: ['state', 'next_retry_at'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'idempotency_keys',
        foreignKey: {
          name: 'idempotency_keys_merchant_id_fkey',
          columns: ['merchant_id'],
          references: { schema: 'public', table: 'merchants', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ledger_entries',
        foreignKey: {
          name: 'ledger_entries_payment_id_fkey',
          columns: ['payment_id'],
          references: { schema: 'public', table: 'payments', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ledger_entries',
        foreignKey: {
          name: 'ledger_entries_merchant_id_fkey',
          columns: ['merchant_id'],
          references: { schema: 'public', table: 'merchants', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'payments',
        foreignKey: {
          name: 'payments_merchant_id_fkey',
          columns: ['merchant_id'],
          references: { schema: 'public', table: 'merchants', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'provider_configs',
        foreignKey: {
          name: 'provider_configs_merchant_id_fkey',
          columns: ['merchant_id'],
          references: { schema: 'public', table: 'merchants', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'webhook_deliveries',
        foreignKey: {
          name: 'webhook_deliveries_merchant_id_fkey',
          columns: ['merchant_id'],
          references: { schema: 'public', table: 'merchants', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
