// Initialize map
const map = L.map('map').setView([20.5937, 78.9629], 5); // Default to India

// Initialize base maps
const darkMap = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
    className: 'map-tiles'
});

const satelliteMap = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri',
    maxZoom: 19
});

// Add default map
darkMap.addTo(map);

// Add layer control positioned on the left
const baseMaps = {
    "Dark Map": darkMap,
    "Satellite View": satelliteMap
};
L.control.layers(baseMaps, null, { position: 'topleft' }).addTo(map);

// Load India States
fetch('INDIA/INDIA_STATES.geojson')
    .then(response => response.json())
    .then(data => {
        L.geoJSON(data, {
            style: {
                color: '#ffffff',
                weight: 1,
                dashArray: '2, 5',
                fillOpacity: 0,
                opacity: 0.7
            }
        }).addTo(map);
    })
    .catch(err => console.error('Error loading India states:', err));

// State
let threatZonesLayer = null;
let buildingsLayer = null;
let threatZonesGeoJSON = null;

// DOM Elements
const fileInput = document.getElementById('kml-upload');
const uploadText = document.getElementById('upload-text');
const loadingIndicator = document.getElementById('loading-indicator');
const loadingText = document.getElementById('loading-text');
const statusMessage = document.getElementById('status-message');
const countRed = document.getElementById('count-red');
const countOrange = document.getElementById('count-orange');
const countYellow = document.getElementById('count-yellow');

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

        updateCounts(0, 0, 0);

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
        statusMessage.style.color = '#fca5a5';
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

    const query = `[out:json][timeout:25];(way["building"]${areaFilter};relation["building"]${areaFilter};);out geom qt;`;

    const endpoints = [
        'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
        'https://overpass-api.de/api/interpreter',
        'https://lz4.overpass-api.de/api/interpreter',
        'https://overpass.private.coffee/api/interpreter'
    ];

    try {
        let osmData = null;
        let lastError = null;

        for (const endpoint of endpoints) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 30000);
            try {
                console.log('Trying Overpass endpoint:', endpoint);
                const url = endpoint + '?data=' + encodeURIComponent(query);
                const response = await fetch(url, {
                    headers: { 'Accept': 'application/json' },
                    signal: controller.signal
                });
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

        if (!osmData) {
            throw new Error(
                'Overpass API request failed on all servers. The area might be too large or rate-limited.' +
                (lastError ? ` (${lastError.message})` : '')
            );
        }

        const buildingsGeoJSON = overpassToGeoJSON(osmData);

        // Display buildings
        buildingsLayer = L.geoJSON(buildingsGeoJSON, {
            style: {
                color: '#60a5fa',
                weight: 1,
                fillColor: '#3b82f6',
                fillOpacity: 0.7
            }
        }).addTo(map);

        analyzeImpact(buildingsGeoJSON);

    } catch (error) {
        console.error(error);
        statusMessage.style.color = '#fca5a5';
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

            if (checkZoneList(buildingPoly, buildingArea, buildingBbox, zones.red)) {
                redCount++;
            } else if (checkZoneList(buildingPoly, buildingArea, buildingBbox, zones.orange)) {
                orangeCount++;
            } else if (checkZoneList(buildingPoly, buildingArea, buildingBbox, zones.yellow)) {
                yellowCount++;
            }
        });

        updateCounts(redCount, orangeCount, yellowCount);
        statusMessage.textContent = `Analysis complete (${totalPolygons} buildings checked).`;
        showLoading(false);
    }, 100);
}

function updateCounts(r, o, y) {
    countRed.textContent = r;
    countOrange.textContent = o;
    countYellow.textContent = y;
}

function showLoading(show, text = 'Loading...') {
    if (show) {
        loadingIndicator.classList.remove('hidden');
        loadingText.textContent = text;
    } else {
        loadingIndicator.classList.add('hidden');
    }
}
