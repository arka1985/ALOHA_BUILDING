from flask import Flask, render_template, request, redirect, url_for
import geopandas as gpd
import folium
import overturemaps
import pandas as pd
from shapely.geometry import Polygon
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


# Function to generate the map and building counts
def generate_map(kml_path):
    # Load the threat zones from the KML file
    try:
        try:
            gdf = gpd.read_file(kml_path, layer="Aloha Threat Zones")
        except Exception:
            # Fallback: try reading the default layer when 'Aloha Threat Zones' is absent
            gdf = gpd.read_file(kml_path)
    except Exception as e:
        print(f"Error reading KML: {e}")
        return None, None, f"Error reading KML: {e}"

    if gdf.empty:
        return None, None, "No features found in KML file."

    # Keep only polygon threat zones and exclude wind direction confidence lines
    gdf = gdf[gdf.geometry.geom_type.isin(["Polygon", "MultiPolygon"])].copy()
    if "Name" in gdf.columns:
        gdf["zone_color"] = gdf["Name"].apply(classify_zone_color)
        gdf = gdf[gdf["zone_color"].notna()].copy()
    else:
        gdf["zone_color"] = "red"

    if gdf.empty:
        return None, None, "No Red, Orange, or Yellow threat zone polygons found in KML."

    # Fix geometries and reproject to WGS84
    gdf = gdf.to_crs("EPSG:4326")
    gdf["geometry"] = gdf.geometry.buffer(0)

    # Fetch building data from Overture Maps
    bbox = gdf.total_bounds  # (minx, miny, maxx, maxy)
    south, west, north, east = bbox[1], bbox[0], bbox[3], bbox[2]

    # Validate bounding box coordinates
    if not (-90 <= south <= 90 and -90 <= north <= 90 and -180 <= west <= 180 and -180 <= east <= 180):
        return None, None, "Invalid bounding box coordinates in KML."

    try:
        print("Fetching AI building data from Overture Maps...")
        # overturemaps bbox is (xmin, ymin, xmax, ymax) which is (west, south, east, north)
        buildings_gdf = overturemaps.geodataframe('building', bbox=(west, south, east, north))
        print(f"Fetched {len(buildings_gdf)} buildings from Overture Maps.")
    except ImportError:
        msg = "Error: overturemaps is not installed. Please run: pip install overturemaps"
        print(msg)
        return None, None, msg
    except Exception as e:
        msg = f"Error fetching building data from Overture Maps: {e}"
        print(msg)
        return None, None, msg

    if buildings_gdf.empty:
        print("No buildings found in Overture Maps for this area.")
        return [], create_folium_map(gdf, None, south, west, north, east), None

    if buildings_gdf.crs is None or buildings_gdf.crs != "EPSG:4326":
        buildings_gdf = buildings_gdf.set_crs("EPSG:4326", allow_override=True)
    
    # Drop all columns except geometry to prevent JSON serialization errors (like ndarray)
    buildings_gdf = buildings_gdf[['geometry']]

    buildings_gdf = buildings_gdf.to_crs(gdf.crs)
    buildings_gdf["geometry"] = buildings_gdf.geometry.buffer(0)

    # Reproject to local UTM zone for accurate area calculations
    utm_crs = gdf.estimate_utm_crs() or "EPSG:32645"
    buildings_gdf = buildings_gdf.to_crs(utm_crs)
    gdf_utm = gdf.to_crs(utm_crs)
    
    # Calculate ORIGINAL building area before any intersection
    buildings_gdf["building_area"] = buildings_gdf.geometry.area

    # Spatial join with intersects (this is 100x faster than clip)
    buildings_within_zones = gpd.sjoin(buildings_gdf, gdf_utm, how="inner", predicate="intersects")

    if buildings_within_zones.empty:
         return [], create_folium_map(gdf, None, south, west, north, east), None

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
        
    return counts_data, create_folium_map(gdf, valid_buildings, south, west, north, east, counts_data), None

def create_folium_map(gdf, buildings_gdf, south, west, north, east, counts_data=None):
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
        
        folium.GeoJson(
            row.geometry,
            name=f"{zone_color.capitalize()} Zone",
            style_function=lambda x, color=colors.get(zone_color, 'blue'): {
                'color': color,
                'weight': 2,
                'fillColor': color,
                'fillOpacity': 0.3
            },
            tooltip=f"{zone_color.capitalize()} Zone - Buildings: {count}"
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
            counts_data, map_html, error_message = generate_map(kml_path)
            
            # Format counts for the template
            counts = {'red': 0, 'orange': 0, 'yellow': 0}
            if counts_data:
                for item in counts_data:
                    counts[item['zone_color']] = item['count']

            return render_template('index.html', map_html=map_html, counts=counts, error_message=error_message)

    # Default GET request
    return render_template('index.html', map_html=None, counts=None, error_message=None)

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5000, debug=True)
