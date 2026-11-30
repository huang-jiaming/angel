// A quiet basemap so the photos carry the colour.
// Vector tiles and fonts from OpenFreeMap (free, no key); schema is OpenMapTiles.

const PALETTES = {
  light: {
    land: '#E8ECEA', water: '#BBCBD6', waterLabel: '#6A8497', green: '#D6DFCC', wood: '#D0DAC6',
    ice: '#F4F6F5', residential: '#E2E6E3', building: '#DADFDC', road: '#FFFFFF', roadCase: '#D3D9D6',
    roadFar: '#D8DDDA', rail: '#CDD3D0', border: '#A2ADB6', borderSoft: '#C2C9CF',
    label: '#3E4859', labelSoft: '#6B7585', halo: 'rgba(232,236,234,0.92)', atmosphere: 0.85,
  },
  dark: {
    land: '#1B2233', water: '#111829', waterLabel: '#5D6E8C', green: '#1E2A31', wood: '#1D282F',
    ice: '#242C3D', residential: '#1F2738', building: '#252E40', road: '#2E374B', roadCase: '#1A2131',
    roadFar: '#283044', rail: '#2B3346', border: '#4D5A73', borderSoft: '#364157',
    label: '#BAC3D6', labelSoft: '#8792AA', halo: 'rgba(27,34,51,0.92)', atmosphere: 0.35,
  },
};

const NAME = ['coalesce', ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']];
const SECOND_LINE = [
  'case',
  ['all', ['has', 'name:nonlatin'], ['is-supported-script', ['get', 'name:nonlatin']]],
  ['concat', '\n', ['get', 'name:nonlatin']],
  '',
];
const z = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];
const zx = (...stops) => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops];
const cls = (...values) => ['match', ['get', 'class'], values, true, false];
const notTunnel = ['!=', ['get', 'brunnel'], 'tunnel'];

