// Initialize map
const map = L.map('map').setView([20.5937, 78.9629], 5); // Default to India

// Initialize base maps
const streetMap = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
    className: 'map-tiles'
});

const satelliteMap = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri',
    maxZoom: 19
});

// Add default map
streetMap.addTo(map);

// Add layer control positioned on the left
const baseMaps = {
    "Street Map": streetMap,
    "Satellite View": satelliteMap
};
L.control.layers(baseMaps, null, { position: 'topleft' }).addTo(map);

// State
let indiaStatesLayer = null;
let threatZonesLayer = null;
let buildingsLayer = null;
let sourcePointLayer = null;
let threatZonesGeoJSON = null;
let currentZoneMetrics = null;

// Load India States
fetch('INDIA/INDIA_STATES.geojson')
    .then(response => response.json())
    .then(data => {
        const isDay = document.body.classList.contains('day-mode');
        indiaStatesLayer = L.geoJSON(data, {
            style: {
                color: isDay ? '#334155' : '#ffffff',
                weight: 1,
                dashArray: '2, 5',
                fillOpacity: 0,
                opacity: isDay ? 0.55 : 0.7
            }
        }).addTo(map);
    })
    .catch(err => console.error('Error loading India states:', err));

// DOM Elements
const fileInput = document.getElementById('kml-upload');
const uploadText = document.getElementById('upload-text');
const loadingIndicator = document.getElementById('loading-indicator');
const loadingText = document.getElementById('loading-text');
const statusMessage = document.getElementById('status-message');
const countRed = document.getElementById('count-red');
const countOrange = document.getElementById('count-orange');
const countYellow = document.getElementById('count-yellow');
const distRed = document.getElementById('dist-red');
const distOrange = document.getElementById('dist-orange');
const distYellow = document.getElementById('dist-yellow');
const areaTotalRed = document.getElementById('area-total-red');
const areaTotalOrange = document.getElementById('area-total-orange');
const areaTotalYellow = document.getElementById('area-total-yellow');
const areaExclRed = document.getElementById('area-excl-red');
const areaExclOrange = document.getElementById('area-excl-orange');
const areaExclYellow = document.getElementById('area-excl-yellow');
const themeToggle = document.getElementById('theme-toggle');
const themeDayOption = themeToggle ? themeToggle.querySelector('.theme-day') : null;
const themeNightOption = themeToggle ? themeToggle.querySelector('.theme-night') : null;

function applyTheme(mode) {
    const isDay = mode === 'day';
    document.body.classList.toggle('day-mode', isDay);

    if (themeToggle && themeDayOption && themeNightOption) {
        themeDayOption.classList.toggle('active', isDay);
        themeNightOption.classList.toggle('active', !isDay);
        themeToggle.setAttribute('aria-checked', String(isDay));
        themeToggle.setAttribute('title', isDay ? 'Switch to Night Mode' : 'Switch to Day Mode');
    }

    if (indiaStatesLayer) {
        indiaStatesLayer.setStyle({
            color: isDay ? '#334155' : '#ffffff',
            opacity: isDay ? 0.55 : 0.7
        });
    }
}

const savedTheme = localStorage.getItem('aloha-theme') === 'day' ? 'day' : 'night';
applyTheme(savedTheme);

if (themeToggle) {
    themeToggle.addEventListener('click', function () {
        const nextTheme = document.body.classList.contains('day-mode') ? 'night' : 'day';
        applyTheme(nextTheme);
        localStorage.setItem('aloha-theme', nextTheme);
    });
}

// Event Listeners
fileInput.addEventListener('change', handleFileUpload);

function handleFileUpload(event) {
    const file = event.target.files[0];
    if (!file) return;

    uploadText.textContent = file.name;
    statusMessage.textContent = '';
    showLoading(true, 'Parsing KML...');

    const reader = new FileReader();
    reader.onload = function (e) {
        const kmlText = e.target.result;
        processKML(kmlText);
    };
    reader.readAsText(file);
}

function isConfidenceLineFeature(feature) {
    const name = feature.properties && feature.properties.name
        ? feature.properties.name.toLowerCase()
        : '';
    return name.includes('confidence line');
}

