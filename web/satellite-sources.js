import countryLabels from './geo/labels.js';
import labelAreas from './geo/label-areas.js';
import {globeRadius} from './trace-globe.js';

const link = (url, text) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;
const landsDepartment = 'https://tools.csdi.gov.hk/csdi-webpage/apidoc/ImageryMapAPI';
const mapTilerCopyright = 'https://www.maptiler.com/copyright/';
const usgsService = 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer';

const eox = {
  id:'eox2016', coverage:'world', minZoom:0, maxZoom:14,
  labelZh:'EOX 全球卫星影像 · 2016', labelEn:'EOX global satellite mosaic · 2016',
  tileUrl:'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg',
  attributionHtml:`${link('https://cloudless.eox.at/', 'EOxCloudless')} by ${link('https://eox.at/', 'EOX IT Services GmbH')} (Contains modified Copernicus Sentinel data 2016 &amp; 2017) · ${link('https://creativecommons.org/licenses/by/4.0/', 'CC BY 4.0')}`
};

const hongKong = {
  id:'landsd', coverage:'hk', minZoom:0, maxZoom:20,
  labelZh:'香港地政总署航摄影像', labelEn:'Hong Kong Lands Department aerial imagery',
  tileUrl:'https://mapapi.hkmapservice.gov.hk/gs/api/v1.0.0/xyz/imagery/WGS84/{z}/{x}/{y}.png',
  attributionHtml(lang){ return `${link(landsDepartment, '<img src="./geo/landsd-logo.jpg" width="26" height="26" alt="Lands Department">')} Map from Lands Department · Aerial Photograph from Lands Department · ${link('https://portal.csdi.gov.hk/', 'HKSAR Government / CSDI')}
    <details><summary>${lang==='en'?'Imagery credits':'影像版权'}</summary>
    <ul><li>Guangdong-Hong Kong-Macao Greater Bay Area Satellite Image 2024 (Satellite Images from Landsat)</li>
    <li>Pan-Pearl River Delta Satellite Image 2016 (Satellite Images from Landsat)</li>
    <li>Globe Satellite Image 2001 (Satellite Images from MODIS)</li></ul>
    ${link(landsDepartment, 'Lands Department imagery notices and disclaimer')} · ${link('https://tools.csdi.gov.hk/csdi-webpage/doc/TNC', 'CSDI terms of use')}</details>`; },
};

const us = {
  id:'usgs', coverage:'us', minZoom:0, maxZoom:19,
  // ImageServer renders this bounding box on demand, including on a cold cache.
  requestTimeoutMs:30000,
  labelZh:'美国农业部 NAIP 航摄影像', labelEn:'USDA NAIP aerial imagery',
  tileUrl:usgsService + '/exportImage?bbox={bbox3857}&bboxSR=3857&imageSR=3857&size=256%2C256&format=png32&f=image',
  attributionHtml:`USDA NAIP · Map services and data available from ${link(usgsService, 'U.S. Geological Survey, National Geospatial Program')}.`
};

const mapTiler = {
  id:'maptiler', coverage:'licensed', minZoom:0, maxZoom:22,
  labelZh:'MapTiler 全球卫星与航摄影像', labelEn:'MapTiler worldwide satellite and aerial imagery',
  attributionHtml:`${link('https://www.maptiler.com/', '<img src="./geo/maptiler-logo.svg" width="67" height="20" alt="MapTiler">')} ${link(mapTilerCopyright, '© MapTiler')} · ${link(mapTilerCopyright + '#satellite', 'Satellite imagery providers')}`
};

// Half-degree cells encode exclusive end column (little endian) and the
// Natural Earth label index. Mixed-country border cells have no candidate.
const usaLabel = countryLabels.findIndex(label => label[3] === 'United States of America');
function inContiguousUS(lon, lat) {
  if (lon < -124.85 || lon > -66.87 || lat < 24.4 || lat > 49.1) return false;
  const row = atob(labelAreas[Math.floor((lat + 90) * 2)]);
  const column = Math.floor((lon + 180) * 2);
  for (let i = 0; i < row.length; i += 3) {
    if (column < row.charCodeAt(i) + 256 * row.charCodeAt(i + 1)) {
      return row.charCodeAt(i + 2) === usaLabel;
    }
  }
  return false;
}

// Select local imagery at regional or closer scale. LandsD imagery itself
// transitions to the Greater Bay Area Landsat mosaic at Hong Kong's edge.
export function satelliteSource(camera, width, height, key = '') {
  const token = key.trim();
  if (token) {
    return {...mapTiler, tileUrl:`https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key=${encodeURIComponent(token)}`};
  }
  const {lon, lat, zoom} = camera;
  const screenRadius = globeRadius(width, height, zoom);
  const tileLevel = Math.log2(2 * Math.PI * screenRadius * Math.cos(lat * Math.PI / 180) / 256);
  if (tileLevel >= 10 && lon >= 113.82 && lon <= 114.46 && lat >= 22.14 && lat <= 22.57) return hongKong;
  if (tileLevel >= 12 && inContiguousUS(lon, lat)) return us;
  return eox;
}
