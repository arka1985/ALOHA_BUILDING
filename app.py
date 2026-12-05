from flask import Flask, render_template, request, redirect, url_for, send_from_directory
import geopandas as gpd
import folium
import overturemaps
import pandas as pd
from shapely.geometry import Point
from shapely.ops import unary_union
import xml.etree.ElementTree as ET
import os

# Create a Flask app
app = Flask(__name__)

# Set the upload folder
UPLOAD_FOLDER = "uploads"
app.config['UPLOAD_FOLDER'] = UPLOAD_FOLDER

# Ensure the upload folder exists
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

def classify_zone_color(name):
    """Return 'red', 'orange', or 'yellow' for threat zones; None for confidence lines/other features."""
    text = str(name or "").lower()
    if "confidence line" in text:
        return None
    if "yellow" in text:
        return "yellow"
    if "orange" in text:
        return "orange"
    if "red" in text:
        return "red"
    return None


def extract_source_point_from_kml(kml_path):
    """Extract (lon, lat) of the ALOHA Source Point from a KML file if present."""
    try:
        tree = ET.parse(kml_path)
        root = tree.getroot()
    except Exception:
        return None

    def local_tag(tag):
        return tag.split("}", 1)[-1] if "}" in tag else tag

    for elem in root.iter():
        if local_tag(elem.tag) != "Placemark":
            continue
        pm_name = ""
        coords_text = None
        for child in elem:
            tag_name = local_tag(child.tag)
            if tag_name == "name" and child.text:
                pm_name = child.text.strip()
            elif tag_name == "Point":
                for sub in child.iter():
                    if local_tag(sub.tag) == "coordinates" and sub.text:
                        coords_text = sub.text.strip()
                        break
        if coords_text and "source" in pm_name.lower():
            first_coord = coords_text.split()[0]
            parts = first_coord.split(",")
            if len(parts) >= 2:
                try:
                    return (float(parts[0]), float(parts[1]))
                except ValueError:
                    continue
    return None


def _max_vertex_distance(geom, src_point):
    """Return the maximum Euclidean distance from src_point to any vertex of geom."""
    if geom is None or geom.is_empty or src_point is None:
        return None

    def iter_points(g):
        gtype = g.geom_type
        if gtype == "Polygon":
            for x, y, *_ in g.exterior.coords:
                yield x, y
            for ring in g.interiors:
                for x, y, *_ in ring.coords:
                    yield x, y
        elif gtype in ("MultiPolygon", "GeometryCollection"):
            for sub in g.geoms:
                yield from iter_points(sub)

    max_dist = None
    for x, y in iter_points(geom):
        d = src_point.distance(Point(x, y))
        if max_dist is None or d > max_dist:
            max_dist = d
    return max_dist


def format_distance(meters):
    """Format distance in meters as m or km."""
    if meters is None:
        return "N/A"
    if meters >= 1000:
        return f"{meters / 1000:.2f} km"
    return f"{round(meters):,} m"


def format_area(area_m2):
    """Format area in m² as m² or km²."""
    if area_m2 is None:
        return "--"
    if area_m2 >= 100_000:
        return f"{area_m2 / 1_000_000:.2f} km²"
    return f"{round(area_m2):,} m²"