function getZoneColorKey(feature) {
    if (isConfidenceLineFeature(feature)) return null;
    const geomType = feature.geometry ? feature.geometry.type : '';
    if (geomType !== 'Polygon' && geomType !== 'MultiPolygon') return null;

    const name = feature.properties && feature.properties.name
        ? feature.properties.name.toLowerCase()
        : '';
    const styleUrl = (feature.properties && feature.properties.styleUrl ? feature.properties.styleUrl : '').toLowerCase();

    if (name.includes('red') || styleUrl.includes('red')) return 'red';
    if (name.includes('orange') || styleUrl.includes('orange')) return 'orange';
    if (name.includes('yellow') || styleUrl.includes('yellow')) return 'yellow';
    return null;
}

function extractSourcePoint(geojson) {
    if (!geojson || !Array.isArray(geojson.features)) return null;
    for (const feature of geojson.features) {
        if (!feature.geometry || feature.geometry.type !== 'Point') continue;
        const name = feature.properties && feature.properties.name
            ? String(feature.properties.name).toLowerCase()
            : '';
        if (name.includes('source')) {
            const coords = feature.geometry.coordinates;
            if (Array.isArray(coords) && coords.length >= 2) {
                return turf.point([coords[0], coords[1]]);
            }
        }
    }
    return null;
}

function formatDistance(meters) {
    if (meters === null || meters === undefined || !Number.isFinite(meters)) return 'N/A';
    if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
    return `${Math.round(meters).toLocaleString()} m`;
}

function formatArea(areaM2) {
    if (areaM2 === null || areaM2 === undefined || !Number.isFinite(areaM2)) return '--';
    if (areaM2 >= 100000) return `${(areaM2 / 1000000).toFixed(2)} km²`;
    return `${Math.round(areaM2).toLocaleString()} m²`;
}

function cleanZoneFeature(feature) {
    const polyFeature = {
        type: 'Feature',
        properties: {},
        geometry: feature.geometry
    };
    try {
        return turf.cleanCoords(polyFeature);
    } catch (e) {
        return polyFeature;
    }
}

function unionFeatures(featureList) {
    if (!featureList || featureList.length === 0) return null;
    let merged = cleanZoneFeature(featureList[0]);
    for (let i = 1; i < featureList.length; i++) {
        try {
            const next = turf.union(merged, cleanZoneFeature(featureList[i]));
            if (next) merged = next;
        } catch (e) {
            console.warn('Union failed for zone polygon:', e);
        }
    }
    return merged;
}

function safeDifferenceArea(outerFeature, innerFeature, outerTotalArea, innerTotalArea) {
    if (!outerFeature) return null;
    if (!innerFeature) return outerTotalArea;
    try {
        const diff = turf.difference(outerFeature, innerFeature);
        if (!diff) {
            try {
                if (turf.booleanWithin(outerFeature, innerFeature)) return 0;
            } catch (e) { }
            return Math.max(0, outerTotalArea - innerTotalArea);
        }
        return turf.area(diff);
    } catch (e) {
        console.warn('Difference failed, using area fallback:', e);
        return Math.max(0, outerTotalArea - innerTotalArea);
    }
}

function computeMaxDistanceFromSource(zoneFeature, sourcePoint) {
    if (!zoneFeature || !sourcePoint) return null;
    let maxDist = null;
    turf.coordEach(zoneFeature, function (coord) {
        if (!Array.isArray(coord) || coord.length < 2) return;
        const d = turf.distance(sourcePoint, turf.point([coord[0], coord[1]]), { units: 'meters' });
        if (maxDist === null || d > maxDist) {
            maxDist = d;
        }
    });
    return maxDist;
}

