import {
  buildVariantFullName,
  compareVariantLabels,
  deriveProductGroups,
  detectCommonPrefixAndLabels,
  matchesExactInventoryQuery,
  normalizeProductName,
  pickNextDistinctColor,
} from './productVariants';

describe('productVariants helpers', () => {
  test('normalizeProductName converts names to trimmed uppercase respecting Spanish characters', () => {
    expect(normalizeProductName('  esmalte   tiffany prueba 1  ')).toBe('ESMALTE TIFFANY PRUEBA 1');
    expect(normalizeProductName('uñas acrílicas')).toBe('UÑAS ACRÍLICAS');
  });

  test('buildVariantFullName combines group prefix and variant label in uppercase without duplicating prefix', () => {
    expect(buildVariantFullName('Esmalte Tiffany', 'Rojo M44')).toBe('ESMALTE TIFFANY ROJO M44');
    expect(buildVariantFullName('Esmalte Tiffany', 'M44')).toBe('ESMALTE TIFFANY M44');
    expect(buildVariantFullName('Esmalte Tiffany', 'Esmalte Tiffany M44')).toBe('ESMALTE TIFFANY M44');
    expect(buildVariantFullName('', 'Solo Nombre')).toBe('SOLO NOMBRE');
  });
  test('detectCommonPrefixAndLabels finds common prefix and generates clean labels sorted naturally', () => {
    const selected = [
      { docId: '10', id: 10, name: 'ESMALTE MASGLO T 10', price: 3.5, cost: 1.8 },
      { docId: '2', id: 2, name: 'ESMALTE MASGLO T 2', price: 3.5, cost: 1.8 },
      { docId: '1', id: 1, name: 'ESMALTE MASGLO T 1', price: 3.5, cost: 1.8 },
    ];

    const res = detectCommonPrefixAndLabels(selected);
    expect(res.suggestedGroupName).toBe('ESMALTE MASGLO T');
    expect(res.suggestedVariants.map((v) => v.variantLabel)).toEqual(['1', '2', '10']);
  });

  test('detectCommonPrefixAndLabels preserves existing variantLabel and handles distinct names cleanly', () => {
    const selected = [
      { docId: 'a', id: 1, name: 'LIMA DE UÑAS ROSA', variantLabel: 'Rosa Pastel', price: 2 },
      { docId: 'b', id: 2, name: 'LIMA DE UÑAS VERDE', price: 2 },
    ];

    const res = detectCommonPrefixAndLabels(selected);
    expect(res.suggestedGroupName).toBe('LIMA DE UÑAS');
    expect(res.suggestedVariants.map((v) => v.variantLabel)).toEqual(['ROSA PASTEL', 'VERDE']);
  });

  test('deriveProductGroups aggregates stock, available count, and price range per group', () => {
    const products = [
      { docId: 'p1', id: 1, name: 'Esmalte A', price: 3, groupId: 'g1', groupName: 'Esmaltes', groupDisplayMode: 'grouped', variantLabel: 'T-02' },
      { docId: 'p2', id: 2, name: 'Esmalte B', price: 4, groupId: 'g1', groupName: 'Esmaltes', groupDisplayMode: 'grouped', variantLabel: 'T-01' },
      { docId: 'p3', id: 3, name: 'Solo', price: 5 },
    ];
    const inventories = [
      { id: 'local', products: { p1: { quantity: 4 }, p2: { quantity: 0 } } },
      { id: 'dep', products: { p1: { quantity: 2 } } },
    ];

    const groups = deriveProductGroups(products, inventories);
    expect(groups).toHaveLength(1);
    expect(groups[0].groupName).toBe('ESMALTES');
    expect(groups[0].memberCount).toBe(2);
    expect(groups[0].availableCount).toBe(1);
    expect(groups[0].totalStock).toBe(6);
    expect(groups[0].minPrice).toBe(3);
    expect(groups[0].maxPrice).toBe(4);
    expect(groups[0].members.map((m) => m.variantLabel)).toEqual(['T-01', 'T-02']);
  });

  test('compareVariantLabels sorts numerically inside text labels', () => {
    const labels = ['T-10', 'T-2', 'T-1', 'T-20'];
    expect([...labels].sort(compareVariantLabels)).toEqual(['T-1', 'T-2', 'T-10', 'T-20']);
  });

  test('detectCommonPrefixAndLabels assigns distinct default colors automatically', () => {
    const res = detectCommonPrefixAndLabels([
      { docId: '1', id: 1, name: 'TEST A', price: 3 },
      { docId: '2', id: 2, name: 'TEST B', price: 3 },
      { docId: '3', id: 3, name: 'TEST C', price: 3 },
    ]);
    const colors = res.suggestedVariants.map((v) => v.variantColorHex);
    expect(colors.every((c) => c.startsWith('#'))).toBe(true);
    expect(new Set(colors).size).toBe(3);
  });

  test('pickNextDistinctColor avoids colors already used by sibling variants', () => {
    const first = pickNextDistinctColor([]);
    const second = pickNextDistinctColor([first]);
    expect(second).not.toBe(first);
  });

  test('matchesExactInventoryQuery matches standalone T variants and rejects TOP COAT', () => {
    const p1 = { id: 101, name: 'ESMALTE MASGLO T 001' };
    const p2 = { id: 102, name: 'ESMALTE MASGLO T 022 A' };
    const p3 = { id: 103, name: 'ESMALTE MASGLO T-005' };
    const topCoat = { id: 104, name: 'ESMALTE MASGLO TOP COAT' };
    const matte = { id: 105, name: 'ESMALTE MASGLO MATTE' };

    expect(matchesExactInventoryQuery(p1, 'esmalte t')).toBe(true);
    expect(matchesExactInventoryQuery(p2, 'esmalte t')).toBe(true);
    expect(matchesExactInventoryQuery(p3, 'esmalte t')).toBe(true);
    expect(matchesExactInventoryQuery(topCoat, 'esmalte t')).toBe(false);
    expect(matchesExactInventoryQuery(matte, 'esmalte t')).toBe(false);
  });
});
