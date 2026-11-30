import type { Knex } from 'knex';

/**
 * Approvals of the actions of AI access keys. An action the key's owner protected (console,
 * compose, deploy, proxy — per key) or any deletion is filed here instead of running; the owner
 * approves it with a fresh second factor, and the server replays the exact request ONCE, as the key.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('ai_key_approvals', (t) => {
    t.increments('id').primary();
    t.integer('key_id').notNullable().references('id').inTable('ai_access_keys').onDelete('CASCADE');
    t.integer('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    // pending → approved → executed | failed ; pending → rejected | expired
    t.string('status', 16).notNullable().defaultTo('pending');
    t.string('category', 16).notNullable();
    t.string('method', 8).notNullable();
    t.string('path', 500).notNullable();
    t.jsonb('body').nullable();
    t.string('summary', 500).notNullable();
    t.string('ip', 64).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('decided_at', { useTz: true }).nullable();
    t.timestamp('executed_at', { useTz: true }).nullable();
    t.jsonb('result').nullable();
    t.text('error').nullable();
    t.index(['user_id', 'status']);
    t.index(['key_id', 'id']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('ai_key_approvals');
}
