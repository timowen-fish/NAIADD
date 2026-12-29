import { useEffect, useMemo, useRef, useState } from "react";
import {
  CircleMarker,
  GeoJSON,
  MapContainer,
  Popup,
  TileLayer,
  useMap,
  ZoomControl,
} from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

import type { LocationRecord } from "../../types/location";
import { getSiteIndex, saveCurrentLocation } from "../../services/siteService";
import { useProductionRevision } from "../../hooks/useProductionRevision";
import { WORKFLOW_SESSION_EVENT } from "../../services/surveySessionService";
import { DELIVERY_CHANGED } from "../../services/submissionDeliveryStore";

import "../../styles/ExistingSiteStep.css";

type LocationTable = LocationRecord & Record<string, unknown>;

type ExistingSiteStepProps = {
  uid: string;
  onBack: () => void;
  savedLocation?: LocationRecord | null;
  onLocationSaved: (locationTable: LocationRecord) => void;
};

type BasemapType = "dark" | "satellite" | "street";

type ExistingSiteDataSource = "snapshot" | "cached" | "empty";

type SiteRecord = LocationTable & {
  SiteID: string;
  SiteName: string;
  Waterbody?: string;
  County?: string;
  DownstreamLat: number;
  DownstreamLong: number;
  DraftSource?: "snapshot" | "registered" | "draft" | "pending" | "fallback";
  PendingSourceFileId?: string;
  PendingSourceFileName?: string;
};

const virginiaCenter: [number, number] = [37.55, -78.6];

type NominatimLocationResult = {
  latitude: number;
  longitude: number;
  label: string;
  type: string;
  addressType: string;
  category: string;
  county: string;
};


type CountyBoundaryFeature = GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon, Record<string, unknown>>;
let countyBoundaryCache: GeoJSON.FeatureCollection | null = null;

function normalizeCountyName(value: string) {
  return value.toLowerCase().replace(/\b(county|city of|city)\b/g, "").replace(/[^a-z0-9]/g, "");
}

async function loadCountyBoundary(countyName: string): Promise<CountyBoundaryFeature | null> {
  if (!countyName.trim()) return null;
  if (!countyBoundaryCache) {
    const response = await fetch("/spatial/counties.geojson", { cache: "no-cache" });
    if (!response.ok) throw new Error(`Could not load county boundaries (${response.status}).`);
    countyBoundaryCache = (await response.json()) as GeoJSON.FeatureCollection;
  }
  const target = normalizeCountyName(countyName);
  const fields = ["County_Nam", "County", "COUNTY", "NAME", "Name", "NAMELSAD"];
  const match = countyBoundaryCache.features.find((feature) => {
    const props = (feature.properties || {}) as Record<string, unknown>;
    return fields.some((field) => normalizeCountyName(String(props[field] || "")) === target);
  });
  if (!match || (match.geometry.type !== "Polygon" && match.geometry.type !== "MultiPolygon")) return null;
  return match as CountyBoundaryFeature;
}

function FitCountyBoundary({ feature }: { feature: CountyBoundaryFeature | null }) {
  const map = useMap();
  useEffect(() => {
    if (!feature) return;
    const bounds = L.geoJSON(feature).getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [28, 28], maxZoom: 12 });
  }, [feature, map]);
  return null;
}

let lastNominatimRequestAt = 0;

async function waitForNominatimRateLimit() {
  const elapsed = Date.now() - lastNominatimRequestAt;
  const remaining = 1100 - elapsed;

  if (remaining > 0) {
    await new Promise<void>((resolve) =>
      window.setTimeout(resolve, remaining),
    );
  }

  lastNominatimRequestAt = Date.now();
}

