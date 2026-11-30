import type { Knex } from 'knex';

/**
 * containers.runtime_state: the Docker state discovery last saw (running, paused, restarting,
 * exited, created, dead). `status` is the UPDATE status (up_to_date, update_available, unknown…):
 * the UI used it for the container's dot, so a running container never checked showed grey.
 * NULL until the next discovery pass.
 */
export async function up(knex: Knex): Promise<void> {
  const has = await knex.schema.hasColumn('containers', 'runtime_state');
  if (!has) {
    await knex.schema.alterTable('containers', (t) => {
      t.string('runtime_state', 16).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const has = await knex.schema.hasColumn('containers', 'runtime_state');
  if (has) {
    await knex.schema.alterTable('containers', (t) => {
      t.dropColumn('runtime_state');
    });
  }
}