function computeZoneMetrics(geojson, sourcePoint) {
    const grouped = { red: [], orange: [], yellow: [] };
    geojson.features.forEach(feature => {
        const key = getZoneColorKey(feature);
        if (key) grouped[key].push(feature);
    });

    const unions = {
        red: unionFeatures(grouped.red),
        orange: unionFeatures(grouped.orange),
        yellow: unionFeatures(grouped.yellow)
    };

    const totalAreas = {
        red: unions.red ? turf.area(unions.red) : null,
        orange: unions.orange ? turf.area(unions.orange) : null,
        yellow: unions.yellow ? turf.area(unions.yellow) : null
    };

    const innerForYellow = unionFeatures([unions.red, unions.orange].filter(Boolean));
    const innerForYellowArea = innerForYellow ? turf.area(innerForYellow) : 0;

    const exclAreas = {
        red: totalAreas.red,
        orange: safeDifferenceArea(unions.orange, unions.red, totalAreas.orange, totalAreas.red || 0),
        yellow: safeDifferenceArea(unions.yellow, innerForYellow, totalAreas.yellow, innerForYellowArea)
    };

    const metrics = {};
    for (const key of ['red', 'orange', 'yellow']) {
        const zoneUnion = unions[key];
        if (!zoneUnion) {
            metrics[key] = {
                hasZone: false,
                maxDistText: '--',
                totalAreaText: '--',
                exclusiveAreaText: '--'
            };
            continue;
        }
        const maxDistM = computeMaxDistanceFromSource(zoneUnion, sourcePoint);
        metrics[key] = {
            hasZone: true,
            maxDistText: formatDistance(maxDistM),
            totalAreaText: formatArea(totalAreas[key]),
            exclusiveAreaText: formatArea(exclAreas[key])
        };
    }
    return metrics;
}

function bindThreatZoneTooltips(countsByZone) {
    if (!threatZonesLayer || !currentZoneMetrics) return;
    threatZonesLayer.eachLayer(function (layer) {
        const key = getZoneColorKey(layer.feature);
        if (!key || !currentZoneMetrics[key]) return;
        const m = currentZoneMetrics[key];
        const label = key.charAt(0).toUpperCase() + key.slice(1);
        const countPart = countsByZone ? `Buildings: ${countsByZone[key]} | ` : '';
        layer.unbindTooltip();
        layer.bindTooltip(
            `${label} Zone | ${countPart}Max Dist: ${m.maxDistText} | Total Area: ${m.totalAreaText} | Exclusive Area: ${m.exclusiveAreaText}`
        );
    });
}

function processKML(kmlText) {
    try {
        const parser = new DOMParser();
        const kmlDom = parser.parseFromString(kmlText, 'text/xml');
        const parseError = kmlDom.querySelector('parsererror');
        if (parseError) {
            throw new Error('Invalid XML/KML file.');
        }

        const geojson = toGeoJSON.kml(kmlDom);

        if (!geojson.features || geojson.features.length === 0) {
            throw new Error('No valid features found in KML.');
        }

        threatZonesGeoJSON = geojson;

        // Clear existing layers
        if (threatZonesLayer) map.removeLayer(threatZonesLayer);
        if (buildingsLayer) map.removeLayer(buildingsLayer);
        if (sourcePointLayer) {
            map.removeLayer(sourcePointLayer);
            sourcePointLayer = null;
        }

        updateCounts(0, 0, 0);
        resetZoneMetrics();

        const sourcePoint = extractSourcePoint(geojson);
        currentZoneMetrics = computeZoneMetrics(geojson, sourcePoint);
        updateZoneMetrics(currentZoneMetrics);

        // Add to map
        threatZonesLayer = L.geoJSON(geojson, {
            filter: function (feature) {
                return feature.geometry && (feature.geometry.type === 'Polygon' || feature.geometry.type === 'MultiPolygon');
            },
            style: function (feature) {
                const isConfidence = isConfidenceLineFeature(feature);
                const name = feature.properties && feature.properties.name ? feature.properties.name.toLowerCase() : '';
                const styleUrl = (feature.properties && feature.properties.styleUrl ? feature.properties.styleUrl : '').toLowerCase();

                let color = '#3388ff';
                if (name.includes('red') || styleUrl.includes('red')) color = '#ef4444';
                else if (name.includes('orange') || styleUrl.includes('orange')) color = '#f97316';
                else if (name.includes('yellow') || styleUrl.includes('yellow')) color = '#eab308';

                return {
                    color: color,
                    fillColor: color,
                    fillOpacity: isConfidence ? 0 : 0.3,
                    dashArray: isConfidence ? '6, 6' : null,
                    weight: isConfidence ? 1.5 : 2
                };
            }
        }).addTo(map);

        bindThreatZoneTooltips(null);

        if (sourcePoint) {
            const [srcLon, srcLat] = sourcePoint.geometry.coordinates;
            sourcePointLayer = L.circleMarker([srcLat, srcLon], {
                radius: 6,
                color: '#ffffff',
                weight: 2,
                fillColor: '#ef4444',
                fillOpacity: 1
            }).bindTooltip('ALOHA Source Point').addTo(map);
        }

        const threatZonePolygons = {
            type: 'FeatureCollection',
            features: geojson.features.filter(f => getZoneColorKey(f) !== null)
        };
        const targetLayerForBounds = threatZonePolygons.features.length > 0
            ? L.geoJSON(threatZonePolygons)
            : threatZonesLayer;

        const bounds = targetLayerForBounds.getBounds();
        if (!bounds.isValid()) {
            throw new Error('No valid polygon threat zones found in KML.');
        }
        map.fitBounds(bounds);

        const queryArea = threatZonePolygons.features.length > 0
            ? threatZonePolygons
            : geojson;
        fetchBuildings(bounds, queryArea);

    } catch (error) {
        console.error(error);
        statusMessage.style.color = 'var(--error-text)';
        statusMessage.textContent = 'Error parsing KML: ' + error.message;
        showLoading(false);
    }
}

