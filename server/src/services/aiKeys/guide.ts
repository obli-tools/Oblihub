// Guide served to AI agents by the MCP tool get_guide. Keep it in step with the tools of mcp.ts.

export const AI_KEY_GUIDE = `# Oblihub — guide for AI agents

Oblihub is a self-hosted Docker manager: it discovers the containers of one or several Docker
**engines**, groups them in **stacks** (compose projects), checks their images for updates and
applies them, deploys **managed stacks** (a compose file + a .env it stores) and publishes
containers through its reverse proxy (**proxy hosts**, with Let's Encrypt certificates).

## Your access key
- It acts as the Oblihub account that created it, with that account's **current** rights, limited
  by the key's rights and perimeter. It never has more rights than its creator.
- **Perimeter**: the stacks of the key (every stack its creator sees, or a selection plus the ones
  it created), the engines where it may create stacks, the domains under which it may publish.
  Anything outside does not exist for you: it answers "not found".
- Call \`whoami\` first: your rights, stacks, engines, domains and which actions wait for an approval.

## Ids
- A **stack** (\`stack_id\`) is what Oblihub discovered on an engine: its containers have a
  \`container_id\` (Oblihub's id, not Docker's). \`list_stacks\`, \`get_stack\`.
- A **managed stack** (\`managed_stack_id\`) is a compose file Oblihub stores and deploys. Once
  deployed, its containers also show up as a stack of the same name. \`list_managed_stacks\`,
  \`get_managed_stack\` (compose + .env; .env values masked unless the key may write them).

## Diagnosing ("there is a problem on stack X, check the logs and fix it")
1. \`get_stack\` (container states, update status, errors), \`get_container_logs\` (tail, since).
2. \`inspect_container\` (ports, mounts, networks, restart policy, env names).
3. Form a hypothesis and check it with the narrowest read possible (\`exec_command\`: \`cat\`,
   \`ls\`, \`env\`, \`wget -qO- localhost:PORT/health\`…; or \`shell_open\` for a session).
4. Fix: \`update_managed_stack\` (compose / .env) then \`managed_stack_action\` redeploy, or
   \`container_action\` restart, or \`update_stack\` (new image). Say what you change before you
   change it and keep a way back (the previous compose is in \`get_deploy_history\`; rollback).
5. Check the result (logs, state), then report what you found, what you changed, what is left.

## Priorities (a stack that makes room for another)
- A **Critical** stack is watched; an **Opportunistic** stack stops while one of the Critical stacks
  in its \`yields_to_stack_ids\` works, and resumes after \`idle_timeout_sec\` of quiet. The link is
  set on the Opportunistic stack, the activity signal on the Critical one.
- \`get_stack_resources\` then \`set_stack_resources\` (right compose.write). Signals: \`nginx-traffic\`
  (proxied requests), \`gpu-util\` (traffic OR GPU), \`nginx-and-gpu\` (GPU work that follows traffic),
  \`gpu-only\` (GPU work alone: jobs that do not come through the proxy). \`per_gpu\` (last two): only
  the stacks of the GPU in use yield.
- GPU work = the stack's own processes above 20 % of a GPU, read every 2 s, decided every 5 s. A
  loaded but idle model does not count. A job with quiet phases longer than the idle timeout lets the
  Opportunistic stack resume in the middle: raise the timeout above its longest quiet phase.
- Oblihub resumes only what it stopped itself. A container stopped by hand before the Critical stack
  started working stays stopped, and if you start it by hand meanwhile it runs until the next
  quiet-to-busy change.
- Yield settings touch no container. A change of priority, visible GPUs or caps may recreate the
  stack's containers: check that no job runs first, and tell the human.

## Deploying something new (when the key may create stacks)
1. \`list_engines\`: where you may create. \`create_managed_stack\` (name, compose, .env). Generate
   strong random secrets yourself in the .env (passwords, keys) and never print them back in clear.
2. \`managed_stack_action\` deploy, then follow \`get_managed_stack\` / \`get_deploy_history\` and
   the containers' logs until it runs.
3. Publish: \`publish_container\` (stack_id + container_id of the deployed stack, the domain(s) under
   your domains, the container port, Let's Encrypt). Then give the human the URL.

## Compose files you write
Refused whatever your rights: privileged services, \`network_mode\` / \`pid\` / \`ipc\` / \`userns_mode\`
host, dangerous \`cap_add\` (SYS_ADMIN, NET_ADMIN, ALL…), devices other than GPUs, \`security_opt\`
unconfined, \`include\` / \`extends\`, \`volumes_from\`, and host bind mounts other than \`./path\`
inside the stack folder (use named volumes) — an absolute path already in the previous version of
the file may stay. A refused file answers with the list of problems: fix them and retry.

## Console
- \`exec_command\` runs \`/bin/sh -c <command>\` in a container (timeout up to 120 s, output capped).
- \`shell_open\` → \`shell_send\` (types a line, returns what follows) / \`shell_read\` → \`shell_close\`.
  At most 3 shells per key, closed after 10 minutes without input or 60 minutes in all.
- Never in Oblihub's own containers, nor in host-level ones (privileged, host namespaces, host-root
  mounts): refused.

## Approvals
Some actions wait for the owner: the ones they protected on this key (console, compose writes,
deploy / power actions, proxy changes) and EVERY deletion. Such a call does not fail: it answers
\`approvalRequired\` with an \`approvalId\`. Tell the human exactly:
"Autoriser l'action avec un 2FA téléphone ou code via l'interface" and give the id; then follow it
with \`get_approval\`. Once approved, the action runs ONCE as it was asked, and \`get_approval\`
shows its result. Never retry an action to get around a pending or refused approval.

## Protections you must respect
- Never act on Oblihub itself (its stack, its database, its proxy): refused.
- Updates of a container flagged "excluded" are skipped by Oblihub: do not try to work around it.
- Do not create keys, approve requests, or touch users, teams, roles, settings or bans: not
  reachable with a key.
- Keep secrets out of your answers: name a variable, do not print its value.
`;
