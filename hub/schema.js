// 够用的 JSON Schema 子集校验器。
// 架构文档 §2.6 要求两处校验：中枢按 configSchema 校验适配器 config（失败拒绝加载），
// 适配器在 onAction 里按 payloadSchema 校验 payload（契约测试断言 4）。
// 不引第三方依赖，只支持本项目实际用到的关键字。

const SUPPORTED = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'default', 'minimum', 'maximum', 'minLength', 'maxLength',
  'version', 'description',
]);

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchType(value, expected) {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

// 返回 { ok, errors[], value } —— value 是填过 default 的副本，不改动传入对象。
export function validate(schema, input) {
  if (!schema || typeof schema !== 'object') return { ok: true, errors: [], value: input };
  const errors = [];
  const value = check(schema, input, errors, '', false);
  return { ok: errors.length === 0, errors, value };
}

// at 是当前路径（用于报错定位），required 表示该位置本身是否必填。
function check(schema, input, errors, at, required) {
  if (input === undefined) {
    if (schema.default !== undefined) return structuredClone(schema.default);
    if (required) errors.push(`${label(at)}: 缺少必填字段`);
    return undefined;
  }
  if (input === null) {
    if (required) errors.push(`${label(at)}: 不允许为 null`);
    return null;
  }

  if (schema.type && !matchType(input, schema.type)) {
    errors.push(`${label(at)}: 期望 ${schema.type}，实际 ${typeOf(input)}`);
    return input;
  }

  if (schema.enum && !schema.enum.includes(input)) {
    errors.push(`${label(at)}: 值 ${JSON.stringify(input)} 不在允许集合 [${schema.enum.join(', ')}]`);
  }

  if (schema.type === 'object') {
    const out = {};
    const props = schema.properties || {};
    const req = new Set(schema.required || []);
    for (const key of Object.keys(props)) {
      const v = check(props[key], input[key], errors, child(at, key), req.has(key));
      if (v !== undefined) out[key] = v;
    }
    for (const key of Object.keys(input)) {
      if (props[key]) continue;
      if (schema.additionalProperties === false) {
        errors.push(`${label(child(at, key))}: 不允许的额外字段`);
      } else {
        out[key] = input[key];
      }
    }
    return out;
  }

  if (schema.type === 'array') {
    if (!schema.items) return [...input];
    return input.map((v, i) => check(schema.items, v, errors, `${at}[${i}]`, false));
  }

  if (typeof input === 'number') {
    if (schema.minimum !== undefined && input < schema.minimum) {
      errors.push(`${label(at)}: ${input} 小于最小值 ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && input > schema.maximum) {
      errors.push(`${label(at)}: ${input} 大于最大值 ${schema.maximum}`);
    }
  }

  if (typeof input === 'string') {
    if (schema.minLength !== undefined && input.length < schema.minLength) {
      errors.push(`${label(at)}: 长度 ${input.length} 小于 ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && input.length > schema.maxLength) {
      errors.push(`${label(at)}: 长度 ${input.length} 大于 ${schema.maxLength}`);
    }
  }

  return input;
}

function child(at, key) { return at ? `${at}.${key}` : key; }
function label(at) { return at || '(root)'; }

export function assertSchemaShape(schema, where) {
  if (!schema || typeof schema !== 'object') return;
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED.has(key)) {
      throw new Error(`${where}: schema 用了本校验器不支持的关键字 "${key}"`);
    }
  }
  for (const key of Object.keys(schema.properties || {})) {
    assertSchemaShape(schema.properties[key], `${where}.properties.${key}`);
  }
  if (schema.items) assertSchemaShape(schema.items, `${where}.items`);
}