def compute_zone_metrics(gdf_utm, utm_crs, source_point_wgs84):
    """Compute max distance from source, total area, and exclusive area per threat zone."""
    src_utm = None
    if source_point_wgs84 is not None:
        src_utm = gpd.GeoSeries([Point(source_point_wgs84)], crs="EPSG:4326").to_crs(utm_crs).iloc[0]

    zone_unions = {}
    for color in ("red", "orange", "yellow"):
        subset = gdf_utm[gdf_utm["zone_color"] == color]
        if subset.empty:
            zone_unions[color] = None
        else:
            merged = unary_union(subset.geometry.buffer(0).tolist())
            zone_unions[color] = merged if merged and not merged.is_empty else None

    red_geom = zone_unions["red"]
    orange_geom = zone_unions["orange"]
    yellow_geom = zone_unions["yellow"]

    exclusive_geoms = {
        "red": red_geom,
        "orange": orange_geom.difference(red_geom) if (orange_geom is not None and red_geom is not None) else orange_geom,
        "yellow": None,
    }
    if yellow_geom is not None:
        inner_parts = [g for g in (red_geom, orange_geom) if g is not None and not g.is_empty]
        if inner_parts:
            inner_union = unary_union(inner_parts)
            exclusive_geoms["yellow"] = yellow_geom.difference(inner_union)
        else:
            exclusive_geoms["yellow"] = yellow_geom

    metrics = {}
    for color in ("red", "orange", "yellow"):
        geom = zone_unions[color]
        if geom is None:
            metrics[color] = {
                "max_dist": "--",
                "total_area": "--",
                "exclusive_area": "--",
            }
            continue

        max_dist_m = _max_vertex_distance(geom, src_utm)
        total_area_m2 = float(geom.area)
        excl_geom = exclusive_geoms[color]
        excl_area_m2 = float(excl_geom.area) if excl_geom is not None and not excl_geom.is_empty else 0.0

        metrics[color] = {
            "max_dist": format_distance(max_dist_m),
            "total_area": format_area(total_area_m2),
            "exclusive_area": format_area(excl_area_m2),
        }
    return metrics


