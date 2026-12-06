import assert from 'node:assert/strict';

export function packageContract(main, provider, assets) {
  assert.equal(main.cortico.kind, 'world'); assert.equal(provider.cortico.kind, 'provider');
  assert.equal(main.cortico.api, 6); assert.equal(provider.cortico.api, 6);
  assert.equal(provider.version, main.version, 'Two packages must use the same version');
  assert.equal(provider.dependencies?.[main.name], main.version, 'Provider needs an exact main-package dependency');
  assert.equal(main.dependencies?.koffi, '2.14.1');
  for (const pkg of [main, provider]) {
    assert.equal(pkg.cortico.webUiClient.replace(/^\.\//, ''), 'dist/webui.js');
    assert.equal(pkg.cortico.webUiStyle.replace(/^\.\//, ''), 'dist/webui.css');
  }
  if (assets) for (const extension of ['js', 'css']) {
    assert.deepEqual(assets['source.' + extension], assets['world.' + extension], 'World UI differs from source');
    assert.deepEqual(assets['source.' + extension], assets['provider.' + extension], 'Provider UI differs from source');
  }
  return true;
}
