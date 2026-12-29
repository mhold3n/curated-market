/**
 * Zero-dependency Draft 2020-12 JSON Schema validator tailored to Curated Market v2 schemas.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SCHEMAS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../schemas',
);

export const SCHEMA_FILES = Object.freeze({
  whitelist: 'git-source-whitelist.schema.json',
  item: 'catalog-item.schema.json',
  wiring: 'db-wiring-config.schema.json',
  surface: 'catalog-surface.schema.json',
});

// Strict RFC 3339 date-time check (ISO 8601 date + 'T' + time + timezone offset/Z).
const RFC3339_DATE_TIME_RE =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function decodePointerSegment(segment) {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveRef(schemas, currentFile, ref) {
  const hashIdx = ref.indexOf('#');
  const filePart = hashIdx === -1 ? ref : ref.slice(0, hashIdx);
  const pointer = hashIdx === -1 ? '' : ref.slice(hashIdx + 1);
  const targetFile = filePart || currentFile;
  const doc = schemas[targetFile];
  if (!doc) {
    throw new Error(`Unresolved schema reference file: ${targetFile} (from ${ref})`);
  }
  if (!pointer || pointer === '/') return { file: targetFile, schema: doc };
  const parts = pointer
    .replace(/^\//, '')
    .split('/')
    .map(decodePointerSegment);
  let node = doc;
  for (const part of parts) {
    if (node == null || typeof node !== 'object' || !(part in node)) {
      throw new Error(`Unresolved JSON pointer ${ref} at segment "${part}"`);
    }
    node = node[part];
  }
  return { file: targetFile, schema: node };
}

function matchesType(value, expected) {
  switch (expected) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'null':
      return value === null;
    default:
      throw new Error(`Unsupported JSON Schema type: ${expected}`);
  }
}

function deepEqual(a, b) {
  return canonicalStringify(a) === canonicalStringify(b);
}

export function canonicalStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalStringify(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function validateNode(value, schema, schemas, currentFile, instancePath, errors) {
  if (typeof schema === 'boolean') {
    if (!schema) errors.push(`${instancePath}: disallowed by boolean schema false`);
    return;
  }

  if (schema.$ref) {
    const resolved = resolveRef(schemas, currentFile, schema.$ref);
    validateNode(value, resolved.schema, schemas, resolved.file, instancePath, errors);
  }

  if ('const' in schema && !deepEqual(value, schema.const)) {
    errors.push(`${instancePath}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(entry, value))) {
    errors.push(`${instancePath}: value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(value, t))) {
      errors.push(
        `${instancePath}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
      );
      return;
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${instancePath}: length ${value.length} is less than minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${instancePath}: length ${value.length} exceeds maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${instancePath}: value ${JSON.stringify(value)} does not match pattern ${schema.pattern}`);
      }
    }
    if (schema.format === 'date-time' && (!RFC3339_DATE_TIME_RE.test(value) || Number.isNaN(Date.parse(value)))) {
      errors.push(`${instancePath}: value ${JSON.stringify(value)} is not a valid RFC 3339 date-time`);
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${instancePath}: ${value} is less than minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${instancePath}: ${value} exceeds maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${instancePath}: array length ${value.length} is less than minItems ${schema.minItems}`);
    }
    if (schema.uniqueItems) {
      const seen = new Set();
      for (let i = 0; i < value.length; i += 1) {
        const key = canonicalStringify(value[i]);
        if (seen.has(key)) {
          errors.push(`${instancePath}[${i}]: duplicate item violates uniqueItems`);
        }
        seen.add(key);
      }
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        validateNode(value[i], schema.items, schemas, currentFile, `${instancePath}[${i}]`, errors);
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errors.push(`${instancePath}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = schema.properties ?? {};
    for (const [key, propVal] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        validateNode(propVal, props[key], schemas, currentFile, `${instancePath}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${instancePath}: unexpected additional property "${key}"`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateNode(
          propVal,
          schema.additionalProperties,
          schemas,
          currentFile,
          `${instancePath}.${key}`,
          errors,
        );
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (sub.if && sub.then) {
        const condErrors = [];
        validateNode(value, sub.if, schemas, currentFile, instancePath, condErrors);
        if (condErrors.length === 0) {
          validateNode(value, sub.then, schemas, currentFile, instancePath, errors);
        } else if (sub.else) {
          validateNode(value, sub.else, schemas, currentFile, instancePath, errors);
        }
      } else {
        validateNode(value, sub, schemas, currentFile, instancePath, errors);
      }
    }
  }
}

let cachedSchemasDir = null;
let cachedSchemas = null;

/**
 * Loads all v2 JSON Schemas from disk and verifies internal/cross-file $ref targets.
 */
export function loadSchemas(schemasDir = DEFAULT_SCHEMAS_DIR) {
  if (cachedSchemas && cachedSchemasDir === schemasDir) return cachedSchemas;
  const schemas = {};
  for (const fileName of Object.values(SCHEMA_FILES)) {
    const filePath = path.join(schemasDir, fileName);
    schemas[fileName] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }
  const walkRefs = (node, fileName) => {
    if (Array.isArray(node)) {
      for (const entry of node) walkRefs(entry, fileName);
    } else if (node !== null && typeof node === 'object') {
      if (typeof node.$ref === 'string') {
        resolveRef(schemas, fileName, node.$ref);
      }
      if (typeof node.pattern === 'string') {
        // Throws SyntaxError if invalid ECMA-262 regex.
        // eslint-disable-next-line no-new
        new RegExp(node.pattern);
      }
      for (const val of Object.values(node)) walkRefs(val, fileName);
    }
  };
  for (const [fileName, doc] of Object.entries(schemas)) {
    walkRefs(doc, fileName);
  }
  cachedSchemasDir = schemasDir;
  cachedSchemas = schemas;
  return schemas;
}

export function validateAgainstSchema(schemaFile, data, options = {}) {
  const schemas = loadSchemas(options.schemasDir ?? DEFAULT_SCHEMAS_DIR);
  const rootSchema = schemas[schemaFile];
  if (!rootSchema) {
    throw new Error(`Unknown schema file: ${schemaFile}`);
  }
  const targetSchema = options.defName ? rootSchema.$defs?.[options.defName] : rootSchema;
  if (!targetSchema) {
    throw new Error(`Unknown definition "${options.defName}" in ${schemaFile}`);
  }
  const errors = [];
  validateNode(data, targetSchema, schemas, schemaFile, '$', errors);
  return { valid: errors.length === 0, errors };
}

export function validateWhitelist(data, options) {
  return validateAgainstSchema(SCHEMA_FILES.whitelist, data, options);
}

export function validateGitSourceEntry(entry, options) {
  return validateAgainstSchema(SCHEMA_FILES.whitelist, entry, {
    ...options,
    defName: 'git_source_entry',
  });
}

export function validateCatalogItem(item, options) {
  return validateAgainstSchema(SCHEMA_FILES.item, item, options);
}

export function validateDbWiringConfig(config, options) {
  return validateAgainstSchema(SCHEMA_FILES.wiring, config, options);
}

export function validateCatalogSurface(surface, options) {
  return validateAgainstSchema(SCHEMA_FILES.surface, surface, options);
}