# Function to generate the map and building counts
def generate_map(kml_path):
    source_point_wgs84 = extract_source_point_from_kml(kml_path)

    # Load the threat zones from the KML file
    try:
        try:
            gdf = gpd.read_file(kml_path, layer="Aloha Threat Zones")
        except Exception:
            # Fallback: try reading the default layer when 'Aloha Threat Zones' is absent
            gdf = gpd.read_file(kml_path)
    except Exception as e:
        print(f"Error reading KML: {e}")
        return None, None, None, f"Error reading KML: {e}"

    if gdf.empty:
        return None, None, None, "No features found in KML file."

    # Keep only polygon threat zones and exclude wind direction confidence lines
    gdf = gdf[gdf.geometry.geom_type.isin(["Polygon", "MultiPolygon"])].copy()
    if "Name" in gdf.columns:
        gdf["zone_color"] = gdf["Name"].apply(classify_zone_color)
        gdf = gdf[gdf["zone_color"].notna()].copy()
    else:
        gdf["zone_color"] = "red"

    if gdf.empty:
        return None, None, None, "No Red, Orange, or Yellow threat zone polygons found in KML."

    # Fix geometries and reproject to WGS84
    gdf = gdf.to_crs("EPSG:4326")
    gdf["geometry"] = gdf.geometry.buffer(0)

    # Reproject to local UTM zone for accurate area & distance calculations
    utm_crs = gdf.estimate_utm_crs() or "EPSG:32645"
    gdf_utm = gdf.to_crs(utm_crs)
    zone_metrics = compute_zone_metrics(gdf_utm, utm_crs, source_point_wgs84)

    # Fetch building data from Overture Maps
    bbox = gdf.total_bounds  # (minx, miny, maxx, maxy)
    south, west, north, east = bbox[1], bbox[0], bbox[3], bbox[2]

    # Validate bounding box coordinates
    if not (-90 <= south <= 90 and -90 <= north <= 90 and -180 <= west <= 180 and -180 <= east <= 180):
        return None, None, None, "Invalid bounding box coordinates in KML."

    try:
        print("Fetching AI building data from Overture Maps...")
        # overturemaps bbox is (xmin, ymin, xmax, ymax) which is (west, south, east, north)
        buildings_gdf = overturemaps.geodataframe('building', bbox=(west, south, east, north))
        print(f"Fetched {len(buildings_gdf)} buildings from Overture Maps.")
    except ImportError:
        msg = "Error: overturemaps is not installed. Please run: pip install overturemaps"
        print(msg)
        return None, None, None, msg
    except Exception as e:
        msg = f"Error fetching building data from Overture Maps: {e}"
        print(msg)
        return None, None, None, msg

    if buildings_gdf.empty:
        print("No buildings found in Overture Maps for this area.")
        return [], create_folium_map(gdf, None, south, west, north, east, None, zone_metrics, source_point_wgs84), zone_metrics, None

    if buildings_gdf.crs is None or buildings_gdf.crs != "EPSG:4326":
        buildings_gdf = buildings_gdf.set_crs("EPSG:4326", allow_override=True)
    
    # Drop all columns except geometry to prevent JSON serialization errors (like ndarray)
    buildings_gdf = buildings_gdf[['geometry']]

    buildings_gdf = buildings_gdf.to_crs(gdf.crs)
    buildings_gdf["geometry"] = buildings_gdf.geometry.buffer(0)

    buildings_gdf = buildings_gdf.to_crs(utm_crs)
    
    # Calculate ORIGINAL building area before any intersection
    buildings_gdf["building_area"] = buildings_gdf.geometry.area

    # Spatial join with intersects (this is 100x faster than clip)
    buildings_within_zones = gpd.sjoin(buildings_gdf, gdf_utm, how="inner", predicate="intersects")

    if buildings_within_zones.empty:
         return [], create_folium_map(gdf, None, south, west, north, east, None, zone_metrics, source_point_wgs84), zone_metrics, None

    # Vectorized intersection area calculation (no slow .apply loops!)
    zone_geoms = gpd.GeoSeries(gdf_utm.loc[buildings_within_zones.index_right].geometry.values, index=buildings_within_zones.index)
    buildings_within_zones["overlap_area"] = buildings_within_zones.geometry.intersection(zone_geoms).area

    # Apply threshold to filter buildings (must be 50% inside the zone)
    threshold = 0.5
    buildings_within_zones["is_within"] = (
        buildings_within_zones["overlap_area"] > threshold * buildings_within_zones["building_area"]
    )
    filtered_buildings = buildings_within_zones[buildings_within_zones["is_within"]]

    # Prioritize zones: red > orange > yellow
    if not filtered_buildings.empty:
        filtered_buildings = filtered_buildings.copy()  # Avoid SettingWithCopyWarning
        filtered_buildings['zone_color'] = pd.Categorical(
            filtered_buildings['zone_color'], 
            categories=['red', 'orange', 'yellow'], 
            ordered=True
        )
        filtered_buildings = filtered_buildings.sort_values('zone_color')

        # Remove duplicates, keeping the first (highest priority) occurrence
        filtered_buildings = filtered_buildings.drop_duplicates(subset='geometry', keep='first')

        # Count buildings per zone
        building_counts = filtered_buildings.groupby("zone_color", observed=False).size()
        building_count_table = building_counts.reset_index(name="count")
        
        # Convert to list of dicts for template
        counts_data = building_count_table.to_dict('records')
    else:
        counts_data = []

    # Reproject back to WGS84 for visualization
    gdf = gdf.to_crs("EPSG:4326")
    
    if not filtered_buildings.empty:
        valid_buildings = filtered_buildings.to_crs("EPSG:4326")
    else:
        valid_buildings = gpd.GeoDataFrame(columns=['geometry'], crs="EPSG:4326")
        
    return counts_data, create_folium_map(gdf, valid_buildings, south, west, north, east, counts_data, zone_metrics, source_point_wgs84), zone_metrics, None