function buildOverpassPolyFilter(queryArea) {
    try {
        const hull = turf.convex(queryArea);
        if (hull && hull.geometry && hull.geometry.type === 'Polygon') {
            const ring = hull.geometry.coordinates[0];
            if (ring && ring.length >= 4) {
                const coordsStr = ring
                    .map(pt => `${pt[1].toFixed(6)} ${pt[0].toFixed(6)}`)
                    .join(' ');
                return `(poly:"${coordsStr}")`;
            }
        }
    } catch (e) {
        console.warn('Could not build convex hull filter, falling back to bbox:', e);
    }
    return null;
}

function stitchWayRing(segments) {
    if (!segments || segments.length === 0) return [];
    const rings = [];
    const unused = segments.map(seg => seg.slice());

    while (unused.length > 0) {
        let current = unused.shift();
        let changed = true;
        while (changed && unused.length > 0) {
            changed = false;
            const first = current[0];
            const last = current[current.length - 1];
            if (first[0] === last[0] && first[1] === last[1]) break;

            for (let i = 0; i < unused.length; i++) {
                const seg = unused[i];
                const sFirst = seg[0];
                const sLast = seg[seg.length - 1];
                if (last[0] === sFirst[0] && last[1] === sFirst[1]) {
                    current = current.concat(seg.slice(1));
                    unused.splice(i, 1);
                    changed = true;
                    break;
                } else if (last[0] === sLast[0] && last[1] === sLast[1]) {
                    current = current.concat(seg.slice(0, -1).reverse());
                    unused.splice(i, 1);
                    changed = true;
                    break;
                }
            }
        }
        if (current.length >= 4) {
            const f = current[0];
            const l = current[current.length - 1];
            if (f[0] !== l[0] || f[1] !== l[1]) {
                current.push([f[0], f[1]]);
            }
            rings.push(current);
        }
    }
    return rings;
}

function overpassToGeoJSON(osmData) {
    if (!osmData || !Array.isArray(osmData.elements)) {
        return { type: 'FeatureCollection', features: [] };
    }
    if (osmData.elements.some(el => el.type === 'node')) {
        return osmtogeojson(osmData);
    }

    const features = [];
    for (const el of osmData.elements) {
        if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 3) {
            const ring = el.geometry.map(pt => [pt.lon, pt.lat]);
            const first = ring[0];
            const last = ring[ring.length - 1];
            if (first[0] !== last[0] || first[1] !== last[1]) {
                ring.push([first[0], first[1]]);
            }
            if (ring.length >= 4) {
                features.push({
                    type: 'Feature',
                    id: `way/${el.id}`,
                    properties: el.tags || {},
                    geometry: { type: 'Polygon', coordinates: [ring] }
                });
            }
        } else if (el.type === 'relation' && Array.isArray(el.members)) {
            const outerSegs = [];
            const innerSegs = [];
            for (const m of el.members) {
                if (m.type === 'way' && Array.isArray(m.geometry) && m.geometry.length >= 2) {
                    const coords = m.geometry.map(pt => [pt.lon, pt.lat]);
                    if (m.role === 'inner') innerSegs.push(coords);
                    else outerSegs.push(coords);
                }
            }
            const outerRings = stitchWayRing(outerSegs);
            const innerRings = stitchWayRing(innerSegs);
            if (outerRings.length === 1) {
                features.push({
                    type: 'Feature',
                    id: `relation/${el.id}`,
                    properties: el.tags || {},
                    geometry: { type: 'Polygon', coordinates: [outerRings[0], ...innerRings] }
                });
            } else if (outerRings.length > 1) {
                features.push({
                    type: 'Feature',
                    id: `relation/${el.id}`,
                    properties: el.tags || {},
                    geometry: { type: 'MultiPolygon', coordinates: outerRings.map(r => [r]) }
                });
            }
        }
    }
    return { type: 'FeatureCollection', features };
}

