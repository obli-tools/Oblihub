import yaml from 'js-yaml';
import { dangerousCapability, dangerousHostPath } from './containerGuard';

// ─── Compose files written by an access key ──────────────────────────────────
//
// A key that writes a compose file could otherwise hand itself the host: a privileged service, the
// host's network / PID / IPC namespaces, the Docker socket or the host's root mounted in. Refused,
// whatever the key's rights (the owner can still write such a stack by hand):
//   privileged, network_mode / pid / ipc / userns_mode / uts / cgroup: host, network_mode
//   service:/container: of a container outside the stack, dangerous cap_add, devices other than GPUs,
//   security_opt *unconfined*, bind mounts of host-root paths (short or long syntax, top-level volumes
//   with a bind device), `include` / `extends` from another file (they pull in what is not reviewed).
// An unparsable file is refused (fail closed).

const GPU_DEVICE_RE = /^\/dev\/(nvidia[\w-]*|dri(\/.*)?|kfd)(:|$)/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function volumeSource(v: unknown): { type: string; source: string } | null {
  if (typeof v === 'string') {
    // short syntax: [SOURCE:]TARGET[:MODE]; a source starting with / . ~ or $ is a host path.
    const parts = v.split(':');
    if (parts.length < 2) return null;
    const src = parts[0];
    if (/^[/.~$]/.test(src)) return { type: 'bind', source: src };
    return { type: 'volume', source: src };
  }
  if (isObj(v)) return { type: String(v.type ?? 'volume'), source: String(v.source ?? '') };
  return null;
}

/**
 * What an agent could write as a host path: ~, ./.. relative paths, variables, and any absolute
 * path unless the previous version of the file already mounted it (`known`): a key creates stacks
 * with named volumes or paths inside the stack folder, never a new host directory.
 */
function suspiciousHostPath(src: string, known: ReadonlySet<string>): string | null {
  if (/\$/.test(src)) return 'a host path built from a variable';
  if (src.startsWith('~')) return 'a host path under a home directory';
  if (src.startsWith('.')) {
    // Relative to the stack folder: fine unless it climbs out of it.
    const norm = src.replace(/\\/g, '/').split('/').filter(Boolean);
    let depth = 0;
    for (const seg of norm) {
      if (seg === '..') depth--;
      else if (seg !== '.') depth++;
      if (depth < 0) return 'a relative path that leaves the stack folder';
    }
    return null;
  }
  if (dangerousHostPath(src)) return `host path ${src}`;
  if (src.startsWith('/') && !known.has(src.replace(/\/+$/, ''))) return `absolute host path ${src} (use a named volume or a ./path inside the stack)`;
  return null;
}

/** Absolute bind sources of a compose text (the ones an edit may keep). */
function absoluteSources(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  let doc: unknown;
  try { doc = yaml.load(text, { schema: yaml.JSON_SCHEMA }); } catch { return out; }
  if (!isObj(doc)) return out;
  for (const raw of Object.values(isObj(doc.services) ? doc.services : {})) {
    if (!isObj(raw)) continue;
    for (const v of Array.isArray(raw.volumes) ? raw.volumes : []) {
      const vs = volumeSource(v);
      if (vs?.type === 'bind' && vs.source.startsWith('/') && !dangerousHostPath(vs.source)) out.add(vs.source.replace(/\/+$/, ''));
    }
  }
  for (const v of Object.values(isObj(doc.volumes) ? doc.volumes : {})) {
    if (isObj(v) && isObj(v.driver_opts) && typeof v.driver_opts.device === 'string' && v.driver_opts.device.startsWith('/') && !dangerousHostPath(v.driver_opts.device)) {
      out.add(v.driver_opts.device.replace(/\/+$/, ''));
    }
  }
  return out;
}

/** Problems of a compose text written by a key (empty = accepted). Pure (exported for the tests). */
export function composeProblems(text: string, previous?: string | null): string[] {
  const known = absoluteSources(previous);
  let doc: unknown;
  try { doc = yaml.load(text, { schema: yaml.JSON_SCHEMA }); } catch (err) {
    return [`the compose file does not parse: ${(err as Error).message.split('\n')[0]}`];
  }
  if (!isObj(doc)) return ['the compose file must be a mapping'];
  const out: string[] = [];
  if ('include' in doc) out.push('`include` is not allowed');
  const services = isObj(doc.services) ? doc.services : {};
  const names = new Set(Object.keys(services));
  for (const [name, raw] of Object.entries(services)) {
    if (!isObj(raw)) continue;
    const s = raw;
    const at = `service ${name}`;
    if (s.privileged === true || s.privileged === 'true') out.push(`${at}: privileged`);
    for (const f of ['network_mode', 'pid', 'ipc', 'userns_mode', 'uts', 'cgroup']) {
      const v = s[f];
      if (typeof v !== 'string') continue;
      if (v === 'host') out.push(`${at}: ${f}: host`);
      const m = /^(service|container):(.+)$/.exec(v);
      if (m && (m[1] === 'container' || !names.has(m[2]))) out.push(`${at}: ${f}: ${v} (outside this stack)`);
    }
    if ('extends' in s) out.push(`${at}: \`extends\` is not allowed`);
    for (const cap of Array.isArray(s.cap_add) ? s.cap_add : []) if (typeof cap === 'string' && dangerousCapability(cap)) out.push(`${at}: cap_add ${cap}`);
    for (const d of Array.isArray(s.devices) ? s.devices : []) {
      const path = typeof d === 'string' ? d : isObj(d) ? String(d.source ?? '') : '';
      if (path && !GPU_DEVICE_RE.test(path)) out.push(`${at}: device ${path}`);
    }
    for (const o of Array.isArray(s.security_opt) ? s.security_opt : []) if (typeof o === 'string' && /unconfined/i.test(o)) out.push(`${at}: security_opt ${o}`);
    for (const v of Array.isArray(s.volumes) ? s.volumes : []) {
      const vs = volumeSource(v);
      if (!vs || vs.type !== 'bind') continue;
      const why = suspiciousHostPath(vs.source, known);
      if (why) out.push(`${at}: volume ${why}`);
    }
    if (s.volumes_from !== undefined) out.push(`${at}: volumes_from is not allowed`);
  }
  const volumes = isObj(doc.volumes) ? doc.volumes : {};
  for (const [name, v] of Object.entries(volumes)) {
    if (!isObj(v) || !isObj(v.driver_opts)) continue;
    const o = v.driver_opts as Obj;
    const dev = typeof o.device === 'string' ? o.device : '';
    if (/bind/.test(String(o.o ?? '')) || String(o.type ?? '') === 'none') {
      const why = dev ? suspiciousHostPath(dev, known) : 'a bind volume without a device';
      if (why) out.push(`volume ${name}: ${why}`);
    }
  }
  return [...new Set(out)];
}
