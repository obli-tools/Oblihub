import type { Knex } from 'knex';

/**
 * Access keys for AI agents (MCP) — docs/ai-access-keys.md (local, not versioned).
 *
 * - ai_access_keys: one key (bearer `ohk_<id>_<43>`, only sha256 stored) or connector (OAuth client).
 *   Rights (`scopes`), approvals asked per key, perimeter modes (stacks / engines / domains), allowed
 *   addresses, the Obligate MFA epoch of an og_ creator at creation (credentials-changed), lifecycle.
 * - Perimeter links: selected stacks, selected engines, managed stacks and proxy hosts the key created.
 * - ai_key_audit: every call made with a key (surface, action, target, address, outcome).
 * - users: local TOTP (secret encrypted with utils/crypto, last accepted step = replay guard).
 * - banned_ips.source_type: + 'ai-keys' (the bans of the key surfaces share the global ban list).
 * - permission ai_keys:create (admins hold it by role).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('ai_access_keys', (t) => {
    t.increments('id').primary();
    t.integer('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.string('name', 100).notNullable();
    t.string('kind', 16).notNullable().defaultTo('key');
    t.string('oauth_client_id', 64).nullable().unique();
    t.string('oauth_secret_hash', 64).nullable();
    t.string('token_hash', 64).notNullable();
    t.string('prefix', 64).notNullable();
    t.jsonb('scopes').notNullable().defaultTo('[]');
    t.jsonb('approvals').notNullable().defaultTo('[]');
    t.string('stack_scope', 16).notNullable().defaultTo('selected');
    t.string('engine_scope', 16).notNullable().defaultTo('selected');
    t.string('domain_scope', 16).notNullable().defaultTo('selected');
    t.jsonb('domains').notNullable().defaultTo('[]');
    t.jsonb('allowed_ips').notNullable().defaultTo('[]');
    t.bigInteger('obligate_mfa_epoch').nullable();
    t.timestamp('expires_at', { useTz: true }).nullable();
    t.timestamp('revoked_at', { useTz: true }).nullable();
    t.string('revoked_reason', 200).nullable();
    t.timestamp('last_used_at', { useTz: true }).nullable();
    t.string('last_used_ip', 64).nullable();
    t.timestamps(true, true);
    t.index(['user_id']);
  });

  await knex.schema.createTable('ai_access_key_stacks', (t) => {
    t.integer('key_id').notNullable().references('id').inTable('ai_access_keys').onDelete('CASCADE');
    t.integer('stack_id').notNullable().references('id').inTable('stacks').onDelete('CASCADE');
    t.primary(['key_id', 'stack_id']);
  });
  await knex.schema.createTable('ai_access_key_managed_stacks', (t) => {
    t.integer('key_id').notNullable().references('id').inTable('ai_access_keys').onDelete('CASCADE');
    t.integer('managed_stack_id').notNullable().references('id').inTable('managed_stacks').onDelete('CASCADE');
    t.primary(['key_id', 'managed_stack_id']);
  });
  await knex.schema.createTable('ai_access_key_engines', (t) => {
    t.integer('key_id').notNullable().references('id').inTable('ai_access_keys').onDelete('CASCADE');
    t.integer('engine_id').notNullable().references('id').inTable('docker_engines').onDelete('CASCADE');
    t.primary(['key_id', 'engine_id']);
  });
  await knex.schema.createTable('ai_access_key_proxy_hosts', (t) => {
    t.integer('key_id').notNullable().references('id').inTable('ai_access_keys').onDelete('CASCADE');
    t.integer('proxy_host_id').notNullable().references('id').inTable('proxy_hosts').onDelete('CASCADE');
    t.primary(['key_id', 'proxy_host_id']);
  });

  await knex.schema.createTable('ai_key_audit', (t) => {
    t.bigIncrements('id').primary();
    t.integer('key_id').nullable().references('id').inTable('ai_access_keys').onDelete('SET NULL');
    t.integer('user_id').nullable().references('id').inTable('users').onDelete('SET NULL');
    t.timestamp('at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.string('ip', 64).nullable();
    t.string('surface', 16).notNullable();
    t.string('action', 200).notNullable();
    t.string('target', 300).nullable();
    t.integer('status').nullable();
    t.string('outcome', 32).notNullable();
    t.jsonb('details').nullable();
    t.index(['key_id', 'at']);
    t.index(['at']);
  });

  const addUserCol = async (col: string, fn: (t: Knex.AlterTableBuilder) => void) => {
    if (!(await knex.schema.hasColumn('users', col))) await knex.schema.alterTable('users', fn);
  };
  await addUserCol('totp_secret', (t) => { t.text('totp_secret').nullable(); });
  await addUserCol('totp_pending_secret', (t) => { t.text('totp_pending_secret').nullable(); });
  await addUserCol('totp_enabled', (t) => { t.boolean('totp_enabled').notNullable().defaultTo(false); });
  await addUserCol('totp_last_step', (t) => { t.bigInteger('totp_last_step').nullable(); });

  // knex enu() = a CHECK constraint: replace it with the new list.
  await knex.raw('ALTER TABLE banned_ips DROP CONSTRAINT IF EXISTS banned_ips_source_type_check');
  await knex.raw("ALTER TABLE banned_ips ADD CONSTRAINT banned_ips_source_type_check CHECK (source_type IN ('honeypot-path', 'honeypot-acl', 'manual', 'obliguard-sync', 'ai-keys'))");

  const perm = { key: 'ai_keys:create', category: 'system', label: 'Create AI access keys (MCP)', default_admin: true, default_user: false, default_viewer: false };
  if (!(await knex('permissions').where({ key: perm.key }).first())) await knex('permissions').insert(perm);
  const adminRole = await knex('roles').where({ name: 'admin' }).first();
  if (adminRole) {
    await knex('role_permissions').insert({ role_id: adminRole.id, permission_key: perm.key, granted: true }).onConflict(['role_id', 'permission_key']).ignore();
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex('role_permissions').where({ permission_key: 'ai_keys:create' }).delete();
  await knex('permissions').where({ key: 'ai_keys:create' }).delete();
  await knex('banned_ips').where({ source_type: 'ai-keys' }).delete();
  await knex.raw('ALTER TABLE banned_ips DROP CONSTRAINT IF EXISTS banned_ips_source_type_check');
  await knex.raw("ALTER TABLE banned_ips ADD CONSTRAINT banned_ips_source_type_check CHECK (source_type IN ('honeypot-path', 'honeypot-acl', 'manual', 'obliguard-sync'))");
  for (const col of ['totp_last_step', 'totp_enabled', 'totp_pending_secret', 'totp_secret']) {
    if (await knex.schema.hasColumn('users', col)) await knex.schema.alterTable('users', (t) => { t.dropColumn(col); });
  }
  for (const table of ['ai_key_audit', 'ai_access_key_proxy_hosts', 'ai_access_key_engines', 'ai_access_key_managed_stacks', 'ai_access_key_stacks', 'ai_access_keys']) {
    await knex.schema.dropTableIfExists(table);
  }
}