def create_folium_map(gdf, buildings_gdf, south, west, north, east, counts_data=None, zone_metrics=None, source_point_wgs84=None):
    center_lat = (south + north) / 2
    center_lon = (west + east) / 2
    m = folium.Map(
        location=[center_lat, center_lon], 
        zoom_start=16, 
        tiles=None
    )
    
    # Dark Map (Default)
    folium.TileLayer(
        tiles='https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
        attr='Esri Dark Gray',
        name='Dark Map',
        control=True
    ).add_to(m)

    # Light Map (Day Mode)
    folium.TileLayer(
        tiles='https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        attr='&copy; OpenStreetMap contributors',
        name='Day Map',
        show=False,
        control=True
    ).add_to(m)
    
    # Satellite Map (Toggle)
    folium.TileLayer(
        tiles='https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        attr='Esri Satellite',
        name='Satellite View',
        show=False,
        control=True
    ).add_to(m)

    # Add India States with thin dotted lines
    try:
        # Use local file
        states_geojson_path = os.path.join("INDIA", "INDIA_STATES.geojson")
        if os.path.exists(states_geojson_path):
            folium.GeoJson(
                states_geojson_path,
                name="India States",
                style_function=lambda x: {
                    'color': '#ffffff',
                    'weight': 1,
                    'dashArray': '2, 5',
                    'fillOpacity': 0,
                    'opacity': 0.3
                }
            ).add_to(m)
        else:
            print(f"India states file not found at {states_geojson_path}")
    except Exception as e:
        print(f"Could not load India states: {e}")

    # Add threat zones
    colors = {"yellow": "#eab308", "orange": "#f97316", "red": "#ef4444"}
    
    # Helper to get count for a color
    def get_count(color):
        if not counts_data: return 0
        for item in counts_data:
            if item['zone_color'] == color:
                return item['count']
        return 0

    for idx, row in gdf.iterrows():
        zone_color = row.get('zone_color', 'red')
        count = get_count(zone_color)
        zm = (zone_metrics or {}).get(zone_color, {})
        tooltip_text = (
            f"{zone_color.capitalize()} Zone | "
            f"Buildings: {count} | "
            f"Max Dist: {zm.get('max_dist', 'N/A')} | "
            f"Total Area: {zm.get('total_area', '--')} | "
            f"Exclusive Area: {zm.get('exclusive_area', '--')}"
        )
        
        folium.GeoJson(
            row.geometry,
            name=f"{zone_color.capitalize()} Zone",
            style_function=lambda x, color=colors.get(zone_color, 'blue'): {
                'color': color,
                'weight': 2,
                'fillColor': color,
                'fillOpacity': 0.3
            },
            tooltip=tooltip_text
        ).add_to(m)

    if source_point_wgs84 is not None:
        folium.CircleMarker(
            location=[source_point_wgs84[1], source_point_wgs84[0]],
            radius=6,
            color='#ffffff',
            weight=2,
            fill=True,
            fill_color='#ef4444',
            fill_opacity=1.0,
            tooltip="ALOHA Source Point"
        ).add_to(m)

    # Add buildings if available
    if buildings_gdf is not None and not buildings_gdf.empty:
        folium.GeoJson(
            buildings_gdf,
            name="Buildings",
            style_function=lambda x: {
                'color': '#60a5fa', 
                'weight': 1, 
                'fillColor': '#3b82f6',
                'fillOpacity': 0.7
            },
            tooltip="Building"
        ).add_to(m)

    # Add layer control to toggle Satellite view, positioned on the left to avoid the right-side panel
    folium.LayerControl(position='topleft').add_to(m)

    return m._repr_html_()

# Route to handle file upload and display results
@app.route('/', methods=['GET', 'POST'])
def index():
    if request.method == 'POST':
        # Check if a file was uploaded
        if 'kml_file' not in request.files:
            return redirect(request.url)
        
        file = request.files['kml_file']
        if file.filename == '':
            return redirect(request.url)
        
        if file:
            # Save the uploaded file
            filename = os.path.basename(file.filename)
            kml_path = os.path.join(app.config['UPLOAD_FOLDER'], filename)
            file.save(kml_path)

            # Generate the map and building counts
            counts_data, map_html, zone_metrics, error_message = generate_map(kml_path)
            
            # Format counts for the template
            counts = {'red': 0, 'orange': 0, 'yellow': 0}
            if counts_data:
                for item in counts_data:
                    counts[item['zone_color']] = item['count']

            return render_template('index.html', map_html=map_html, counts=counts, zone_metrics=zone_metrics, error_message=error_message)

    # Default GET request
    return render_template('index.html', map_html=None, counts=None, zone_metrics=None, error_message=None)


@app.route('/download/aiihph-kml')
def download_aiihph_kml():
    return send_from_directory(
        app.config['UPLOAD_FOLDER'],
        'AIIHPH_BN_CAMPUS_AMMONIA.kml',
        as_attachment=True
    )


@app.route('/download/google-earth-pro')
def download_google_earth_pro():
    return send_from_directory(
        os.path.dirname(os.path.abspath(__file__)),
        'GoogleEarthProSetup.exe',
        as_attachment=True
    )

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5000, debug=True)