let lastDataSourceLabel = 'OpenStreetMap';

function decodeMvtBuildings(buffer, z, tx, ty) {
    const bytes = new Uint8Array(buffer);

    function readVarint(posObj) {
        let result = 0;
        let shift = 0;
        while (posObj.pos < bytes.length) {
            const b = bytes[posObj.pos++];
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
        return result >>> 0;
    }

    function readVarint64Skip(posObj) {
        while (posObj.pos < bytes.length) {
            if ((bytes[posObj.pos++] & 0x80) === 0) return;
        }
    }

    function skipField(wireType, posObj) {
        if (wireType === 0) readVarint64Skip(posObj);
        else if (wireType === 1) posObj.pos += 8;
        else if (wireType === 2) {
            const len = readVarint(posObj);
            posObj.pos += len;
        } else if (wireType === 5) posObj.pos += 4;
        else throw new Error('Unsupported protobuf wire type: ' + wireType);
    }

    function readPackedVarints(end) {
        const arr = [];
        const p = { pos: posObjGlobal.pos };
        while (p.pos < end) {
            arr.push(readVarint(p));
        }
        posObjGlobal.pos = p.pos;
        return arr;
    }

    function zigzag(n) {
        return (n >>> 1) ^ -(n & 1);
    }

    function tilePointToLngLat(px, py, extent) {
        const n = Math.PI - (2 * Math.PI * (ty + py / extent)) / Math.pow(2, z);
        const lon = ((tx + px / extent) / Math.pow(2, z)) * 360 - 180;
        const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
        return [lon, lat];
    }

    function ringSignedArea(ring) {
        let area = 0;
        for (let i = 0, len = ring.length; i < len - 1; i++) {
            area += (ring[i][0] * ring[i + 1][1]) - (ring[i + 1][0] * ring[i][1]);
        }
        return area / 2;
    }

    function decodeFeatureGeometry(geomInts, extent) {
        const rings = [];
        let cx = 0;
        let cy = 0;
        let currentRing = null;
        let i = 0;

        while (i < geomInts.length) {
            const cmdInt = geomInts[i++];
            const cmd = cmdInt & 0x7;
            const count = cmdInt >>> 3;

            if (cmd === 1) {
                for (let c = 0; c < count; c++) {
                    cx += zigzag(geomInts[i++]);
                    cy += zigzag(geomInts[i++]);
                    if (c === 0) {
                        currentRing = [[cx, cy]];
                    } else if (currentRing) {
                        currentRing.push([cx, cy]);
                    }
                }
            } else if (cmd === 2) {
                for (let c = 0; c < count; c++) {
                    cx += zigzag(geomInts[i++]);
                    cy += zigzag(geomInts[i++]);
                    if (currentRing) currentRing.push([cx, cy]);
                }
            } else if (cmd === 7) {
                if (currentRing && currentRing.length >= 3) {
                    const f = currentRing[0];
                    const l = currentRing[currentRing.length - 1];
                    if (f[0] !== l[0] || f[1] !== l[1]) {
                        currentRing.push([f[0], f[1]]);
                    }
                    if (currentRing.length >= 4) {
                        rings.push(currentRing);
                    }
                }
                currentRing = null;
            } else {
                break;
            }
        }

        if (rings.length === 0) return null;

        const polygons = [];
        let currentPoly = null;
        for (const ring of rings) {
            const area = ringSignedArea(ring);
            const lngLatRing = ring.map(pt => tilePointToLngLat(pt[0], pt[1], extent));
            if (area >= 0) {
                currentPoly = [lngLatRing];
                polygons.push(currentPoly);
            } else if (currentPoly) {
                currentPoly.push(lngLatRing);
            }
        }

        return polygons;
    }

    const posObjGlobal = { pos: 0 };
    const decoder = new TextDecoder('utf-8');
    const features = [];

    function parseLayer(layerEnd) {
        let layerName = '';
        let extent = 4096;
        const rawFeatures = [];

        while (posObjGlobal.pos < layerEnd) {
            const tag = readVarint(posObjGlobal);
            const fieldNum = tag >>> 3;
            const wireType = tag & 0x7;

            if (fieldNum === 1 && wireType === 2) {
                const len = readVarint(posObjGlobal);
                layerName = decoder.decode(bytes.subarray(posObjGlobal.pos, posObjGlobal.pos + len));
                posObjGlobal.pos += len;
            } else if (fieldNum === 2 && wireType === 2) {
                const len = readVarint(posObjGlobal);
                const featEnd = posObjGlobal.pos + len;
                let featType = 0;
                let geomInts = null;

                while (posObjGlobal.pos < featEnd) {
                    const fTag = readVarint(posObjGlobal);
                    const fNum = fTag >>> 3;
                    const fWire = fTag & 0x7;

                    if (fNum === 3 && fWire === 0) {
                        featType = readVarint(posObjGlobal);
                    } else if (fNum === 4 && fWire === 2) {
                        const gLen = readVarint(posObjGlobal);
                        geomInts = readPackedVarints(posObjGlobal.pos + gLen);
                    } else {
                        skipField(fWire, posObjGlobal);
                    }
                }

                if (featType === 3 && geomInts) {
                    rawFeatures.push(geomInts);
                }
            } else if (fieldNum === 5 && wireType === 0) {
                extent = readVarint(posObjGlobal) || 4096;
            } else {
                skipField(wireType, posObjGlobal);
            }
        }

        if (layerName === 'building') {
            for (const geomInts of rawFeatures) {
                const polygons = decodeFeatureGeometry(geomInts, extent);
                if (polygons && polygons.length > 0) {
                    for (const polyCoords of polygons) {
                        features.push({
                            type: 'Feature',
                            properties: { source: 'openfreemap' },
                            geometry: { type: 'Polygon', coordinates: polyCoords }
                        });
                    }
                }
            }
        }
    }

    while (posObjGlobal.pos < bytes.length) {
        const tag = readVarint(posObjGlobal);
        const fieldNum = tag >>> 3;
        const wireType = tag & 0x7;
        if (fieldNum === 3 && wireType === 2) {
            const len = readVarint(posObjGlobal);
            parseLayer(posObjGlobal.pos + len);
        } else {
            skipField(wireType, posObjGlobal);
        }
    }

    return features;
}

function lonLatToTile(lon, lat, z) {
    const x = Math.floor(((lon + 180) / 360) * Math.pow(2, z));
    const latRad = (lat * Math.PI) / 180;
    const y = Math.floor(
        ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * Math.pow(2, z)
    );
    return [x, y];
}

async function fetchBuildingsFromOpenFreeMap(bounds) {
    showLoading(true, 'Fetching buildings (OpenFreeMap CDN)...');
    const tileJsonResp = await fetch('https://tiles.openfreemap.org/planet');
    if (!tileJsonResp.ok) {
        throw new Error(`OpenFreeMap metadata failed (HTTP ${tileJsonResp.status})`);
    }
    const tileJson = await tileJsonResp.json();
    const template = tileJson && Array.isArray(tileJson.tiles) && tileJson.tiles[0];
    if (!template) {
        throw new Error('OpenFreeMap tile template missing');
    }

    let z = Math.min(tileJson.maxzoom || 14, 14);
    const south = bounds.getSouth();
    const west = bounds.getWest();
    const north = bounds.getNorth();
    const east = bounds.getEast();

    let [xMin, yMin] = lonLatToTile(west, north, z);
    let [xMax, yMax] = lonLatToTile(east, south, z);

    if ((xMax - xMin + 1) * (yMax - yMin + 1) > 49) {
        z = Math.max(tileJson.minzoom || 13, 13);
        [xMin, yMin] = lonLatToTile(west, north, z);
        [xMax, yMax] = lonLatToTile(east, south, z);
    }

    const tileCoords = [];
    for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
            tileCoords.push({ z, x, y });
        }
    }

    if (tileCoords.length > 64) {
        throw new Error('Selected KML area is too large for browser building download.');
    }

    const tileFeaturesList = await Promise.all(
        tileCoords.map(async ({ z: tz, x, y }) => {
            const url = template.replace('{z}', tz).replace('{x}', x).replace('{y}', y);
            const resp = await fetch(url);
            if (!resp.ok) {
                if (resp.status === 404 || resp.status === 204) return [];
                throw new Error(`Tile fetch failed (${resp.status})`);
            }
            const buf = await resp.arrayBuffer();
            return decodeMvtBuildings(buf, tz, x, y);
        })
    );

    const targetBbox = [west, south, east, north];
    const features = [];
    for (const list of tileFeaturesList) {
        for (const f of list) {
            try {
                if (bboxOverlaps(turf.bbox(f), targetBbox)) {
                    features.push(f);
                }
            } catch (e) { }
        }
    }

    return { type: 'FeatureCollection', features };
}

