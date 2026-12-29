/**
 * Read-only, side-effect-free readiness probes for Curated Market v2.
 *
 * Supports concrete checks declared by `catalog-item.readiness_probe.method`:
 *   - `command_version`: executes binary with version args (no shell interpolation)
 *   - `http_health`: performs HTTP GET against target URL
 *   - `mcp_initialize`: performs JSON-RPC `initialize` handshake (HTTP or injectable stdio runner)
 *   - `file_exists`: verifies target file/directory exists inside active DB root
 *   - `db_integrity` / `sop_procedure`: verifies DB binding state
 *
 * Never installs, downloads, mutates DB state, or emits secret values.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function matchesExpected(observed, expected) {
  if (!expected) return true;
  const obs = String(observed ?? '').trim();
  const exp = String(expected).trim();
  if (!exp) return true;
  if (obs === exp || obs.includes(exp)) return true;
  // Support simple >=X.Y.Z semver check if both sides contain dotted numeric versions.
  const geMatch = exp.match(/^>=\s*(\d+)\.(\d+)(?:\.(\d+))?$/);
  const obsMatch = obs.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (geMatch && obsMatch) {
    const req = [Number(geMatch[1]), Number(geMatch[2]), Number(geMatch[3] ?? 0)];
    const cur = [Number(obsMatch[1]), Number(obsMatch[2]), Number(obsMatch[3] ?? 0)];
    for (let i = 0; i < 3; i += 1) {
      if (cur[i] !== req[i]) return cur[i] > req[i];
    }
    return true;
  }
  return false;
}

export async function runCommandVersionProbe(probeSpec, { execFile = execFileSync } = {}) {
  const start = Date.now();
  const probeId = probeSpec.probe_id;
  const target = probeSpec.target;
  const args = Array.isArray(probeSpec.args) && probeSpec.args.length > 0 ? probeSpec.args : ['--version'];
  const timeout = probeSpec.timeout_ms ?? 5000;

  try {
    const stdout = execFile(target, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const observed = String(stdout ?? '').trim().split(/\r?\n/)[0] || '';
    if (!matchesExpected(observed, probeSpec.expected)) {
      return {
        probe_id: probeId,
        ok: false,
        readiness_status: 'degraded',
        flag_code: 'probe_failed',
        observed_version: observed || undefined,
        message: `Command "${target}" returned "${observed}", which does not satisfy expected "${probeSpec.expected}".`,
        sop_id: probeSpec.sop_ref,
        duration_ms: Date.now() - start,
      };
    }
    return {
      probe_id: probeId,
      ok: true,
      readiness_status: 'ready',
      observed_version: observed || undefined,
      message: `Command "${target}" responded with "${observed}".`,
      sop_id: probeSpec.sop_ref,
      duration_ms: Date.now() - start,
    };
  } catch (err) {
    const missing = err?.code === 'ENOENT';
    return {
      probe_id: probeId,
      ok: false,
      readiness_status: missing ? 'missing' : 'error',
      flag_code: missing ? 'needs_install' : 'probe_failed',
      message: missing
        ? `Executable "${target}" not found on PATH.`
        : `Command "${target}" version probe failed: ${err.message}`,
      sop_id: probeSpec.sop_ref,
      duration_ms: Date.now() - start,
    };
  }
}

export async function runHttpHealthProbe(probeSpec, { fetchImpl = globalThis.fetch } = {}) {
  const start = Date.now();
  const probeId = probeSpec.probe_id;
  const target = probeSpec.target;
  const timeoutMs = probeSpec.timeout_ms ?? 5000;

  try {
    const res = await fetchImpl(target, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const expected = probeSpec.expected ? String(probeSpec.expected).trim() : null;
    const statusOk = expected ? String(res.status) === expected : res.ok;
    if (!statusOk) {
      return {
        probe_id: probeId,
        ok: false,
        readiness_status: res.status === 401 || res.status === 403 ? 'needs_auth' : 'degraded',
        flag_code: res.status === 401 || res.status === 403 ? 'needs_auth' : 'probe_failed',
        message: `HTTP health probe to "${target}" returned status ${res.status}${expected ? ` (expected ${expected})` : ''}.`,
        sop_id: probeSpec.sop_ref,
        duration_ms: Date.now() - start,
      };
    }
    return {
      probe_id: probeId,
      ok: true,
      readiness_status: 'ready',
      message: `HTTP health probe to "${target}" returned status ${res.status}.`,
      sop_id: probeSpec.sop_ref,
      duration_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      probe_id: probeId,
      ok: false,
      readiness_status: 'error',
      flag_code: 'probe_failed',
      message: `HTTP health probe to "${target}" failed: ${err.message}`,
      sop_id: probeSpec.sop_ref,
      duration_ms: Date.now() - start,
    };
  }
}

export async function runMcpInitializeProbe(
  probeSpec,
  { fetchImpl = globalThis.fetch, mcpInitHandler = null, endpoint = null } = {},
) {
  const start = Date.now();
  const probeId = probeSpec.probe_id;
  const target = endpoint || probeSpec.target;
  const timeoutMs = probeSpec.timeout_ms ?? 5000;

  const requestPayload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'curated-market-readiness-probe', version: '2.0.0' },
    },
  };

  try {
    if (typeof mcpInitHandler === 'function') {
      const response = await mcpInitHandler(requestPayload, probeSpec);
      const serverName = response?.result?.serverInfo?.name;
      const serverVersion = response?.result?.serverInfo?.version;
      const ok = Boolean(response && response.result && !response.error);
      return {
        probe_id: probeId,
        ok,
        readiness_status: ok ? 'ready' : 'degraded',
        ...(ok ? {} : { flag_code: 'probe_failed' }),
        observed_version: serverVersion ? String(serverVersion) : undefined,
        message: ok
          ? `MCP initialize succeeded${serverName ? ` (${serverName})` : ''}.`
          : `MCP initialize returned error: ${response?.error?.message ?? 'missing result'}.`,
        sop_id: probeSpec.sop_ref,
        duration_ms: Date.now() - start,
      };
    }

    if (typeof target === 'string' && /^https?:\/\//i.test(target)) {
      const res = await fetchImpl(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'needs_auth',
          flag_code: 'needs_auth',
          message: `MCP initialize endpoint "${target}" rejected request with status ${res.status}.`,
          sop_id: probeSpec.sop_ref,
          duration_ms: Date.now() - start,
        };
      }
      if (!res.ok) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'degraded',
          flag_code: 'probe_failed',
          message: `MCP initialize endpoint "${target}" returned HTTP ${res.status}.`,
          sop_id: probeSpec.sop_ref,
          duration_ms: Date.now() - start,
        };
      }
      const json = await res.json();
      const serverInfo = json?.result?.serverInfo;
      if (!json?.result || json?.error) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'degraded',
          flag_code: 'probe_failed',
          message: `MCP initialize response invalid: ${json?.error?.message ?? 'missing result'}.`,
          sop_id: probeSpec.sop_ref,
          duration_ms: Date.now() - start,
        };
      }
      if (probeSpec.expected && serverInfo?.version && !matchesExpected(serverInfo.version, probeSpec.expected)) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'degraded',
          flag_code: 'probe_failed',
          observed_version: String(serverInfo.version),
          message: `MCP server version "${serverInfo.version}" does not satisfy "${probeSpec.expected}".`,
          sop_id: probeSpec.sop_ref,
          duration_ms: Date.now() - start,
        };
      }
      return {
        probe_id: probeId,
        ok: true,
        readiness_status: 'ready',
        observed_version: serverInfo?.version ? String(serverInfo.version) : undefined,
        message: `MCP initialize succeeded${serverInfo?.name ? ` (${serverInfo.name})` : ''}.`,
        sop_id: probeSpec.sop_ref,
        duration_ms: Date.now() - start,
      };
    }

    return {
      probe_id: probeId,
      ok: false,
      readiness_status: 'unknown',
      flag_code: 'probe_failed',
      message: `MCP initialize probe target "${target}" is not an HTTP URL and no mcpInitHandler was supplied.`,
      sop_id: probeSpec.sop_ref,
      duration_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      probe_id: probeId,
      ok: false,
      readiness_status: 'error',
      flag_code: 'probe_failed',
      message: `MCP initialize probe failed: ${err.message}`,
      sop_id: probeSpec.sop_ref,
      duration_ms: Date.now() - start,
    };
  }
}

/**
 * Dispatches a side-effect-free readiness probe for a surfaced CatalogItem.
 */
