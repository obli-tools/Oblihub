import type { Knex } from 'knex';

/**
 * Per proxy host TLS profile + security headers.
 *
 * - tls_profile: 'modern' (default = the former fixed settings, nothing changes on existing hosts),
 *   'legacy-windows' (adds ECDHE-RSA CBC suites for Windows 7 / 2008 R2 / 2012 R2 Schannel), 'custom'.
 * - tls_protocols / tls_ciphers / tls_prefer_server_ciphers: only read for 'custom'.
 * - security_headers (jsonb): { frameOptions, contentTypeNosniff, referrerPolicy }, null = none.
 */
export async function up(knex: Knex): Promise<void> {
  const add = async (col: string, fn: (t: Knex.AlterTableBuilder) => void) => {
    if (!(await knex.schema.hasColumn('proxy_hosts', col))) await knex.schema.alterTable('proxy_hosts', fn);
  };
  await add('tls_profile', (t) => { t.string('tls_profile', 32).notNullable().defaultTo('modern'); });
  await add('tls_protocols', (t) => { t.jsonb('tls_protocols').nullable(); });
  await add('tls_ciphers', (t) => { t.text('tls_ciphers').nullable(); });
  await add('tls_prefer_server_ciphers', (t) => { t.boolean('tls_prefer_server_ciphers').nullable(); });
  await add('security_headers', (t) => { t.jsonb('security_headers').nullable(); });
}

export async function down(knex: Knex): Promise<void> {
  for (const col of ['security_headers', 'tls_prefer_server_ciphers', 'tls_ciphers', 'tls_protocols', 'tls_profile']) {
    if (await knex.schema.hasColumn('proxy_hosts', col)) await knex.schema.alterTable('proxy_hosts', (t) => { t.dropColumn(col); });
  }
}