async function searchVirginiaWithNominatim(
  rawQuery: string,
): Promise<NominatimLocationResult[]> {
  const query = rawQuery.trim();

  if (!query) {
    throw new Error(
      "Enter an address, road, waterbody, county, park, forest, or place to search.",
    );
  }

  if (!navigator.onLine) {
    throw new Error("Map location search is unavailable while offline.");
  }

  await waitForNominatimRateLimit();

  const searchQuery = /\b(virginia|va)\b/i.test(query)
    ? query
    : `${query}, Virginia`;

  const params = new URLSearchParams({
    format: "jsonv2",
    q: searchQuery,
    countrycodes: "us",
    viewbox: "-83.8,39.6,-75.0,36.4",
    bounded: "1",
    limit: "6",
    addressdetails: "1",
    dedupe: "1",
  });

  const response = await fetch(
    `https://nominatim.openstreetmap.org/search?${params.toString()}`,
    {
      method: "GET",
      headers: { Accept: "application/json" },
    },
  );

  if (!response.ok) {
    throw new Error(
      `Location search is temporarily unavailable (${response.status}).`,
    );
  }

  const rawResults = (await response.json()) as Array<{
    lat?: string;
    lon?: string;
    display_name?: string;
    type?: string;
    class?: string;
    addresstype?: string;
    address?: { county?: string };
  }>;

  const results = rawResults
    .map((result) => ({
      latitude: Number(result.lat),
      longitude: Number(result.lon),
      label: String(result.display_name || query),
      type: String(result.type || "location"),
      addressType: String(result.addresstype || ""),
      category: String(result.class || ""),
      county: String(result.address?.county || ""),
    }))
    .filter(
      (result) =>
        Number.isFinite(result.latitude) &&
        Number.isFinite(result.longitude) &&
        result.latitude >= 36.4 &&
        result.latitude <= 39.6 &&
        result.longitude >= -83.8 &&
        result.longitude <= -75.0,
    );

  if (results.length === 0) {
    throw new Error(
      "No matching Virginia location was found. Try an address, road, waterbody, county, state park, state forest, or place name.",
    );
  }

  return results;
}

function isCountySearchResult(result: NominatimLocationResult) {
  const addressType = result.addressType.toLowerCase();
  const type = result.type.toLowerCase();
  const firstLabelPart = result.label.split(",")[0]?.trim() || "";

  return (
    addressType === "county" ||
    type === "county" ||
    /\bcounty\b/i.test(firstLabelPart)
  );
}

function asString(value: unknown): string { return value==null?"":String(value); }
function asNumber(value: unknown): number {
  if (value === null || value === undefined || String(value).trim()==="") return NaN;
  const n=Number(value); return Number.isFinite(n)?n:NaN;
}
function MapSizeInvalidator({
  basemap,
  siteCount,
}: {
  basemap: BasemapType;
  siteCount: number;
}) {
  const map = useMap();

  useEffect(() => {
    const invalidate = () => {
      map.invalidateSize();
    };

    const timers = [0, 120, 300, 650, 1000].map((delay) =>
      window.setTimeout(invalidate, delay),
    );

    const container = map.getContainer();
    const parent = container.parentElement;

    let resizeObserver: ResizeObserver | null = null;

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => invalidate());

      resizeObserver.observe(container);

      if (parent) {
        resizeObserver.observe(parent);
      }
    }

    window.addEventListener("resize", invalidate);

    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      window.removeEventListener("resize", invalidate);

      if (resizeObserver) {
        resizeObserver.disconnect();
      }
    };
  }, [map, basemap, siteCount]);

  return null;
}

function FlyToSelectedSite({ site }: { site: SiteRecord | undefined }) {
  const map = useMap();

  useEffect(() => {
    if (!site) return;

    map.flyTo([site.DownstreamLat, site.DownstreamLong], 15, {
      duration: 1.1,
    });
  }, [map, site]);

  return null;
}


function FlyToCurrentLocation({
  latitude,
  longitude,
  trigger,
}: {
  latitude: number | null;
  longitude: number | null;
  trigger: number;
}) {
  const map = useMap();

  useEffect(() => {
    if (
      latitude === null ||
      longitude === null ||
      trigger === 0
    ) {
      return;
    }

    map.flyTo([latitude, longitude], 15, {
      duration: 1.1,
    });
  }, [latitude, longitude, trigger, map]);

  return null;
}

