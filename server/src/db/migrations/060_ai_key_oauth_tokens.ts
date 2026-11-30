import type { Knex } from 'knex';

/**
 * Claude connectors (AI access keys of kind 'connector', created by 058 with their OAuth client id
 * and secret hash): authorization codes (5 min, single use, PKCE S256), access tokens (1 h) and
 * rotating refresh tokens (60 days), sha256 only. `family` groups what one authorization produced: a
 * code or refresh token presented twice revokes its whole family.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw("ALTER TABLE ai_access_keys ADD CONSTRAINT ai_access_keys_kind CHECK (kind IN ('key', 'connector'))");
  await knex.raw("ALTER TABLE ai_access_keys ADD CONSTRAINT ai_access_keys_connector_client CHECK (kind = 'key' OR (oauth_client_id IS NOT NULL AND oauth_secret_hash IS NOT NULL))");
  await knex.schema.createTable('ai_key_oauth_tokens', (t) => {
    t.increments('id').primary();
    t.integer('key_id').notNullable().references('id').inTable('ai_access_keys').onDelete('CASCADE');
    t.string('kind', 8).notNullable();
    t.string('token_hash', 64).notNullable().unique();
    t.string('family', 36).notNullable();
    t.string('code_challenge', 128).nullable();
    t.text('redirect_uri').nullable();
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('used_at', { useTz: true }).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['key_id', 'kind']);
    t.index(['family']);
    t.index(['expires_at']);
  });
  await knex.raw("ALTER TABLE ai_key_oauth_tokens ADD CONSTRAINT ai_key_oauth_tokens_kind CHECK (kind IN ('code', 'access', 'refresh'))");
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('ai_key_oauth_tokens');
  await knex.raw('ALTER TABLE ai_access_keys DROP CONSTRAINT IF EXISTS ai_access_keys_connector_client');
  await knex.raw('ALTER TABLE ai_access_keys DROP CONSTRAINT IF EXISTS ai_access_keys_kind');
}