async function fetchBuildings(bounds, queryArea) {
    showLoading(true, 'Fetching OSM data...');
    statusMessage.style.color = '';
    statusMessage.textContent = '';

    const south = bounds.getSouth();
    const west = bounds.getWest();
    const north = bounds.getNorth();
    const east = bounds.getEast();
    const bboxFilter = `(${south.toFixed(6)},${west.toFixed(6)},${north.toFixed(6)},${east.toFixed(6)})`;
    const areaFilter = buildOverpassPolyFilter(queryArea) || bboxFilter;

    const query = `[out:json][timeout:8];(way["building"]${areaFilter};relation["building"]${areaFilter};);out geom qt;`;

    const endpoints = [
        'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
        'https://overpass-api.de/api/interpreter',
        'https://overpass.private.coffee/api/interpreter'
    ];

    try {
        let osmData = null;
        let lastError = null;

        for (const endpoint of endpoints) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 8000);
            try {
                console.log('Trying Overpass endpoint:', endpoint);
                const url = endpoint + '?data=' + encodeURIComponent(query);
                const response = await fetch(url, { signal: controller.signal });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }
                const data = await response.json();
                if (!data || !Array.isArray(data.elements)) {
                    throw new Error('Invalid Overpass JSON response');
                }
                if (data.remark && data.elements.length === 0) {
                    throw new Error(data.remark);
                }
                osmData = data;
                break;
            } catch (e) {
                lastError = e;
                console.warn(endpoint + ' failed:', e.message || e);
            } finally {
                clearTimeout(timeoutId);
            }
        }

        let buildingsGeoJSON = null;
        if (osmData) {
            lastDataSourceLabel = 'OpenStreetMap';
            buildingsGeoJSON = overpassToGeoJSON(osmData);
        } else {
            console.warn('All Overpass endpoints failed, falling back to OpenFreeMap:', lastError);
            lastDataSourceLabel = 'OpenFreeMap';
            buildingsGeoJSON = await fetchBuildingsFromOpenFreeMap(bounds);
        }

        analyzeImpact(buildingsGeoJSON);

    } catch (error) {
        console.error(error);
        statusMessage.style.color = 'var(--error-text)';
        statusMessage.textContent = 'Error fetching buildings: ' + error.message;
        showLoading(false);
    }
}

