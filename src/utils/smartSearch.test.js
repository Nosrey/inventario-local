import { createSearcher, matchesSmartQuery, spanishStem } from './smartSearch';

describe('smartSearch improvements', () => {
  const catalog = [
    {
      docId: '2510',
      id: 2510,
      name: 'Esmalte semipermanente Tiffany T 001 B',
      groupId: 'grp_tiffany',
      groupName: 'Esmalte semipermanente Tiffany',
      variantLabel: '001 B',
    },
    {
      docId: '2511',
      id: 2511,
      name: 'Esmalte semipermanente Tiffany T 182 B',
      groupId: 'grp_tiffany',
      groupName: 'Esmalte semipermanente Tiffany',
      variantLabel: '182 B',
    },
    {
      docId: '300',
      id: 300,
      name: 'PEGA JELLY BUILDER SOLID 15ML',
      groupId: null,
      groupName: '',
      variantLabel: '',
    },
    {
      docId: '301',
      id: 301,
      name: 'BUILDER GEL MONBRAY 15ML',
      groupId: null,
      groupName: '',
      variantLabel: '',
    },
    {
      docId: '400',
      id: 400,
      name: 'CAJA DE PIEDRAS MIXTA DORADA',
      groupId: null,
      groupName: '',
      variantLabel: '',
    },
    {
      docId: '12',
      id: 12,
      name: 'ACEITE DE CUTICULA LAVANDA',
      groupId: null,
      groupName: '',
      variantLabel: '',
    },
  ];

  const searcher = createSearcher(catalog, {
    keys: ['name', 'id', 'docId', 'variantLabel', 'groupName'],
    nameKey: 'name',
    maxResults: 50,
  });

  test('does NOT rank grouped esmaltes with "B" above actual BUILDER products', () => {
    const res = searcher.search('Builder mom');
    const names = res.map((r) => r.item.name);

    expect(names[0]).toBe('BUILDER GEL MONBRAY 15ML');
    expect(names).toContain('PEGA JELLY BUILDER SOLID 15ML');
    expect(names).not.toContain('Esmalte semipermanente Tiffany T 001 B');
    expect(names).not.toContain('Esmalte semipermanente Tiffany T 182 B');
  });

  test('Spanish gender and plural stems match mixto <-> mixta and esmaltes <-> esmalte', () => {
    expect(spanishStem('mixto')).toBe('mixt');
    expect(spanishStem('mixta')).toBe('mixt');
    expect(spanishStem('mixtas')).toBe('mixt');
    expect(spanishStem('esmaltes')).toBe('esmalt');

    const res = searcher.search('mixto');
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].item.name).toBe('CAJA DE PIEDRAS MIXTA DORADA');

    expect(matchesSmartQuery('CAJA DE PIEDRAS MIXTA DORADA', 'mixto')).toBe(true);
    expect(matchesSmartQuery('CAJA DE PIEDRAS MIXTA DORADA', 'piedra mixtos')).toBe(true);
    expect(matchesSmartQuery('Esmalte semipermanente Tiffany T 001 B', 'Builder mom')).toBe(false);
  });

  test('exact product ID ranks strictly first', () => {
    const res = searcher.search('12');
    expect(res[0].item.id).toBe(12);
  });
});