export function buildStyle(scheme = 'light') {
  const c = PALETTES[scheme] || PALETTES.light;
  const halo = { 'text-halo-color': c.halo, 'text-halo-width': 1.4, 'text-halo-blur': 0.4 };
  const src = 'openmaptiles';

  const line = (id, minzoom, filter, color, width, extra = {}) => ({
    id, type: 'line', source: src, 'source-layer': 'transportation', minzoom,
    filter: ['all', notTunnel, filter],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': color, 'line-width': width, ...extra },
  });

  return {
    version: 8,
    name: `places-${scheme}`,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    projection: { type: 'globe' },
    sky: { 'atmosphere-blend': z(0, c.atmosphere, 4, c.atmosphere * 0.7, 7, 0) },
    sources: {
      [src]: {
        type: 'vector',
        url: 'https://tiles.openfreemap.org/planet',
        attribution:
          '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> ' +
          '<a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">© OpenMapTiles</a> ' +
          'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
      },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': c.land } },
      {
        id: 'ice', type: 'fill', source: src, 'source-layer': 'landcover', maxzoom: 9,
        filter: ['match', ['get', 'subclass'], ['ice_shelf', 'glacier'], true, false],
        paint: { 'fill-color': c.ice, 'fill-opacity': 0.8 },
      },
      {
        id: 'wood', type: 'fill', source: src, 'source-layer': 'landcover',
        filter: cls('wood', 'forest'),
        paint: { 'fill-color': c.wood, 'fill-opacity': z(2, 0.35, 10, 0.7) },
      },
      {
        id: 'grass', type: 'fill', source: src, 'source-layer': 'landcover', minzoom: 9,
        filter: cls('grass'),
        paint: { 'fill-color': c.green, 'fill-opacity': 0.55 },
      },
      {
        id: 'residential', type: 'fill', source: src, 'source-layer': 'landuse', minzoom: 9, maxzoom: 16,
        filter: cls('residential'),
        paint: { 'fill-color': c.residential, 'fill-opacity': z(9, 0, 11, 0.7) },
      },
      {
        id: 'park', type: 'fill', source: src, 'source-layer': 'park',
        paint: { 'fill-color': c.green, 'fill-opacity': z(5, 0.4, 12, 0.85) },
      },
      {
        id: 'water', type: 'fill', source: src, 'source-layer': 'water', filter: notTunnel,
        paint: { 'fill-color': c.water, 'fill-antialias': true },
      },
      {
        id: 'waterway', type: 'line', source: src, 'source-layer': 'waterway', minzoom: 8, filter: notTunnel,
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': c.water, 'line-width': zx(8, 0.6, 14, 2.4, 18, 6) },
      },
      {
        id: 'building', type: 'fill', source: src, 'source-layer': 'building', minzoom: 13,
        paint: { 'fill-color': c.building, 'fill-opacity': z(13, 0, 15, 0.9) },
      },

      line('path', 15, cls('path'), c.labelSoft, zx(15, 0.6, 18, 1.4), { 'line-opacity': 0.28, 'line-dasharray': [2, 2] }),
      line('rail', 12, cls('rail', 'transit'), c.rail, zx(12, 0.6, 18, 2)),
      line('minor-case', 13, cls('minor', 'service', 'track'), c.roadCase, zx(13, 1.8, 18, 18)),
      line('major-case', 10, cls('primary', 'secondary', 'tertiary', 'trunk'), c.roadCase, zx(10, 1.4, 14, 6, 18, 28)),
      line('motorway-case', 7, cls('motorway'), c.roadCase, zx(7, 1.2, 12, 4.4, 18, 32)),
      line('minor', 12, cls('minor', 'service', 'track'), c.road, zx(12, 0.4, 13, 1, 18, 15)),
      line('major', 6, cls('primary', 'secondary', 'tertiary', 'trunk'),
        ['interpolate', ['linear'], ['zoom'], 9, c.roadFar, 11, c.road], zx(6, 0.3, 10, 0.9, 14, 4.4, 18, 24)),
      line('motorway', 4, cls('motorway'),
        ['interpolate', ['linear'], ['zoom'], 7, c.roadFar, 9, c.road], zx(4, 0.3, 8, 1, 12, 3, 18, 28)),

      {
        id: 'border-state', type: 'line', source: src, 'source-layer': 'boundary', minzoom: 4,
        filter: ['all', ['==', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]],
        layout: { 'line-join': 'round' },
        paint: { 'line-color': c.borderSoft, 'line-width': z(4, 0.5, 10, 1.1), 'line-dasharray': [3, 2] },
      },
      {
        id: 'border-country', type: 'line', source: src, 'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1], ['!=', ['get', 'disputed'], 1]],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': c.border, 'line-width': z(1, 0.5, 5, 0.9, 10, 1.6) },
      },
      {
        id: 'border-disputed', type: 'line', source: src, 'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'disputed'], 1], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': c.border, 'line-width': z(1, 0.5, 10, 1.4), 'line-dasharray': [2, 2] },
      },

      {
        id: 'water-name', type: 'symbol', source: src, 'source-layer': 'water_name',
        filter: ['==', ['geometry-type'], 'Point'],
        layout: {
          'text-field': NAME, 'text-font': ['Noto Sans Italic'], 'text-size': z(1, 10, 6, 13),
          'text-letter-spacing': 0.14, 'text-max-width': 6,
        },
        paint: { 'text-color': c.waterLabel, ...halo, 'text-halo-color': 'rgba(0,0,0,0)' },
      },
      {
        id: 'water-name-line', type: 'symbol', source: src, 'source-layer': 'water_name', minzoom: 9,
        filter: ['==', ['geometry-type'], 'LineString'],
        layout: {
          'text-field': NAME, 'text-font': ['Noto Sans Italic'], 'text-size': 12,
          'symbol-placement': 'line', 'text-letter-spacing': 0.1,
        },
        paint: { 'text-color': c.waterLabel },
      },
      {
        id: 'road-name', type: 'symbol', source: src, 'source-layer': 'transportation_name', minzoom: 13.5,
        filter: cls('primary', 'secondary', 'tertiary', 'trunk', 'minor'),
        layout: {
          'text-field': NAME, 'text-font': ['Noto Sans Regular'], 'text-size': z(13.5, 10, 18, 13),
          'symbol-placement': 'line', 'text-letter-spacing': 0.02,
        },
        paint: { 'text-color': c.labelSoft, ...halo },
      },
      {
        id: 'place-neighbourhood', type: 'symbol', source: src, 'source-layer': 'place', minzoom: 12,
        filter: cls('suburb', 'quarter', 'neighbourhood'),
        layout: {
          'text-field': NAME, 'text-font': ['Noto Sans Regular'], 'text-size': z(12, 10.5, 16, 13),
          'text-letter-spacing': 0.06, 'text-max-width': 8,
        },
        paint: { 'text-color': c.labelSoft, ...halo },
      },
      {
        id: 'place-village', type: 'symbol', source: src, 'source-layer': 'place', minzoom: 11,
        filter: cls('village', 'hamlet'),
        layout: { 'text-field': NAME, 'text-font': ['Noto Sans Regular'], 'text-size': z(11, 10.5, 15, 13), 'text-max-width': 8 },
        paint: { 'text-color': c.labelSoft, ...halo },
      },
      {
        id: 'place-town', type: 'symbol', source: src, 'source-layer': 'place', minzoom: 7,
        filter: cls('town'),
        layout: { 'text-field': NAME, 'text-font': ['Noto Sans Regular'], 'text-size': z(7, 10.5, 12, 14), 'text-max-width': 8 },
        paint: { 'text-color': c.labelSoft, ...halo },
      },
      {
        id: 'place-state', type: 'symbol', source: src, 'source-layer': 'place', minzoom: 4.5, maxzoom: 7.5,
        filter: cls('state'),
        layout: {
          'text-field': NAME, 'text-font': ['Noto Sans Regular'], 'text-size': 10.5,
          'text-letter-spacing': 0.08, 'text-max-width': 8,
        },
        paint: { 'text-color': c.labelSoft, 'text-opacity': 0.8, ...halo },
      },
      {
        id: 'place-city', type: 'symbol', source: src, 'source-layer': 'place', minzoom: 3.5,
        filter: cls('city'),
        layout: {
          'text-field': ['format', NAME, {}, SECOND_LINE, { 'font-scale': 0.8 }],
          'text-font': ['Noto Sans Regular'],
          'text-size': z(3.5, 11, 7, 13.5, 11, 17, 14, 19),
          'text-max-width': 8, 'text-line-height': 1.15,
          'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
        },
        paint: { 'text-color': c.label, ...halo },
      },
      {
        id: 'place-country', type: 'symbol', source: src, 'source-layer': 'place', minzoom: 1.5, maxzoom: 7,
        filter: cls('country'),
        layout: {
          'text-field': NAME, 'text-font': ['Noto Sans Regular'],
          'text-size': z(1.5, 9.5, 4, 12.5, 6, 15), 'text-letter-spacing': 0.06, 'text-max-width': 7,
          'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
        },
        paint: { 'text-color': c.label, 'text-opacity': 0.85, ...halo },
      },
    ],
  };
}
