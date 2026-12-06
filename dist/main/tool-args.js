// Provider compatibility boundary: decode schema containers, then serialize back to wire JSON.
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseToolArgs(raw, schema = {}) {
  let parsed;
  try { parsed = JSON.parse(raw || '{}'); } catch { return null; }
  if (!object(parsed)) return null;
  const out = { ...parsed };
  const props = object(schema.properties) ? schema.properties : {};
  for (const [name, value] of Object.entries(out)) {
    const prop = Object.hasOwn(props, name) ? props[name] : undefined;
    if (!object(prop) || (prop.type !== 'object' && prop.type !== 'array')) continue;
    let decoded = value;
    if (typeof value === 'string') {
      try { decoded = JSON.parse(value); } catch { return null; }
    }
    if (prop.type === 'object' ? !object(decoded) : !Array.isArray(decoded)) return null;
    out[name] = decoded;
  }
  return out;
}