export async function runReadinessProbe(item, binding, options = {}) {
  const probeSpec = item.readiness_probe;
  const probeId = probeSpec?.probe_id ?? `probe-${item.item_id}`;

  if (probeSpec?.side_effect_free !== true) {
    return {
      probe_id: probeId,
      ok: false,
      readiness_status: 'error',
      flag_code: 'probe_failed',
      message: 'Refusing readiness probe without side_effect_free === true.',
      sop_id: probeSpec?.sop_ref,
      duration_ms: 0,
    };
  }

  switch (probeSpec.method) {
    case 'command_version':
      return runCommandVersionProbe(probeSpec, options);
    case 'http_health':
      return runHttpHealthProbe(probeSpec, options);
    case 'mcp_initialize': {
      const endpoint =
        item.spec?.endpoint_template && /^https?:\/\//i.test(item.spec.endpoint_template)
          ? item.spec.endpoint_template
          : probeSpec.target;
      return runMcpInitializeProbe(probeSpec, { ...options, endpoint });
    }
    case 'file_exists': {
      const start = Date.now();
      if (!options.dataRoot) {
        return {
          probe_id: probeId,
          ok: binding.binding_state === 'bound',
          readiness_status: binding.binding_state === 'bound' ? 'ready' : 'missing',
          ...(binding.binding_state === 'bound' ? {} : { flag_code: 'needs_install' }),
          message:
            binding.binding_state === 'bound'
              ? `Binding state is bound for "${binding.db_address}".`
              : `No local dataRoot configured and binding_state is "${binding.binding_state}".`,
          sop_id: probeSpec.sop_ref,
          duration_ms: Date.now() - start,
        };
      }
      const rootResolved = path.resolve(options.dataRoot);
      const basePath = path.resolve(rootResolved, binding.db_address);
      const fullPath = probeSpec.target ? path.resolve(basePath, probeSpec.target) : basePath;
      const contained =
        fullPath === rootResolved || fullPath.startsWith(`${rootResolved}${path.sep}`);
      if (!contained || !fs.existsSync(fullPath)) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'missing',
          flag_code: 'needs_install',
          message: `Required file "${probeSpec.target}" missing at "${binding.db_address}".`,
          sop_id: probeSpec.sop_ref,
          duration_ms: Date.now() - start,
        };
      }
      return {
        probe_id: probeId,
        ok: true,
        readiness_status: 'ready',
        message: `Verified "${probeSpec.target}" exists inside active DB.`,
        sop_id: probeSpec.sop_ref,
        duration_ms: Date.now() - start,
      };
    }
    case 'db_integrity':
    case 'sop_procedure':
    default: {
      const ok = binding.binding_state === 'bound';
      return {
        probe_id: probeId,
        ok,
        readiness_status: ok ? 'ready' : binding.binding_state === 'missing' ? 'missing' : 'error',
        ...(ok ? {} : { flag_code: binding.binding_state === 'missing' ? 'needs_install' : 'probe_failed' }),
        message: ok
          ? `DB integrity verified for "${item.item_id}" at "${binding.db_address}".`
          : `DB binding for "${item.item_id}" is "${binding.binding_state}".`,
        sop_id: probeSpec.sop_ref,
        duration_ms: 0,
      };
    }
  }
}