function ExistingSiteStep({
  uid,
  onBack,
  savedLocation = null,
  onLocationSaved,
}: ExistingSiteStepProps) {
  const [sites, setSites] = useState<SiteRecord[]>([]);
  const [selectedSiteId, setSelectedSiteId] = useState("");
  const [searchText, setSearchText] = useState("");
  const [mapSearchText, setMapSearchText] = useState("");
  const [mapSearching, setMapSearching] = useState(false);
  const [mapSearchMessage, setMapSearchMessage] = useState("");
  const [mapSearchResults, setMapSearchResults] = useState<NominatimLocationResult[]>([]);
  const [searchCountyBoundary, setSearchCountyBoundary] = useState<CountyBoundaryFeature | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingSites, setRefreshingSites] = useState(false);
  const [siteStatusMessage, setSiteStatusMessage] = useState("");
  const [dataSource, setDataSource] =
    useState<ExistingSiteDataSource>("empty");
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [basemap, setBasemap] = useState<BasemapType>("satellite");
  const [locatingUser, setLocatingUser] = useState(false);
  const [locationError, setLocationError] = useState("");
  const [currentLocation, setCurrentLocation] = useState<{
    latitude: number | null;
    longitude: number | null;
    trigger: number;
  }>({
    latitude: null,
    longitude: null,
    trigger: 0,
  });
  const [mapSearchLocation, setMapSearchLocation] = useState<{
    latitude: number | null;
    longitude: number | null;
    trigger: number;
  }>({
    latitude: null,
    longitude: null,
    trigger: 0,
  });

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  const revision = useProductionRevision();
  const requestId = useRef(0);
  const manualRefresh = useRef(false);
  async function loadSitesFromSources(refresh = false) {
    const id = ++requestId.current;
    if (refresh) {manualRefresh.current=true;setRefreshingSites(true);}
    setSiteStatusMessage(refresh ? "Refreshing production, registered, draft and pending sites…" : "Loading NAIADD sites…");
    try {
      const result = await getSiteIndex(uid,refresh);
      if (id!==requestId.current) return;
      setSites(result.sites as unknown as SiteRecord[]);
      setDataSource(result.sites.length ? (result.cached ? "cached" : "snapshot") : "empty");
      setSiteStatusMessage(`Published mapped sites: ${result.publishedCount.toLocaleString()} · Additional registered/draft/pending sites: ${Math.max(0,result.sites.length-result.publishedCount).toLocaleString()}.` +
        (result.warnings.length ? " " + result.warnings.join(" ") : ""));
    } catch (error) {
      if(id===requestId.current) setSiteStatusMessage(error instanceof Error?error.message:"Unable to load sites.");
    } finally {
      if(id===requestId.current){setLoading(false);setRefreshingSites(false);manualRefresh.current=false;}
    }
  }
  function refreshSiteCache() { if(!manualRefresh.current) void loadSitesFromSources(true); }
  useEffect(()=>{
    if (!manualRefresh.current) void loadSitesFromSources();
  },[uid,revision]);
  useEffect(()=>{
    const reload=()=>{if(!manualRefresh.current) void loadSitesFromSources();};
    window.addEventListener(WORKFLOW_SESSION_EVENT,reload);
    window.addEventListener(DELIVERY_CHANGED,reload);
    return ()=>{
      requestId.current++;
      window.removeEventListener(WORKFLOW_SESSION_EVENT,reload);
      window.removeEventListener(DELIVERY_CHANGED,reload);
    };
  },[uid]);

  useEffect(() => {
    if (
      savedLocation?.EntryMode !== "existing" ||
      !savedLocation.SiteID ||
      sites.length === 0
    ) {
      return;
    }

    const match = sites.find(
      (site) => site.SiteID === savedLocation.SiteID,
    );

    if (!match) return;

    setSelectedSiteId(match.SiteID);
    setSearchText(match.SiteName || match.Waterbody || match.SiteID);
  }, [savedLocation, sites]);

  const selectedSite = useMemo(
    () => sites.find((site) => site.SiteID === selectedSiteId),
    [sites, selectedSiteId],
  );

  const filteredSites = useMemo(() => {
    const query = searchText.trim().toLowerCase();

    if (!query) return sites.slice(0, 80);

    return sites
      .map((site) => {
        const siteId = site.SiteID.toLowerCase();
        const siteName = site.SiteName.toLowerCase();
        const waterbody = (site.Waterbody || "").toLowerCase();
        const county = (site.County || "").toLowerCase();

        let rank: number | null = null;

        if (siteId === query) rank = 0;
        else if (siteName === query) rank = 1;
        else if (waterbody === query) rank = 2;
        else if (siteId.startsWith(query)) rank = 3;
        else if (siteName.startsWith(query)) rank = 4;
        else if (waterbody.startsWith(query)) rank = 5;
        else if (siteName.includes(query)) rank = 6;
        else if (waterbody.includes(query)) rank = 7;
        else if (siteId.includes(query)) rank = 8;
        else if (county.startsWith(query)) rank = 9;
        else if (county.includes(query)) rank = 10;

        return { site, rank };
      })
      .filter(
        (item): item is { site: SiteRecord; rank: number } =>
          item.rank !== null,
      )
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;

        const waterbodyCompare = (a.site.Waterbody || "").localeCompare(
          b.site.Waterbody || "",
        );

        if (waterbodyCompare !== 0) return waterbodyCompare;

        return a.site.SiteName.localeCompare(b.site.SiteName);
      })
      .slice(0, 120)
      .map((item) => item.site);
  }, [sites, searchText]);

  function selectSite(site: SiteRecord) {
    setSelectedSiteId(site.SiteID);
  }

  function saveSiteAndContinue(site: SiteRecord) {
    try {
      /*
       * Keep the selected location entirely JSON/Firestore safe.
       *
       * This mirrors the working VADMA implementation: every optional text
       * field is materialized as an empty string instead of `undefined`.
       * Firestore rejects undefined field values when the updated survey
       * session is autosaved immediately after advancing to Step 2.
       */
      const downstreamLat = asNumber(site.DownstreamLat);
      const downstreamLong = asNumber(site.DownstreamLong);
      const upstreamLat = asNumber(site.UpstreamLat);
      const upstreamLong = asNumber(site.UpstreamLong);

      const safeSite: LocationRecord = {
        EntryMode: "existing",
        SiteID: asString(site.SiteID).trim(),
        SiteID_AccessDB: asString(site.SiteID_AccessDB).trim(),
        SiteID_Previous: asString(site.SiteID_Previous).trim(),
        SiteName: asString(site.SiteName).trim(),
        Waterbody: asString(site.Waterbody).trim(),

        LatitudeDD: downstreamLat,
        LongitudeDD: downstreamLong,
        DownstreamLat: downstreamLat,
        DownstreamLong: downstreamLong,

        UpstreamLat: Number.isFinite(upstreamLat)
          ? upstreamLat
          : null,
        UpstreamLong: Number.isFinite(upstreamLong)
          ? upstreamLong
          : null,

        LocDescription: asString(site.LocDescription).trim(),
        County: asString(site.County).trim(),
        State: asString(site.State).trim(),
        RiverBasin: asString(site.RiverBasin).trim(),
        HUC7: asString(site.HUC7).trim(),
        PhysiographicProvince: asString(
          site.PhysiographicProvince,
        ).trim(),
        RoadName: asString(site.RoadName).trim(),
        RoadNumber: asString(site.RoadNumber).trim(),
        createdBy: asString(site.createdBy).trim(),
      };

      if (
        !safeSite.SiteID ||
        !safeSite.SiteName ||
        !Number.isFinite(safeSite.LatitudeDD) ||
        !Number.isFinite(safeSite.LongitudeDD) ||
        !Number.isFinite(safeSite.DownstreamLat) ||
        !Number.isFinite(safeSite.DownstreamLong)
      ) {
        throw new Error(
          "The selected site does not contain valid NAIADD location information.",
        );
      }

      saveCurrentLocation(safeSite);
      onLocationSaved(safeSite);
    } catch (error) {
      console.error(
        "Unable to use the selected existing site:",
        error,
      );

      setSiteStatusMessage(
        error instanceof Error
          ? `Unable to use this site: ${error.message}`
          : "Unable to use the selected site.",
      );
    }
  }

  function saveSelectedSite() {
    if (!selectedSite) return;
    saveSiteAndContinue(selectedSite);
  }

  function zoomToCurrentLocation() {
    setLocationError("");

    if (!navigator.geolocation) {
      setLocationError(
        "Current location is not available on this device.",
      );
      return;
    }

    setLocatingUser(true);

    navigator.geolocation.getCurrentPosition(
      (position) => {
        setCurrentLocation((current) => ({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          trigger: current.trigger + 1,
        }));
        setLocatingUser(false);
      },
      () => {
        setLocationError(
          "Unable to access your current location. Check browser location permissions.",
        );
        setLocatingUser(false);
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 60000,
      },
    );
  }

  async function searchMapLocation() {
    if (mapSearching) return;

    setMapSearchMessage("");
    setMapSearchResults([]);
    setMapSearching(true);

    try {
      const results = await searchVirginiaWithNominatim(mapSearchText);
      setMapSearchResults(results);
      setMapSearchMessage(
        `${results.length} matching Virginia location${results.length === 1 ? "" : "s"} found. Choose one to move the map.`,
      );
    } catch (error) {
      setMapSearchMessage(
        error instanceof Error
          ? error.message
          : "Unable to search for that location.",
      );
    } finally {
      setMapSearching(false);
    }
  }

  async function chooseMapSearchResult(result: NominatimLocationResult) {
    setMapSearchResults([]);
    setSearchCountyBoundary(null);

    const isCountyResult = isCountySearchResult(result);
    if (isCountyResult && result.county) {
      try {
        const boundary = await loadCountyBoundary(result.county);
        if (boundary) {
          setSearchCountyBoundary(boundary);
          setMapSearchMessage(`Showing the ${result.county} boundary. This does not select a NAIADD sampling site.`);
          return;
        }
      } catch (error) {
        console.warn("Unable to load county boundary:", error);
      }
    }

    setMapSearchLocation((current) => ({
      latitude: result.latitude,
      longitude: result.longitude,
      trigger: current.trigger + 1,
    }));
    setMapSearchMessage(`Map centered on ${result.label}. This does not select a NAIADD sampling site.`);
  }

  return (
    <main className="app existingSitePage">
      {(dataSource === "cached" || !isOnline) && (
        <div className="existingSiteOfflineNotice">
          Using the locally cached NAIADD site index. Basemap tiles may be
          limited to areas previously viewed.
        </div>
      )}

      {dataSource === "empty" && !loading && (
        <div className="existingSiteOfflineNotice warning">
          Existing sites are not cached on this device yet. Sync the production
          snapshot, then use Refresh Sites.
        </div>
      )}

      <button type="button" className="backButton" onClick={onBack}>
        ← Back to Location Options
      </button>

      <section className="stepHeader">
        <div className="stepIcon">⧉</div>

        <div>
          <p className="stepKicker">Use Existing Sampling Site</p>
          <h1>Existing Site Location</h1>
          <p>
            Search by site name, waterbody, SiteID, or county, then confirm the
            site on the map.
          </p>
        </div>
      </section>

      <section className="existingSiteCard">
        <div className="mapHeaderRow">
          <div>
            <h2>Search Sites</h2>
            <p className="thinText">
              {sites.length.toLocaleString()} NAIADD site
              {sites.length === 1 ? "" : "s"} loaded.
            </p>
          </div>

          <button
            type="button"
            className="clearSearchButton"
            onClick={refreshSiteCache}
            disabled={refreshingSites}
          >
            {refreshingSites ? "Refreshing…" : "Refresh Sites"}
          </button>
        </div>

        <div className="siteSearchBox">
          <input
            className="input"
            value={searchText}
            onChange={(event) => {
              setSearchText(event.target.value);
              setSelectedSiteId("");
            }}
            placeholder="Search site name, waterbody, SiteID, or county…"
          />

          {searchText && (
            <button
              type="button"
              className="clearSearchButton"
              onClick={() => {
                setSearchText("");
                setSelectedSiteId("");
              }}
            >
              Clear
            </button>
          )}
        </div>

        <div className="siteResultList">
          {filteredSites.map((site) => (
            <button
              key={site.SiteID}
              type="button"
              className={`siteResult ${
                site.SiteID === selectedSiteId ? "siteResultActive" : ""
              }`}
              onClick={() => selectSite(site)}
            >
              <strong>{site.SiteName}{site.DraftSource === "draft" ? " • Local draft" : site.DraftSource === "pending" ? " • Pending submission" : site.DraftSource === "registered" ? " • Registered site" : ""}</strong>
              <span>{site.Waterbody || "Unknown Waterbody"}</span>
              <small>
                {site.SiteID}
                {site.County ? ` • ${site.County}` : ""}
              </small>
            </button>
          ))}
        </div>

        {siteStatusMessage && (
          <p className="thinText">{siteStatusMessage}</p>
        )}
      </section>

      <section className="existingSiteCard">
        <div className="mapHeaderRow">
          <div>
            <h2>Site Map</h2>
            <p className="thinText">
              All {sites.length.toLocaleString()} loaded sites are displayed.
              Select a site from the list or directly from the map.
            </p>
          </div>

          <div className="basemapOptionsGroup" aria-label="Basemap Options">
            <span className="basemapOptionsLabel">Basemap Options</span>

            <button
              type="button"
              className={`basemapOptionButton ${
                basemap === "dark" ? "active" : ""
              }`}
              onClick={() => setBasemap("dark")}
            >
              Dark
            </button>

            <button
              type="button"
              className={`basemapOptionButton ${
                basemap === "satellite" ? "active" : ""
              }`}
              onClick={() => setBasemap("satellite")}
            >
              Satellite
            </button>

            <button
              type="button"
              className={`basemapOptionButton ${
                basemap === "street" ? "active" : ""
              }`}
              onClick={() => setBasemap("street")}
            >
              Streets
            </button>

            <button
              type="button"
              className="basemapOptionButton"
              onClick={zoomToCurrentLocation}
              disabled={locatingUser}
              aria-label="Zoom to my current location"
              title="Zoom to my current location"
            >
              {locatingUser ? "…" : "⌖"}
            </button>
          </div>
        </div>

        <div className="siteSearchBox">
          <input
            className="input"
            value={mapSearchText}
            onChange={(event) => setMapSearchText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void searchMapLocation();
              }
            }}
            placeholder="Search road, town, county, park, or address…"
            aria-label="Search Virginia map location"
          />

          <button
            type="button"
            className="clearSearchButton"
            onClick={() => void searchMapLocation()}
            disabled={mapSearching || !mapSearchText.trim() || !isOnline}
          >
            {mapSearching ? "Searching…" : "Search Map"}
          </button>

          {mapSearchText && (
            <button
              type="button"
              className="clearSearchButton"
              onClick={() => {
                setMapSearchText("");
                setMapSearchMessage("");
                setMapSearchResults([]);
                setSearchCountyBoundary(null);
              }}
            >
              Clear
            </button>
          )}
        </div>

        <p className="thinText">
          OpenStreetMap search is for map navigation only. Selecting a NAIADD
          site still requires using the site controls below. Search is submitted
          only when you press Search Map or Enter.
        </p>

        {mapSearchResults.length > 0 && (
          <div className="siteResultList">
            {mapSearchResults.map((result, index) => (
              <button
                key={`${result.latitude}-${result.longitude}-${index}`}
                type="button"
                className="siteResult"
                onClick={() => chooseMapSearchResult(result)}
              >
                <strong>{result.label}</strong>
                <small>{result.type.replace(/_/g, " ")}</small>
              </button>
            ))}
          </div>
        )}

        {mapSearchMessage && (
          <p className="thinText">{mapSearchMessage}</p>
        )}

        <p className="thinText">
          Search data © OpenStreetMap contributors, via Nominatim.
        </p>

        <div className="leafletMap modernLeafletMap">
          <MapContainer
            center={virginiaCenter}
            zoom={7}
            minZoom={6}
            maxZoom={18}
            scrollWheelZoom={true}
            preferCanvas={true}
            zoomControl={false}
            attributionControl={false}
            style={{
              height: "100%",
              width: "100%",
              background: "#111827",
            }}
          >
            <MapSizeInvalidator basemap={basemap} siteCount={sites.length} />

            <FitCountyBoundary feature={searchCountyBoundary} />

            {searchCountyBoundary && (
              <GeoJSON
                key={JSON.stringify(searchCountyBoundary.properties || {})}
                data={searchCountyBoundary}
                style={{ weight: 4, opacity: 1, fillOpacity: 0.06 }}
                interactive={false}
              />
            )}

            {basemap === "dark" ? (
              <TileLayer
                key="dark-basemap"
                attribution="&copy; OpenStreetMap contributors &copy; CARTO"
                url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
              />
            ) : basemap === "street" ? (
              <TileLayer
                key="street-basemap"
                attribution="&copy; OpenStreetMap contributors"
                url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              />
            ) : (
              <TileLayer
                key="satellite-basemap"
                attribution="Tiles &copy; Esri"
                url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
              />
            )}

            <ZoomControl position="bottomright" />
            <FlyToSelectedSite site={selectedSite} />
            <FlyToCurrentLocation
              latitude={currentLocation.latitude}
              longitude={currentLocation.longitude}
              trigger={currentLocation.trigger}
            />
            <FlyToCurrentLocation
              latitude={mapSearchLocation.latitude}
              longitude={mapSearchLocation.longitude}
              trigger={mapSearchLocation.trigger}
            />

            {currentLocation.latitude !== null &&
              currentLocation.longitude !== null && (
                <CircleMarker
                  center={[
                    currentLocation.latitude,
                    currentLocation.longitude,
                  ]}
                  radius={8}
                  pathOptions={{
                    color: "#ffffff",
                    fillColor: "#2563eb",
                    fillOpacity: 0.9,
                    opacity: 1,
                    weight: 3,
                  }}
                >
                  <Popup className="modernPopup">
                    <strong>Your Current Location</strong>
                  </Popup>
                </CircleMarker>
              )}

            {sites.map((site) => {
              const isSelected = site.SiteID === selectedSiteId;

              return (
                <CircleMarker
                  key={site.SiteID}
                  center={[site.DownstreamLat, site.DownstreamLong]}
                  radius={isSelected ? 7 : 3.25}
                  pathOptions={{
                    color: isSelected
                      ? "#ffd29a"
                      : "rgba(255, 255, 255, 0.78)",
                    fillColor: isSelected ? "#ff9f43" : "#6b7280",
                    fillOpacity: isSelected ? 0.98 : 0.78,
                    opacity: 1,
                    weight: isSelected ? 2.6 : 1.1,
                  }}
                  eventHandlers={{
                    click: () => selectSite(site),
                  }}
                >
                  <Popup className="modernPopup">
                    <strong>{site.SiteName}</strong>
                    <br />
                    Waterbody: {site.Waterbody || "Unknown"}
                    <br />
                    County: {site.County || "Unknown"}
                    <br />
                    SiteID: {site.SiteID}
                    <br />
                    <button
                      type="button"
                      className="popupButton"
                      onClick={() => saveSiteAndContinue(site)}
                    >
                      Select Site
                    </button>
                  </Popup>
                </CircleMarker>
              );
            })}
          </MapContainer>
        </div>

        {locationError && (
          <p className="coordinateError">{locationError}</p>
        )}
      </section>

      {selectedSite && (
        <section className="existingSiteCard selectedSiteCard">
          <h2>Selected Site Details</h2>

          <div className="detailsGrid">
            <div>
              <small>Site Name</small>
              <strong>{selectedSite.SiteName}</strong>
            </div>

            <div>
              <small>Waterbody</small>
              <strong>{selectedSite.Waterbody || "—"}</strong>
            </div>

            <div>
              <small>SiteID</small>
              <strong>{selectedSite.SiteID}</strong>
            </div>

            <div>
              <small>County</small>
              <strong>{selectedSite.County || "—"}</strong>
            </div>

            <div>
              <small>State</small>
              <strong>{selectedSite.State || "—"}</strong>
            </div>

            <div>
              <small>River Basin</small>
              <strong>{selectedSite.RiverBasin || "—"}</strong>
            </div>

            <div>
              <small>Downstream</small>
              <strong>
                {selectedSite.DownstreamLat.toFixed(6)},{" "}
                {selectedSite.DownstreamLong.toFixed(6)}
              </strong>
            </div>
          </div>

          <div className="actionBar desktopStepActions">
            <button
              type="button"
              className="primaryActionBtn"
              onClick={saveSelectedSite}
            >
              Use This Site
            </button>
          </div>
        </section>
      )}

      {selectedSite && (
        <div className="mobileStepFooter mobileStepFooterSingle">
          <button
            type="button"
            className="mobileStepPrimaryAction"
            onClick={saveSelectedSite}
          >
            Use This Site
          </button>
        </div>
      )}
    </main>
  );
}

export default ExistingSiteStep;