function bboxOverlaps(bboxA, bboxB) {
    return !(bboxA[2] < bboxB[0] || bboxA[0] > bboxB[2] || bboxA[3] < bboxB[1] || bboxA[1] > bboxB[3]);
}

function analyzeImpact(buildings) {
    showLoading(true, 'Analyzing impact...');

    // Use setTimeout to allow UI to update before heavy calculation
    setTimeout(() => {
        let redCount = 0;
        let orangeCount = 0;
        let yellowCount = 0;
        const affectedBuildings = [];

        const zones = { red: [], orange: [], yellow: [] };

        threatZonesGeoJSON.features.forEach(feature => {
            const key = getZoneColorKey(feature);
            if (key) {
                zones[key].push({
                    feature: feature,
                    bbox: turf.bbox(feature)
                });
            }
        });

        const checkZoneList = (buildingPoly, buildingArea, buildingBbox, zoneList) => {
            for (const zoneEntry of zoneList) {
                if (!bboxOverlaps(buildingBbox, zoneEntry.bbox)) continue;
                try {
                    const intersection = turf.intersect(buildingPoly, zoneEntry.feature);
                    if (intersection) {
                        const overlapArea = turf.area(intersection);
                        if (overlapArea / buildingArea > 0.5) {
                            return true;
                        }
                    }
                } catch (e) { }
            }
            return false;
        };

        let totalPolygons = 0;
        buildings.features.forEach(building => {
            if (!building.geometry) return;
            const buildingPoly = building.geometry.type === 'Polygon' ? turf.polygon(building.geometry.coordinates) :
                building.geometry.type === 'MultiPolygon' ? turf.multiPolygon(building.geometry.coordinates) : null;

            if (!buildingPoly) return;
            totalPolygons++;

            const buildingArea = turf.area(buildingPoly);
            if (buildingArea <= 0) return;
            const buildingBbox = turf.bbox(buildingPoly);

            let matchedZone = null;
            if (checkZoneList(buildingPoly, buildingArea, buildingBbox, zones.red)) {
                redCount++;
                matchedZone = 'Red';
            } else if (checkZoneList(buildingPoly, buildingArea, buildingBbox, zones.orange)) {
                orangeCount++;
                matchedZone = 'Orange';
            } else if (checkZoneList(buildingPoly, buildingArea, buildingBbox, zones.yellow)) {
                yellowCount++;
                matchedZone = 'Yellow';
            }

            if (matchedZone) {
                affectedBuildings.push({
                    type: 'Feature',
                    properties: Object.assign({}, building.properties, { zone: matchedZone }),
                    geometry: building.geometry
                });
            }
        });

        if (buildingsLayer) map.removeLayer(buildingsLayer);
        if (affectedBuildings.length > 0) {
            buildingsLayer = L.geoJSON({ type: 'FeatureCollection', features: affectedBuildings }, {
                style: {
                    color: '#60a5fa',
                    weight: 1,
                    fillColor: '#3b82f6',
                    fillOpacity: 0.7
                },
                onEachFeature: function (feature, layer) {
                    if (feature.properties && feature.properties.zone) {
                        layer.bindTooltip(`${feature.properties.zone} Zone Building`);
                    }
                }
            }).addTo(map);
        }

        updateCounts(redCount, orangeCount, yellowCount);
        bindThreatZoneTooltips({ red: redCount, orange: orangeCount, yellow: yellowCount });
        statusMessage.style.color = '';
        statusMessage.textContent = `Analysis complete: ${affectedBuildings.length} affected (${totalPolygons} buildings checked via ${lastDataSourceLabel}).`;
        showLoading(false);
    }, 100);
}

