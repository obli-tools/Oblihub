import type { Knex } from 'knex';

/**
 * Per connector redirect URIs (AI clients other than Claude: ChatGPT, Le Chat, a LibreChat…).
 * NULL = the default list (Claude's callbacks, shared/src/aiKeys.ts), so existing connectors keep
 * working unchanged. Loopback stays allowed for every connector.
 */
export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn('ai_access_keys', 'oauth_redirect_uris')) return;
  await knex.schema.alterTable('ai_access_keys', (t) => {
    t.jsonb('oauth_redirect_uris').nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn('ai_access_keys', 'oauth_redirect_uris'))) return;
  await knex.schema.alterTable('ai_access_keys', (t) => {
    t.dropColumn('oauth_redirect_uris');
  });
}
