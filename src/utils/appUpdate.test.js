import {
  buildCacheBustedUrl,
  isChunkLoadError,
  isNewerRemoteVersion,
} from './appUpdate';

describe('appUpdate helpers', () => {
  test('isNewerRemoteVersion detects version changes safely', () => {
    expect(isNewerRemoteVersion('1000', { version: '2000' })).toBe(true);
    expect(isNewerRemoteVersion('1000', { version: '1000' })).toBe(false);
    expect(isNewerRemoteVersion('', { version: '2000' })).toBe(false);
    expect(isNewerRemoteVersion('1000', null)).toBe(false);
    expect(isNewerRemoteVersion('1000', {})).toBe(false);
  });

  test('buildCacheBustedUrl preserves HashRouter path while busting index.html cache', () => {
    const res = buildCacheBustedUrl(
      'https://nosrey.github.io/inventario-local/#/cashier',
      '1798041000000'
    );
    expect(res).toBe('https://nosrey.github.io/inventario-local/?_v=1798041000000#/cashier');

    const res2 = buildCacheBustedUrl(
      'https://nosrey.github.io/inventario-local/?_v=111#/inventory',
      '222'
    );
    expect(res2).toBe('https://nosrey.github.io/inventario-local/?_v=222#/inventory');
  });

  test('isChunkLoadError identifies Webpack lazy chunk failures', () => {
    const err1 = new Error('Loading chunk 583 failed.');
    err1.name = 'ChunkLoadError';
    expect(isChunkLoadError(err1)).toBe(true);
    expect(isChunkLoadError(new Error('Loading CSS chunk 23 failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Network timeout'))).toBe(false);
  });
});