function updateCounts(r, o, y) {
    countRed.textContent = r;
    countOrange.textContent = o;
    countYellow.textContent = y;
}

function resetZoneMetrics() {
    updateZoneMetrics({
        red: { maxDistText: '--', totalAreaText: '--', exclusiveAreaText: '--' },
        orange: { maxDistText: '--', totalAreaText: '--', exclusiveAreaText: '--' },
        yellow: { maxDistText: '--', totalAreaText: '--', exclusiveAreaText: '--' }
    });
}

function updateZoneMetrics(metrics) {
    if (!metrics) return;
    if (distRed) distRed.textContent = metrics.red.maxDistText;
    if (distOrange) distOrange.textContent = metrics.orange.maxDistText;
    if (distYellow) distYellow.textContent = metrics.yellow.maxDistText;
    if (areaTotalRed) areaTotalRed.textContent = metrics.red.totalAreaText;
    if (areaTotalOrange) areaTotalOrange.textContent = metrics.orange.totalAreaText;
    if (areaTotalYellow) areaTotalYellow.textContent = metrics.yellow.totalAreaText;
    if (areaExclRed) areaExclRed.textContent = metrics.red.exclusiveAreaText;
    if (areaExclOrange) areaExclOrange.textContent = metrics.orange.exclusiveAreaText;
    if (areaExclYellow) areaExclYellow.textContent = metrics.yellow.exclusiveAreaText;
}

function showLoading(show, text = 'Loading...') {
    if (show) {
        loadingIndicator.classList.remove('hidden');
        loadingText.textContent = text;
    } else {
        loadingIndicator.classList.add('hidden');
    }
}
