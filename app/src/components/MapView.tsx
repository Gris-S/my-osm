import { pickPoi, poiAllowOverlap, poiIconsOpacity, poiSortKey } from "./map/poiPick";
import { installRoadShields } from "./map/roadShields";
import { memo, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import * as maplibregl from "maplibre-gl";
import type { Map as MLMap, MapMouseEvent } from "maplibre-gl";
import { CONFIG } from "../config";
import type { Basemap } from "../hooks/useBasemap";
import type { Theme } from "../hooks/useTheme";
import type { FilterGroupId } from "../filters";
import { setSearchMap } from "../search/mapFocus";
import { collectTilePois, rememberPlaces, VECTOR_SOURCE_ID } from "../services/tilePois";
import { gapCellsKey, GAP_MIN_ZOOM, loadTileGaps, TILE_GAP_GROUPS } from "../services/tileGaps";
import { isTransitStop } from "../services/idfm";
import { getTrafficEvents, type TrafficEvent } from "../services/traffic";
import { getLinesForStops, type StopLines } from "../services/idfmNetwork";
import { capabilityAt } from "../transport/registry";
import { rememberedStopLines, subscribeStopLines } from "../transport/stopLinesStore";
import { TRANSITOUS_STOPS } from "../transport/policy";
import { loadStopsInView, stopTilesKey } from "../transport/stops";
import { mergeTransitousStops } from "../transport/stopsMerge";
import { loadLineShape } from "../transport/stations";
import type { PoiStatus } from "./MapStatus";
import type { LonLat, Place, RouteResult, RouteStopMarker } from "../types";

/** Une photo de rue désignée sur la carte. */
export interface StreetPhotoRef {
  id: string;
  /** Séquence dont elle fait partie : c'est elle qui permet d'avancer dans la
      rue, d'une photo à la suivante. La tuile la porte déjà. */
  sequenceId?: string;
  lon: number;
  lat: number;
}
import type { SavedPlace as StoredPlace } from "../hooks/useBookmarks";
import { geoFileBounds, type GeoFile } from "../services/geoFile";
// Navigation guidée — voir `src/navigation/README.md`. La carte n'en connaît
// que la caméra à suivre et le repère du marcheur ; tout le reste est dans ce
// dossier, et se retire avec lui.
import type { NavChoice, NavMapState, CarTraffic } from "../navigation";
import { followConnectivity, installOfflineTiles, offlineTransformRequest } from "../services/offline/nativeTiles";
import { POI_SOURCE_ID, POI_LAYER_ID, POI_ICONS_LAYER_ID, LINE_SHAPE_SOURCE_ID, LINE_SHAPE_LAYER_ID, ROUTE_SOURCE_ID, ROUTE_LAYER_ID, CHOICE_SOURCE_ID, ROUTE_TRAFFIC_SOURCE_ID, RUN_TRACE_SOURCE_ID, RUN_TRACE_CASING_ID, RUN_TRACE_LAYER_ID, MAPILLARY_IMAGE_LAYER_ID, PITCH_3D, styleReady, styleKey, resolveStyle, placesToGeoJSON, routeWidth, collectAttribution, EMPTY_COLLECTION, choicesToGeoJSON, routeTrafficToGeoJSON, routeToGeoJSON, installLineImages, applyRelief, applyBuildingRelief, installMapLayers, applyTraffic, showTrafficEvent, TRAFFIC_EVENT_LAYER_ID, applyMapillary, currentBbox, applyAreaOutline, areaLabelLayers, AREA_LABEL_CLASSES } from "./map/layers";
import { subscribeCompass } from "../navigation/compass";
import { useLatest } from "../hooks/useLatest";
import { applyLive, pickLive, useBikesModeEnabled, useFuelLayerOn, useFuelModeEnabled, useLiveLayer, useShowingChargers, type LiveItem } from "../live";
import { STOP_COLOR, pinElement, waypointPinElement, streetViewElement, dotElement, choiceBubbleElement, incidentElement, navArrowElement } from "./map/markers";
import { NAV_GLIDE_MIN_MS, NAV_GLIDE_MAX_MS, NAV_GLIDE_JUMP_METERS, NAV_FRAME_SLACK_MS, navTuning, subscribeNavTuning, NAV_CAMERA_EASE_MS, type NavCameraPose, type NavGlide, idleGlide, shortestTurn, lerp, easeInOut, samePose } from "./map/navGlide";
import { setMapBearing } from "./map/bearing";
import { distance } from "../navigation/geo";

/** Pendant le glissement d'une navigation, les POI ne sont relus qu'à ce rythme. */
const NAV_POI_REFRESH_MS = 1000;

/** Un lieu enregistré tel que la carte le reçoit : le point et sa couleur. */
type SavedPlace = StoredPlace & { color: string };

const NO_TRACKS: { id: string; color: string; tracks: LonLat[][] }[] = [];
const SAVED_TRACKS_SOURCE_ID = "saved-tracks-source";
const SAVED_TRACKS_LAYER_ID = "saved-tracks-layer";
const GEOFILE_SOURCE_ID = "geofile-source";
const GEOFILE_CASING_ID = "geofile-casing";
const GEOFILE_LAYER_ID = "geofile-layer";
/** Le violet des fichiers ouverts : ni le bleu d'un itinéraire, ni l'orange d'une course. */
export const GEOFILE_COLOR = "#AF52DE";

interface MapViewProps {
  /** Catégories cochées : la carte lit les POI correspondants dans ses tuiles. */
  groups: readonly FilterGroupId[];
  /** Ligne dont les horaires sont ouverts : son tracé est dessiné sur la carte. */
  focusedLine: { lineId: string; color: string } | null;
  /**
   * Résultats d'une recherche d'enseigne. Quand ils sont fournis, la carte
   * n'affiche qu'eux : les catégories sont mises de côté le temps de la
   * recherche.
   */
  brandPlaces: Place[] | null;
  /** Prévient que la carte a bougé depuis la dernière recherche d'enseigne. */
  onBrandStale: () => void;
  /** Rapporte l'emprise visible, pour que la recherche porte sur ce qu'on voit. */
  onViewportChange: (bbox: [number, number, number, number]) => void;
  selectedPlace: Place | null;
  userLocation: LonLat | null;
  /**
   * Les points du parcours, dans l'ordre : départ en vert, arrivée en rouge,
   * étapes en bleu numérotées. Vide hors itinéraire.
   */
  routeStops: RouteStopMarker[];
  /**
   * Vrai quand le panneau d'itinéraire attend qu'on désigne un point : le clic
   * sert alors à répondre, et une photo de rue ne doit pas le happer.
   */
  picking: boolean;
  route: RouteResult | null;
  theme: Theme;
  basemap: Basemap;
  is3D: boolean;
  /** Ombrage du terrain, et volume du sol quand la 3D est allumée. */
  relief: boolean;
  /** Couverture Mapillary affichée sur la carte. */
  mapillary: boolean;
  /** Calque « Trafic » : événements du réseau national, et débit si clé TomTom. */
  traffic: boolean;
  /** Où se tient la vue de rue consultée, et vers où elle regarde. */
  streetPosition: (LonLat & { bearing?: number }) | null;
  /** Clic sur un point de prise de vue : la photo s'ouvre par-dessus la carte. */
  onSelectStreetPhoto: (photo: StreetPhotoRef) => void;
  flyTo: (LonLat & { zoom?: number; initial?: boolean }) | null;
  /**
   * Demande de remise au nord : chaque nouvelle valeur en déclenche une, comme
   * `flyTo`. `null` tant qu'on n'en a jamais demandé.
   */
  northRequest: number | null;
  onSelectPlace: (place: Place) => void;
  onPoiStatusChange: (status: PoiStatus) => void;
  onBackgroundClick: (lonlat: LonLat) => void;
  /**
   * Un clic sur le nom d'une ville ou d'un quartier (étiquette `place` des
   * tuiles). `osmNode` est l'identifiant du nœud OSM ; la position est celle
   * de l'étiquette, pas du clic.
   */
  onSelectArea?: (target: { osmNode: number; kind: string; name: string; lon: number; lat: number }) => void;
  /** Le contour à surligner, celui de la ville ou du quartier ouvert. */
  areaOutline?: GeoJSON.Polygon | GeoJSON.MultiPolygon | null;
  /** Le fichier GPX, KML ou GeoJSON ouvert : ses traces sont dessinées, la carte s'y cadre (ses points passent par `savedPlaces`). */
  geoFile?: GeoFile | null;
  /** Les traces des dossiers de signets allumés, à leur couleur. */
  savedTracks?: { id: string; color: string; tracks: LonLat[][] }[];
  /**
   * Largeur couverte à gauche par la colonne du grand écran (`useWideLayout`),
   * 0 ailleurs. La carte s'en écarte : un lieu choisi se centre dans ce qui
   * reste visible, pas sous la fiche.
   */
  insetLeft?: number;
  /** Lieux enregistrés des dossiers allumés, à la couleur de leur dossier. */
  savedPlaces: SavedPlace[];
  onSelectSaved: (place: SavedPlace) => void;
  /** Ce que MapLibre a refusé de faire : style manquant, WebGL indisponible… */
  onMapError: (message: string) => void;
  /**
   * Les mentions d'attribution des sources réellement employées.
   *
   * Elles sont relevées sur le style lui-même plutôt qu'écrites à la main :
   * elles changent avec le fond de carte et avec chaque calque allumé — relief,
   * photos de rue, trafic, orthophotographie de l'IGN — et une liste figée
   * finirait par créditer une source éteinte ou en oublier une allumée.
   */
  onAttributionChange: (credits: string[]) => void;
  /**
   * Navigation guidée en cours : le repère du marcheur, et la caméra à tenir
   * quand la carte le suit (`camera` vaut `null` dès que l'utilisateur a
   * déplacé la carte lui-même). `null` hors guidage.
   */
  navigation: NavMapState | null;
  /** L'utilisateur a déplacé la carte pendant le guidage : le suivi s'arrête. */
  onNavigationPan: () => void;
  /**
   * Les modes en direct (`src/live/`) peuvent-ils s'afficher ? Faux pendant la
   * navigation voiture, comme tous les autres calques.
   */
  live: boolean;
  /** Une station de vélos, une station-service ou une borne a été touchée. */
  onLivePick: (item: LiveItem) => void;
}

// Protégée contre les rendus inutiles (`memo`), comme les autres composants qui
// restent à l'écran pendant une navigation. `App` se redessine à chaque relevé
// GPS **et** à chaque état sans rapport — une frappe dans la recherche, un menu
// qu'on ouvre — et rien n'obligeait la carte à réexécuter son corps pour autant.
// La comparaison de ses props coûte quelques microsecondes ; le corps, lui,
// enchaîne une trentaine d'effets.
//
// Une prop recréée à chaque rendu annule `memo` sans rien dire : voir
// `onBackgroundClick` dans `App`, rendue stable par `useLatest` exprès pour ça.
export const MapView = memo(function MapView({
  groups,
  focusedLine,
  brandPlaces,
  onBrandStale,
  onViewportChange,
  selectedPlace,
  userLocation,
  routeStops,
  picking,
  route,
  theme,
  basemap,
  is3D,
  relief,
  mapillary,
  traffic,
  streetPosition,
  onSelectStreetPhoto,
  flyTo,
  northRequest,
  onSelectPlace,
  onPoiStatusChange,
  onBackgroundClick,
  onSelectArea,
  areaOutline = null,
  geoFile = null,
  savedTracks = NO_TRACKS,
  insetLeft = 0,
  savedPlaces,
  onSelectSaved,
  onMapError,
  onAttributionChange,
  navigation,
  onNavigationPan,
  live,
  onLivePick,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const selectedMarkerRef = useRef<maplibregl.Marker | null>(null);
  // Vrai dès le premier geste de l'utilisateur sur la carte (voir `flyTo.initial`).
  const userTouchedRef = useRef(false);
  const userMarkerRef = useRef<maplibregl.Marker | null>(null);
  const stopMarkersRef = useRef<maplibregl.Marker[]>([]);
  const savedMarkersRef = useRef<maplibregl.Marker[]>([]);
  const streetMarkerRef = useRef<maplibregl.Marker | null>(null);
  // Navigation guidée : le repère du marcheur, et le rappel qui prévient qu'il
  // a repris la carte en main.
  const navMarkerRef = useRef<maplibregl.Marker | null>(null);
  // Le glissement en cours de la flèche et de la caméra (voir `NavGlide`).
  const navGlideRef = useRef<NavGlide>(idleGlide());
  // Le cap de la boussole, et l'angle continu où le cône a été tourné.
  const compassRef = useRef<number | null>(null);
  const coneAngleRef = useRef<number | null>(null);
  const onSelectAreaRef = useLatest(onSelectArea);
  // Le décalage de la colonne du grand écran, lu par le vol vers un lieu.
  const insetLeftRef = useRef(insetLeft);
  insetLeftRef.current = insetLeft;
  const choiceMarkersRef = useRef<maplibregl.Marker[]>([]);
  const choicesRef = useRef<NavChoice[] | null>(null);
  choicesRef.current = navigation?.choices ?? null;
  const navTrafficRef = useRef<CarTraffic | null>(null);
  navTrafficRef.current = navigation?.traffic ?? null;
  const boldRouteRef = useRef(false);
  boldRouteRef.current = navigation?.boldRoute ?? false;
  /** Dernier cadrage joué, pour ne pas le rejouer à chaque rendu. */
  const navFrameRef = useRef<string | null>(null);
  const onNavigationPanRef = useRef(onNavigationPan);
  onNavigationPanRef.current = onNavigationPan;
  const onMapErrorRef = useRef(onMapError);
  onMapErrorRef.current = onMapError;
  const onAttributionRef = useRef(onAttributionChange);
  onAttributionRef.current = onAttributionChange;
  const onSelectSavedRef = useRef(onSelectSaved);
  onSelectSavedRef.current = onSelectSaved;
  // POI lus dans les tuiles : la carte en est la source, d'où une ref plutôt
  // qu'un état — ils changent à chaque déplacement et ne servent qu'ici.
  const placesRef = useRef<Place[]>([]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  // L'enseigne cherchée ne suit pas les déplacements : la carte garde ses
  // résultats jusqu'à ce qu'on demande explicitement de rechercher ici.
  const brandRef = useRef(brandPlaces);
  brandRef.current = brandPlaces;
  const onBrandStaleRef = useRef(onBrandStale);
  onBrandStaleRef.current = onBrandStale;
  const onViewportRef = useRef(onViewportChange);
  onViewportRef.current = onViewportChange;
  const poiTimer = useRef<number | null>(null);
  /**
   * Ce que la couche des POI montre déjà : sa source (une nouvelle après chaque
   * changement de style) et la liste des lieux. Relire les tuiles sans rien
   * trouver de neuf ne renvoie rien à MapLibre — voir `refreshPois`.
   */
  const poiDrawnRef = useRef<{ source: unknown; signature: string }>({ source: null, signature: "" });
  // Lignes desservant les arrêts visibles, dessinées à la place du pictogramme
  // de catégorie. Elles arrivent après coup — c'est une requête réseau — d'où
  // la ref plutôt qu'un état : la carte se met à jour toute seule.
  const stopLinesRef = useRef<Map<string, StopLines>>(new Map());
  const stopLinesAbort = useRef<AbortController | null>(null);
  const onPoiStatusRef = useRef(onPoiStatusChange);
  onPoiStatusRef.current = onPoiStatusChange;
  const routeRef = useRef<RouteResult | null>(route);
  routeRef.current = route;
  const onSelectRef = useRef(onSelectPlace);
  onSelectRef.current = onSelectPlace;
  const onBackgroundClickRef = useRef(onBackgroundClick);
  onBackgroundClickRef.current = onBackgroundClick;
  const styleKeyRef = useRef(styleKey(theme, basemap));
  const trafficRef = useRef(traffic);
  trafficRef.current = traffic;
  // Les événements lus, gardés hors du rendu : la carte est leur seule
  // destinataire, et les tenir en état redessinerait l'application à chaque
  // relecture du flux.
  const trafficEventsRef = useRef<TrafficEvent[]>([]);
  const mapillaryRef = useRef(mapillary);
  mapillaryRef.current = mapillary;
  const onSelectStreetPhotoRef = useRef(onSelectStreetPhoto);
  onSelectStreetPhotoRef.current = onSelectStreetPhoto;
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  const is3DRef = useRef(is3D);
  const reliefRef = useRef(relief);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const basemapRef = useRef(basemap);
  basemapRef.current = basemap;

  // Arrêts de Transitous que les tuiles d'OSM n'ont pas, là où la région en a la
  // source (voir `transport/stops.ts`). Demandés après 400 ms sans mouvement,
  // la demande précédente annulée ; la carte ne les attend jamais.
  const transitStopsRef = useRef<{ key: string; places: Place[] }>({ key: "", places: [] });
  const transitStopsPending = useRef<string | null>(null);
  const transitStopsTimer = useRef<number | null>(null);
  const transitStopsAbort = useRef<AbortController | null>(null);
  // Commerces que les tuiles ne transportent pas (fromageries, salles de
  // sport… voir `services/tileGaps.ts`), demandés à Overpass pour la vue après
  // 500 ms sans mouvement. `failed` fait dire à la carte qu'il en manque.
  const gapsRef = useRef<{ key: string; places: Place[]; failed: boolean; at: number }>({ key: "", places: [], failed: false, at: 0 });
  const gapsPending = useRef<string | null>(null);
  const gapsTimer = useRef<number | null>(null);
  const gapsAbort = useRef<AbortController | null>(null);
  const refreshPoisLatest = useRef<() => void>(() => {});
  // Modes en direct : les vélos suivent la catégorie Transports, les carburants
  // la ligne des calques. Leurs stations remplacent celles des tuiles.
  const bikesMode = useBikesModeEnabled();
  const fuelMode = useFuelModeEnabled();
  const fuelLayer = useFuelLayerOn();
  const chargersShown = useShowingChargers();
  const liveShow = { bikes: live && bikesMode && groups.includes("transport"), fuel: live && fuelMode && fuelLayer };
  // Ce que les repères en direct remplacent parmi les commerces des tuiles.
  const liveReplaces = liveShow.fuel ? (chargersShown ? "charging_station" : "fuel") : null;
  const liveReplacesRef = useLatest(liveReplaces);
  const liveShowRef = useLatest(liveShow);
  const onLivePickRef = useLatest(onLivePick);
  const fuelPoisRef = useRef<{ lon: number; lat: number; name: string }[]>([]);
  // Allumer ou couper un mode change les commerces à montrer (voir `refreshPois`).
  useEffect(() => {
    refreshPoisLatest.current();
  }, [liveShow.bikes, liveReplaces]);
  const refreshTransitStops = useCallback((map: MLMap) => {
    const center = map.getCenter();
    if (!capabilityAt(center.lng, center.lat, "stops")) return;
    const bbox = currentBbox(map);
    const key = stopTilesKey(bbox);
    if (key === transitStopsRef.current.key || key === transitStopsPending.current) return;
    transitStopsPending.current = key;
    if (transitStopsTimer.current !== null) window.clearTimeout(transitStopsTimer.current);
    transitStopsTimer.current = window.setTimeout(() => {
      transitStopsTimer.current = null;
      transitStopsAbort.current?.abort();
      const controller = new AbortController();
      transitStopsAbort.current = controller;
      loadStopsInView(bbox, controller.signal)
        .then((places) => {
          if (controller.signal.aborted) return;
          transitStopsRef.current = { key, places };
          refreshPoisLatest.current();
        })
        .catch(() => {
          /* sans eux, la carte garde les arrêts d'OSM */
        })
        .finally(() => {
          if (transitStopsPending.current === key) transitStopsPending.current = null;
        });
    }, TRANSITOUS_STOPS.debounceMs);
  }, []);

  const refreshTileGaps = useCallback((map: MLMap) => {
    const bbox = currentBbox(map);
    const key = gapCellsKey(bbox);
    // Même vue : rien à refaire — sauf un échec vieux d'une minute, qu'on
    // retente. Sans ce délai, un serveur en panne serait relancé en boucle.
    const same = key === gapsRef.current.key;
    if (key === gapsPending.current || (same && !(gapsRef.current.failed && Date.now() - gapsRef.current.at > 60_000))) return;
    gapsPending.current = key;
    if (gapsTimer.current !== null) window.clearTimeout(gapsTimer.current);
    gapsTimer.current = window.setTimeout(() => {
      gapsTimer.current = null;
      gapsAbort.current?.abort();
      const controller = new AbortController();
      gapsAbort.current = controller;
      loadTileGaps(bbox, controller.signal, (partial) => {
        // Chaque réponse s'affiche aussitôt, sans attendre les cases suivantes.
        if (controller.signal.aborted) return;
        gapsRef.current = { ...gapsRef.current, places: partial };
        refreshPoisLatest.current();
      })
        .then(({ places, failed }) => {
          if (controller.signal.aborted) return;
          gapsRef.current = { key, places, failed, at: Date.now() };
          refreshPoisLatest.current();
          // Un échec se retente **tout seul** une minute plus tard, sans
          // attendre un geste : la carte laissée immobile gardait sinon ses
          // trous indéfiniment (constaté, Overpass en 504).
          if (failed) {
            window.setTimeout(() => {
              if (gapsRef.current.key === key && gapsRef.current.failed) refreshPoisLatest.current();
            }, 61_000);
          }
        })
        .catch(() => {
          /* abandon : une vue plus récente a pris le relais */
        })
        .finally(() => {
          if (gapsPending.current === key) gapsPending.current = null;
          refreshPoisLatest.current();
        });
    }, 500);
  }, []);

  // Remplace le pictogramme des arrêts par les pastilles de leurs lignes.
  // Se fait après l'affichage : la carte ne doit pas attendre le réseau, les
  // pastilles se substituent aux pictogrammes dès qu'elles arrivent.
  const refreshStopLines = useCallback(async (map: MLMap, places: Place[]) => {
    if (map.getZoom() < CONFIG.MIN_ZOOM_FOR_LINE_ICONS) return;
    const pending = places.filter((place) => isTransitStop(place) && !stopLinesRef.current.has(place.id));
    if (pending.length === 0) return;

    // Le référentiel d'IDFM ne couvre que l'Île-de-France : ailleurs, ne pas lui
    // envoyer la position des arrêts de Sydney pour une réponse vide (mesuré :
    // jusqu'à 376 ko par déplacement). Là, les pastilles viennent des lignes lues
    // dans la fiche d'un arrêt, sans aucune requête (`stopLinesStore.ts`).
    const remembered = new Map<string, StopLines>();
    const stops: Place[] = [];
    for (const place of pending) {
      if (capabilityAt(place.lon, place.lat, "stationDetails")) {
        stops.push(place);
        continue;
      }
      const all = rememberedStopLines(place.id);
      if (all) {
        remembered.set(place.id, { lon: place.lon, lat: place.lat, name: place.name, chips: all.slice(0, 3), extra: Math.max(0, all.length - 3), all });
      }
    }
    if (remembered.size > 0) {
      for (const [id, lines] of remembered) stopLinesRef.current.set(id, lines);
      // Un seul endroit écrit la source (`refreshPois`) : il repasse ici pour
      // les arrêts qui restent à demander.
      refreshPoisLatest.current();
      return;
    }
    if (stops.length === 0) return;

    stopLinesAbort.current?.abort();
    const controller = new AbortController();
    stopLinesAbort.current = controller;

    const bounds = map.getBounds();
    const center = bounds.getCenter();
    const radius = Math.max(
      300,
      distance(
        { lon: bounds.getWest(), lat: bounds.getSouth() },
        { lon: bounds.getEast(), lat: bounds.getNorth() }
      ) / 2
    );

    try {
      const found = await getLinesForStops(
        stops,
        { lon: center.lng, lat: center.lat },
        radius,
        map.getZoom() >= CONFIG.MIN_ZOOM_FOR_BUS_STOPS,
        controller.signal
      );
      if (found.size === 0 || controller.signal.aborted) return;
      for (const [id, lines] of found) stopLinesRef.current.set(id, lines);
      refreshPoisLatest.current();
    } catch {
      // Réseau indisponible : les arrêts gardent leur pictogramme de catégorie.
    }
  }, []);

  // Relit les POI des tuiles couvrant la vue et les pousse dans la couche.
  // Aucun réseau : tout est déjà en mémoire, l'affichage suit le déplacement.
  const refreshPois = useCallback(() => {
    const map = mapRef.current;
    const source = map?.getSource(POI_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (!map || !source) return;

    const zoom = map.getZoom();
    const bbox = currentBbox(map);
    onViewportRef.current(bbox);

    // Une recherche d'enseigne remplace les catégories : ses résultats viennent
    // du géocodeur et non des tuiles, ce qui les rend visibles même sur une
    // carte très dézoomée, où les tuiles ne portent plus les commerces.
    const brandQuery = brandRef.current;
    // Les commerces hors tuiles ne se demandent que si l'une de leurs
    // catégories est cochée : en voiture (aucune) ou avec les seuls transports,
    // chaque case traversée partait vers Overpass pour ne rien dessiner.
    const wantGaps = zoom >= GAP_MIN_ZOOM && groupsRef.current.some((group) => TILE_GAP_GROUPS.has(group));
    let places: Place[] = [];
    if (brandQuery) places = brandQuery;
    else if (zoom >= CONFIG.MIN_ZOOM_FOR_POIS) {
      // Les commerces hors tuiles rejoignent le souvenir des POI : ils sont
      // filtrés, triés et plafonnés comme les autres.
      if (wantGaps) {
        rememberPlaces(gapsRef.current.places);
        refreshTileGaps(map);
      }
      places = collectTilePois(map, {
        groups: groupsRef.current,
        showBusStops: zoom >= CONFIG.MIN_ZOOM_FOR_BUS_STOPS,
        bbox,
        limit: CONFIG.MAX_VISIBLE_POIS,
      });
      // Les arrêts d'OSM d'abord ; Transitous ne comble que les manques.
      if (zoom >= TRANSITOUS_STOPS.minZoom && groupsRef.current.includes("transport")) {
        places = mergeTransitousStops(places, transitStopsRef.current.places, bbox);
        refreshTransitStops(map);
      }
    }
    // Les stations-service et de vélos des tuiles cèdent la place aux repères
    // en direct, qui disent la même chose et davantage. Le nom des premières
    // sert d'enseigne à la fiche (le flux officiel des prix n'en a pas).
    fuelPoisRef.current = places.filter((p) => p.rawType === "fuel" && p.name).map(({ lon, lat, name }) => ({ lon, lat, name }));
    const bikesReplaced = liveShowRef.current.bikes;
    const replaced = liveReplacesRef.current;
    if (bikesReplaced || replaced) {
      places = places.filter((p) => p.rawType !== replaced && !(bikesReplaced && p.rawType === "bicycle_rental"));
    }
    placesRef.current = places;
    // **Rien à renvoyer si rien n'a changé.** `setLayoutProperty` relance le
    // placement de tous les pictogrammes et `setData` le découpage de la couche,
    // même à l'identique : pendant le glissement d'une navigation, la carte
    // relisait ainsi tout, plusieurs fois par seconde, pour le même résultat.
    const signature = `${brandQuery ? "brand" : "tiles"}|${stopLinesRef.current.size}|${places.map((place) => place.id).join(",")}`;
    const drawn = poiDrawnRef.current;
    if (drawn.source !== source || drawn.signature !== signature) {
      poiDrawnRef.current = { source, signature };
      // Chaque résultat d'enseigne doit se voir, y compris de loin : le
      // décombrement, utile pour les commerces du quotidien, en escamoterait la
      // moitié et donnerait l'impression qu'ils sont regroupés.
      if (map.getLayer(POI_LAYER_ID)) {
        map.setLayoutProperty(POI_LAYER_ID, "icon-allow-overlap", poiAllowOverlap(!!brandQuery));
        // Qui montre les pastilles, et dans quel ordre (`poiPick.ts`).
        map.setPaintProperty(POI_LAYER_ID, "icon-opacity", poiIconsOpacity(!!brandQuery, "placement"));
      }
      if (map.getLayer(POI_ICONS_LAYER_ID)) {
        map.setLayoutProperty(POI_ICONS_LAYER_ID, "symbol-sort-key", poiSortKey(!!brandQuery));
        map.setPaintProperty(POI_ICONS_LAYER_ID, "icon-opacity", poiIconsOpacity(!!brandQuery, "drawn"));
      }
      // Les pastilles de lignes de ce qu'on dessine, et d'elles seules : un
      // changement de style vide le registre d'images, et tout redessiner
      // d'un coup (chaque combinaison vue depuis le lancement) le figeait.
      installLineImages(map, places.flatMap((place) => stopLinesRef.current.get(place.id) ?? []));
      source.setData(placesToGeoJSON(places, stopLinesRef.current, !!brandQuery));
      void refreshStopLines(map, places);
    }

    // « Chargement » ne concerne plus qu'une chose : les tuiles de la zone qui
    // ne sont pas encore arrivées. Les POI qu'elles portent apparaîtront au fil
    // de leur réception.
    if (brandRef.current) {
      onPoiStatusRef.current("idle");
      return;
    }
    if (groupsRef.current.length === 0) {
      onPoiStatusRef.current("empty");
      return;
    }
    const tilesPending = zoom >= CONFIG.MIN_ZOOM_FOR_POIS && !!map.getSource(VECTOR_SOURCE_ID) && !map.isSourceLoaded(VECTOR_SOURCE_ID);
    // Les commerces hors tuiles ne mettent pas la carte « en chargement » :
    // les autres sont déjà là, et Overpass chargé peut mettre une minute —
    // « Chargement des commerces… » restait affiché tout ce temps (constaté).
    // Leur échec, lui, se dit.
    const gapsFailed = wantGaps && gapsRef.current.failed && gapsPending.current === null;
    onPoiStatusRef.current(tilesPending ? "loading" : gapsFailed ? "partial" : "idle");
  }, [refreshStopLines, refreshTransitStops, refreshTileGaps, liveShowRef, liveReplacesRef]);

  // Les arrêts de Transitous arrivent après coup : la couche se relit alors.
  useEffect(() => {
    refreshPoisLatest.current = refreshPois;
  }, [refreshPois]);

  // Les lignes d'un arrêt viennent d'être lues dans sa fiche : ses pastilles
  // remplacent le pictogramme, sans attendre le prochain déplacement.
  useEffect(
    () =>
      subscribeStopLines(() => {
        const map = mapRef.current;
        if (map) void refreshStopLines(map, placesRef.current);
      }),
    [refreshStopLines]
  );

  // Les tuiles arrivent par paquets : on regroupe les relectures pour ne pas
  // reconstruire la couche à chaque événement.
  const scheduleRefreshPois = useCallback((delay = 120) => {
    if (poiTimer.current !== null) return;
    poiTimer.current = window.setTimeout(() => {
      poiTimer.current = null;
      refreshPois();
    }, delay);
  }, [refreshPois]);

  // Initialisation (une seule fois)
  useEffect(() => {
    if (!containerRef.current) return;
    // Dans l'APK, la carte lit elle-même les zones téléchargées : il n'y a pas
    // de Service Worker pour le faire (voir `services/offline/nativeTiles.ts`).
    const readsZones = installOfflineTiles();
    const map = new maplibregl.Map({
      container: containerRef.current,
      ...(readsZones ? { transformRequest: offlineTransformRequest } : {}),
      style: resolveStyle(theme, basemap),
      center: [CONFIG.DEFAULT_CENTER.lon, CONFIG.DEFAULT_CENTER.lat],
      zoom: CONFIG.DEFAULT_ZOOM,
      pitch: is3D ? PITCH_3D : 0,
      // Hors vue 3D, l'inclinaison est verrouillée à plat (voir l'effet dédié).
      maxPitch: is3D ? PITCH_3D : 0,
      // **Pas de bandeau d'attribution sur la carte.** Il occupait toute la
      // largeur en bas de l'écran, par-dessus la carte, et recouvrait les
      // boutons flottants sur un téléphone. Elle n'est pas supprimée pour
      // autant — la licence ODbL l'exige et le projet le rappelle : elle est
      // **déplacée** au bas du menu principal, où elle reste consultable à tout
      // moment (voir `onAttributionChange` et `AppMenu`).
      attributionControl: false,
    });
    mapRef.current = map;
    setSearchMap(map);
    // Diagnostic par le câble (`window.__myosm.map`) : mesurer une navigation
    // demande de lire le tracé et la caméra depuis la console de la WebView.
    // Absent de la version release (`__DIAGNOSTICS__`).
    if (__DIAGNOSTICS__) {
      (window as unknown as { __myosm?: Record<string, unknown> }).__myosm = {
        ...(window as unknown as { __myosm?: Record<string, unknown> }).__myosm,
        map,
        navTuning,
      };
    }
    // Hors ligne, la carte se limite au zoom des zones téléchargées.
    const stopFollowingConnectivity = readsZones ? followConnectivity(map) : null;

    // Le premier geste de l'utilisateur : passé ce moment, le placement
    // d'ouverture sur la position n'a plus lieu. Nos propres mouvements de
    // caméra n'ont pas d'`originalEvent`, ce qui les distingue.
    const markTouched = (event: { originalEvent?: unknown }) => {
      if (event.originalEvent) userTouchedRef.current = true;
    };
    map.on("dragstart", markTouched);
    map.on("zoomstart", markTouched);
    map.on("rotatestart", markTouched);
    map.on("pitchstart", markTouched);

    // `style.load` plutôt que `load` : le second n'arrive qu'une fois les
    // premières tuiles peintes, si bien que les bâtiments s'affichaient une
    // fraction de seconde en relief avant d'être aplatis. Au chargement du
    // style, aucune tuile n'est encore dessinée — le réglage prend effet avant
    // la première image. Un même gestionnaire sert au démarrage et à chaque
    // changement de fond de carte, qui repart lui aussi du style d'origine.
    // Les cartouches des numéros de route du style clair, dessinés à la demande.
    installRoadShields(map);
    map.on("style.load", () => {
      installMapLayers(
        map,
        placesRef.current,
        stopLinesRef.current,
        routeRef.current,
        themeRef.current,
        basemapRef.current,
        is3DRef.current,
        reliefRef.current,
        !!brandRef.current,
        mapillaryRef.current,
        trafficRef.current,
        trafficEventsRef.current,
        choicesRef.current,
        boldRouteRef.current,
        routeTrafficToGeoJSON(choicesRef.current, navTrafficRef.current, boldRouteRef.current)
      );
      applyLive(map, liveShownRef.current);
      refreshPois();
    });

    // Les erreurs de MapLibre remontent à l'application. Sans cela, un style
    // qui n'arrive pas, un contexte WebGL refusé ou une tuile rejetée laissent
    // une carte grise et muette — et la cause n'est lisible que dans une
    // console, qui n'existe pas sur un téléphone.
    map.on("error", (event: { error?: { message?: string }; tile?: unknown }) => {
      const message = event?.error?.message;
      // L'échec d'**une** tuile n'est pas une panne de carte : MapLibre la
      // redemande au déplacement suivant (événement porteur de `tile`, lu dans
      // sa source, les 404 y étant déjà tus). Constaté le 30 septembre 2026 :
      // un 400 passager de l'IGN sur une tuile d'orthophoto — la même URL
      // répondait 200 l'instant d'après — posait un bandeau d'erreur sur toute
      // la vue satellite. Il reste dans la console.
      if (event?.tile) {
        if (message) console.warn("[carte] tuile non chargée :", message);
        return;
      }
      if (message) onMapErrorRef.current(message);
    });

    // Les sources vont et viennent avec les calques : on relit les crédits
    // quand l'une d'elles arrive, change ou part (`metadata`), et à chaque
    // style posé. **Pas à chaque `styledata` ni à chaque tuile** : la lecture
    // copie tout le style (`getStyle()`), et `styledata` part à chaque image
    // ajoutée — une centaine de copies par changement de style.
    // Seulement quand le texte change : un nouveau tableau à chaque fois
    // redessinait toute l'application.
    let lastCredits = "";
    const refreshAttribution = () => {
      const credits = collectAttribution(map);
      const key = credits.join("\n");
      if (key === lastCredits) return;
      lastCredits = key;
      onAttributionRef.current(credits);
    };
    map.on("style.load", refreshAttribution);
    map.on("sourcedata", (e) => {
      if (e.sourceDataType === "metadata") refreshAttribution();
    });

    map.on("mouseenter", POI_LAYER_ID, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", POI_LAYER_ID, () => (map.getCanvas().style.cursor = ""));

    map.on("moveend", () => {
      // Pendant une recherche d'enseigne, bouger la carte ne relance pas la
      // recherche : elle est proposée par un bouton, comme le veut l'usage.
      // L'emprise, elle, doit suivre — sans quoi « rechercher dans cette zone »
      // repartirait sur la zone d'avant le déplacement, invisible à l'écran.
      if (brandRef.current) {
        onViewportRef.current(currentBbox(map));
        onBrandStaleRef.current();
        return;
      }
      // Pendant le glissement d'une navigation, `jumpTo` émet un `moveend` à
      // **chaque image** (60 par seconde) : les POI ne sont alors relus qu'une
      // fois par seconde au plus. Hors navigation, un `moveend` est la fin d'un
      // geste, et la relecture reste immédiate.
      if (navGlideRef.current.frame !== 0) {
        scheduleRefreshPois(NAV_POI_REFRESH_MS);
        return;
      }
      refreshPois();
    });
    // Une tuile qui arrive apporte ses POI : on relit sans attendre un
    // déplacement, sinon la carte resterait vide jusqu'au prochain geste.
    map.on("sourcedata", (e) => {
      if (brandRef.current) return;
      // Uniquement quand la source a fini de charger la vue : pendant le
      // chargement, l'événement part à chaque tuile et relire des dizaines de
      // milliers d'entités à chaque fois n'apporte rien de plus à l'écran.
      if (e.sourceId === VECTOR_SOURCE_ID && e.isSourceLoaded) scheduleRefreshPois();
    });
    // Filet de sécurité : la carte au repos et tout chargé (`idle`, émis une
    // fois par retour au calme), l'état est relu. Sans lui, « Chargement des
    // commerces… » restait affiché indéfiniment quand le dernier `sourcedata`
    // tombait pendant le vol vers un résultat de recherche (constaté sur
    // Châtelet : source chargée, carte immobile, message toujours là).
    map.on("idle", () => {
      if (!brandRef.current) scheduleRefreshPois();
    });

    // Le cap est rapporté au degré près : l'aiguille de la boussole n'a pas
    // besoin de plus. Il va droit à la boussole (`map/bearing.ts`), sans
    // redessiner l'application.
    map.on("rotate", () => setMapBearing(Math.round(map.getBearing())));

    map.on("click", (e: MapMouseEvent) => {
      // Une station en direct d'abord : son étiquette est dessinée par-dessus
      // tout le reste. Pas pendant qu'une question d'itinéraire est posée.
      const livePick = pickingRef.current ? null : pickLive(map, e.point);
      const liveItem = livePick ? liveItemsRef.current.get(livePick.id) : undefined;
      if (liveItem) {
        onLivePickRef.current(liveItem);
        return;
      }
      let hitPlace: Place | undefined;
      try {
        // Pas la première pastille renvoyée — celle du dessus — mais la plus
        // proche du doigt, et à égalité la plus importante (`poiPick.ts`) :
        // toucher le Centre Pompidou ouvrait sa boutique, posée par-dessus.
        // La couche qui décide, seule : ses pastilles sont exactement là où on
        // voit celles de la couche de dessin, et elle seule sait lesquelles
        // sont affichées aux zooms larges.
        const hits = map.queryRenderedFeatures(e.point, { layers: [POI_LAYER_ID] }).flatMap((hit) => {
          if (hit.geometry.type !== "Point") return [];
          const at = map.project(hit.geometry.coordinates as [number, number]);
          return [{ id: String(hit.properties?.id), rank: Number(hit.properties?.rank ?? 999), x: at.x, y: at.y }];
        });
        const picked = pickPoi(hits, e.point.x, e.point.y);
        hitPlace = picked ? placesRef.current.find((p) => p.id === picked.id) : undefined;
      } catch {
        hitPlace = undefined; // la couche peut être absente pendant un changement de style
      }
      if (hitPlace) {
        onSelectRef.current(hitPlace);
        return;
      }

      // Un incident du calque Trafic : après les commerces, avant le fond de carte.
      if (!pickingRef.current && trafficRef.current && map.getLayer(TRAFFIC_EVENT_LAYER_ID)) {
        try {
          const incident = map.queryRenderedFeatures(e.point, { layers: [TRAFFIC_EVENT_LAYER_ID] })[0];
          if (incident?.geometry.type === "Point") {
            showTrafficEvent(map, incident.geometry.coordinates as [number, number], incident.properties);
            return;
          }
        } catch {
          // Le calque peut disparaître pendant un changement de style.
        }
      }

      // Un point de prise de vue : la photo prime sur le fond de carte, mais
      // jamais sur un commerce — c'est la carte qu'on lit d'abord. Ni sur une
      // question posée par le panneau d'itinéraire : on désigne alors un
      // endroit, et une photo ne serait pas une réponse.
      if (!pickingRef.current && mapillaryRef.current && map.getLayer(MAPILLARY_IMAGE_LAYER_ID)) {
        try {
          const shots = map.queryRenderedFeatures(e.point, { layers: [MAPILLARY_IMAGE_LAYER_ID] });
          const shot = shots[0]?.properties;
          if (shot?.id !== undefined) {
            onSelectStreetPhotoRef.current({
              id: String(shot.id),
              sequenceId: shot.sequence_id ? String(shot.sequence_id) : undefined,
              lon: e.lngLat.lng,
              lat: e.lngLat.lat,
            });
            return;
          }
        } catch {
          // La couche peut disparaître pendant un changement de style.
        }
      }
      // Le nom d'une ville ou d'un quartier : sa fiche, son contour. Pas pendant
      // une question du panneau d'itinéraire : on y désigne un endroit.
      if (!pickingRef.current && onSelectAreaRef.current) {
        try {
          const label = map
            .queryRenderedFeatures(e.point, { layers: areaLabelLayers(map) })
            .find((f) => AREA_LABEL_CLASSES.has(String(f.properties?.class)) && typeof f.id === "number" && f.id % 10 === 1);
          if (label && label.geometry.type === "Point") {
            const [lon, lat] = label.geometry.coordinates;
            onSelectAreaRef.current({
              // Identifiant de tuile = identifiant OSM × 10 + 1 pour un nœud.
              osmNode: Math.floor(Number(label.id) / 10),
              kind: String(label.properties.class),
              name: String(label.properties.name ?? ""),
              lon,
              lat,
            });
            return;
          }
        } catch {
          // Le style peut changer sous le clic.
        }
      }
      onBackgroundClickRef.current({ lon: e.lngLat.lng, lat: e.lngLat.lat });
    });

    return () => {
      if (poiTimer.current !== null) window.clearTimeout(poiTimer.current);
      if (gapsTimer.current !== null) window.clearTimeout(gapsTimer.current);
      gapsAbort.current?.abort();
      stopFollowingConnectivity?.();
      setSearchMap(null);
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Changement de fond de carte : thème clair/sombre ou vue plan/satellite.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const key = styleKey(theme, basemap);
    if (key === styleKeyRef.current) return; // style inchangé (ex: thème modifié en vue satellite)
    styleKeyRef.current = key;
    // `diff: false` force un rechargement complet (le diff entre un style
    // vectoriel et un style raster inline n'est pas fiable). `style.load` est
    // refiré une fois le nouveau style chargé, et le gestionnaire posé à
    // l'initialisation y réinstalle nos sources et nos couches, que `setStyle`
    // a retirées.
    map.setStyle(resolveStyle(theme, basemap), { diff: false });
  }, [theme, basemap, refreshPois]);

  // Relief : ombrage du sol, et volume dès que la caméra s'incline.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    reliefRef.current = relief;
    // `style.load` peut n'être pas passé au premier rendu : la pose est alors
    // faite par `installMapLayers`, qui lit la même ref.
    if (styleReady(map)) applyRelief(map, relief, is3D);
  }, [relief, is3D]);

  // Vue 3D : on incline la caméra. Les bâtiments en volume viennent du fond de
  // carte lui-même (couche `building-3d` de Liberty, en extrusion depuis le
  // zoom 14) : ils se dressent d'eux-mêmes dès que la caméra n'est plus à la
  // verticale. La vue satellite, en tuiles raster, n'a pas de bâtiments à
  // dresser : elle gagne seulement la perspective.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || is3DRef.current === is3D) return; // inclut le premier rendu
    is3DRef.current = is3D;
    if (is3D) {
      // Le relief d'abord : les immeubles se dressent pendant que la caméra
      // s'incline, plutôt que d'apparaître d'un bloc à la fin du mouvement.
      applyBuildingRelief(map, true);
      applyRelief(map, reliefRef.current, true);
      map.setMaxPitch(PITCH_3D);
      map.easeTo({ pitch: PITCH_3D, duration: 600 });
      return;
    }
    map.easeTo({ pitch: 0, duration: 600 });
    // Verrou et mise à plat attendent la fin du mouvement : `setMaxPitch(0)`
    // ramènerait la caméra d'un coup, et voir les immeubles s'effacer alors
    // que la carte est encore inclinée ferait un trou dans le paysage.
    map.once("moveend", () => {
      // 3D rallumée avant la fin : relancer un mouvement termine le précédent,
      // et ce rappel verrouillait à plat la carte qu'on venait de redresser.
      if (is3DRef.current) return;
      map.setMaxPitch(0);
      applyBuildingRelief(map, false);
      applyRelief(map, reliefRef.current, false);
    });
  }, [is3D]);

  // Changement de catégories cochées : les POI sont déjà là, il n'y a qu'à
  // refaire le tri.
  useEffect(() => {
    refreshPois();
  }, [groups, refreshPois]);

  // Entrée dans une recherche d'enseigne, sortie, ou relance sur la vue
  // courante : dans les trois cas on relit la zone.
  useEffect(() => {
    refreshPois();
  }, [brandPlaces, refreshPois]);

  // Couverture Mapillary : ajoutée et retirée à la volée, sans toucher au
  // style. Au changement de fond de carte, c'est `installMapLayers` qui la
  // réinstalle, comme le reste des couches applicatives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReady(map)) return;
    applyMapillary(map, mapillary);
  }, [mapillary]);

  // Le curseur annonce qu'un point de prise de vue est cliquable.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const enter = () => (map.getCanvas().style.cursor = "pointer");
    const leave = () => (map.getCanvas().style.cursor = "");
    map.on("mouseenter", MAPILLARY_IMAGE_LAYER_ID, enter);
    map.on("mouseleave", MAPILLARY_IMAGE_LAYER_ID, leave);
    return () => {
      map.off("mouseenter", MAPILLARY_IMAGE_LAYER_ID, enter);
      map.off("mouseleave", MAPILLARY_IMAGE_LAYER_ID, leave);
    };
  }, []);

  // Tracé de la ligne consultée. Il arrive du réseau : la carte n'attend pas,
  // le tracé s'ajoute quand il est là et disparaît dès qu'on replie la ligne.
  const lineId = focusedLine?.lineId;
  const lineColor = focusedLine?.color;
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // Le tracé reçu est gardé ici : un changement de thème ou de fond de carte
    // recrée la source, vide et à la couleur par défaut (`installMapLayers`),
    // et la ligne restait ouverte dans la fiche sans son tracé. La source est
    // relue à chaque pose — celle d'avant le changement de style est morte.
    let geometry: GeoJSON.Geometry | null = null;
    const draw = () => {
      const source = map.getSource(LINE_SHAPE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
      if (!source) return;
      if (lineColor) map.setPaintProperty(LINE_SHAPE_LAYER_ID, "line-color", lineColor);
      source.setData(geometry ? { type: "FeatureCollection", features: [{ type: "Feature", geometry, properties: {} }] } : EMPTY_COLLECTION);
    };
    draw();
    if (!lineId || !lineColor) return;

    const controller = new AbortController();
    let cancelled = false;
    loadLineShape(lineId, controller.signal)
      .then((shape) => {
        if (cancelled || !shape) return;
        geometry = shape;
        draw();
      })
      .catch(() => {
        // Tracé indisponible : la carte reste telle quelle, c'est un complément.
      });
    map.on("style.load", draw);

    return () => {
      cancelled = true;
      controller.abort();
      map.off("style.load", draw);
      geometry = null;
      draw();
    };
    // Les champs plutôt que l'objet : un tracé de RER pèse des centaines de
    // kilo-octets, il n'est pas question de le redessiner parce qu'une ligne
    // identique arrive dans un nouvel objet.
  }, [lineId, lineColor]);

  // Mise à jour du tracé d'itinéraire + cadrage sur l'ensemble du trajet
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const source = map.getSource(ROUTE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    source?.setData(routeToGeoJSON(route));
    if (!route || !route.segments.length) return;
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    for (const segment of route.segments) {
      for (const [lon, lat] of segment.geometry.coordinates) {
        if (lon < minLon) minLon = lon;
        if (lat < minLat) minLat = lat;
        if (lon > maxLon) maxLon = lon;
        if (lat > maxLat) maxLat = lat;
      }
    }
    if (minLon > maxLon) return;
    map.fitBounds(
      [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      { padding: { top: 210, bottom: 120, left: 56, right: 56 }, duration: 600, maxZoom: 16 }
    );
  }, [route]);

  // Marqueur du lieu sélectionné / destination
  useEffect(() => {
    selectedMarkerRef.current?.remove();
    selectedMarkerRef.current = null;
    const map = mapRef.current;
    if (!map || !selectedPlace) return;
    // Le repère recouvre le pictogramme du lieu : le toucher vaut toucher le
    // lieu lui-même, ce qui rafraîchit par exemple les passages d'un arrêt.
    // Sans l'arrêt de propagation, la carte y verrait un clic dans le vide et
    // remplacerait la fiche par l'adresse du point.
    const element = pinElement("#FF3B30");
    const place = selectedPlace;
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      onSelectRef.current(place);
    });
    const marker = new maplibregl.Marker({ element, anchor: "bottom" })
      .setLngLat([selectedPlace.lon, selectedPlace.lat])
      .addTo(map);
    selectedMarkerRef.current = marker;
  }, [selectedPlace]);

  // Repère de la vue de rue : il se pose sur la photo consultée et pivote avec
  // la caméra. Le marqueur est créé une fois puis déplacé — le recréer à chaque
  // degré de rotation ferait clignoter la carte.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!streetPosition) {
      streetMarkerRef.current?.remove();
      streetMarkerRef.current = null;
      return;
    }

    if (!streetMarkerRef.current) {
      streetMarkerRef.current = new maplibregl.Marker({
        element: streetViewElement(),
        // Le cône appartient au sol, pas à l'écran : il suit la rotation et
        // l'inclinaison de la carte.
        rotationAlignment: "map",
        pitchAlignment: "map",
      })
        .setLngLat([streetPosition.lon, streetPosition.lat])
        .addTo(map);
    } else {
      streetMarkerRef.current.setLngLat([streetPosition.lon, streetPosition.lat]);
    }
    streetMarkerRef.current.setRotation(streetPosition.bearing ?? 0);
  }, [streetPosition]);

  // Marqueurs des lieux enregistrés. Ils sont peu nombreux — quelques dizaines
  // au plus — d'où des marqueurs du DOM plutôt qu'une couche de plus : ils
  // survivent aux changements de style sans avoir à être réinstallés.
  useEffect(() => {
    const map = mapRef.current;
    for (const marker of savedMarkersRef.current) marker.remove();
    savedMarkersRef.current = [];
    if (!map) return;

    for (const place of savedPlaces) {
      const element = pinElement(place.color);
      element.classList.add("is-saved");
      element.addEventListener("click", (event) => {
        // Sans cela, le clic traverse jusqu'à la carte, qui le prend pour un
        // clic dans le vide et referme la fiche qu'on vient d'ouvrir.
        event.stopPropagation();
        onSelectSavedRef.current(place);
      });
      const marker = new maplibregl.Marker({ element, anchor: "bottom" })
        .setLngLat([place.lon, place.lat])
        .addTo(map);
      savedMarkersRef.current.push(marker);
    }

    return () => {
      for (const marker of savedMarkersRef.current) marker.remove();
      savedMarkersRef.current = [];
    };
  }, [savedPlaces]);

  // Repères du parcours : départ, étapes numérotées, arrivée. Comme les lieux
  // enregistrés, ce sont des marqueurs du DOM — ils sont dix-sept au plus, et
  // survivent ainsi aux changements de style sans réinstallation.
  //
  // Ils sont tous refaits à chaque changement de la liste plutôt que déplacés :
  // réordonner change le rôle et le numéro d'un repère autant que sa position,
  // et retrouver lequel a bougé coûterait plus que de les redessiner.
  useEffect(() => {
    const map = mapRef.current;
    for (const marker of stopMarkersRef.current) marker.remove();
    stopMarkersRef.current = [];
    if (!map) return;

    for (const stop of routeStops) {
      const element =
        stop.role === "step"
          ? waypointPinElement(STOP_COLOR.step, stop.rank)
          : pinElement(STOP_COLOR[stop.role]);
      stopMarkersRef.current.push(
        new maplibregl.Marker({ element, anchor: "bottom" }).setLngLat([stop.lon, stop.lat]).addTo(map)
      );
    }

    return () => {
      for (const marker of stopMarkersRef.current) marker.remove();
      stopMarkersRef.current = [];
    };
  }, [routeStops]);

  // Marqueur "position actuelle"
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // Position inconnue — ou guidage en cours, où `App` la retire au profit de
    // la flèche orientée : le point ordinaire s'efface plutôt que de rester
    // planté sous elle.
    if (!userLocation) {
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      return;
    }
    const lngLat: [number, number] = [userLocation.lon, userLocation.lat];
    if (!userMarkerRef.current) {
      // maplibre-gl v6 : setLngLat() doit précéder addTo(), sinon _update()
      // lit une position indéfinie et lève une erreur.
      userMarkerRef.current = new maplibregl.Marker({ element: dotElement(), anchor: "center" })
        .setLngLat(lngLat)
        .addTo(map);
    } else {
      userMarkerRef.current.setLngLat(lngLat);
    }
  }, [userLocation]);

  // L'épaisseur du tracé suit le mode de guidage. Une propriété de peinture se
  // change à chaud — inutile de refaire la couche, encore moins le style.
  const boldRoute = navigation?.boldRoute ?? false;
  useEffect(() => {
    const map = mapRef.current;
    if (!map?.getLayer(ROUTE_LAYER_ID)) return;
    map.setPaintProperty(ROUTE_LAYER_ID, "line-width", routeWidth(boldRoute));
  }, [boldRoute]);

  // Les itinéraires proposés avant de partir : les tracés, et leurs bulles.
  //
  // Effet à part du guidage lui-même, et c'est ce qu'il faut : les bulles ne
  // changent qu'au calcul des propositions ou quand on en met une en avant,
  // alors que la caméra du guidage se rejoue à chaque relevé GPS. Les mêler
  // ferait retirer et reposer trois marqueurs du DOM une fois par seconde.
  const choices = navigation?.choices ?? null;
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    for (const marker of choiceMarkersRef.current) marker.remove();
    choiceMarkersRef.current = [];

    const source = map.getSource(CHOICE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (!choices?.length) {
      source?.setData(EMPTY_COLLECTION);
      return;
    }

    // Le parcours mis en avant n'a pas besoin d'être écrit en dernier : il a sa
    // propre couche, posée au-dessus de celle des autres.
    source?.setData(choicesToGeoJSON(choices));

    for (const choice of choices) {
      // maplibre-gl v6 : setLngLat() doit précéder addTo().
      choiceMarkersRef.current.push(
        new maplibregl.Marker({ element: choiceBubbleElement(choice), anchor: "bottom" })
          .setLngLat([choice.at.lon, choice.at.lat])
          .addTo(map)
      );
    }

    // Une bulle ancrée près du bord sortait de l'écran (« Toll-free · +2 min
    // tr… », 19 septembre 2026). On la décale pour qu'elle tienne entière, et
    // sa pointe se décale d'autant en sens inverse : elle désigne toujours la
    // route. Rejoué après chaque déplacement — le cadrage des propositions
    // arrive en animation, après la pose des bulles.
    const keepInside = () => {
      const width = map.getContainer().clientWidth;
      const margin = 8;
      for (const marker of choiceMarkersRef.current) {
        const element = marker.getElement();
        const half = element.offsetWidth / 2;
        const x = map.project(marker.getLngLat()).x;
        const shift = x - half < margin ? margin - (x - half) : x + half > width - margin ? width - margin - (x + half) : 0;
        // Pas plus loin que la pointe ne peut suivre : elle reste dans la bulle.
        const bounded = Math.max(-half + 12, Math.min(half - 12, shift));
        marker.setOffset([bounded, 0]);
        element.style.setProperty("--tip-shift", `${-bounded}px`);
      }
    };
    keepInside();
    map.on("moveend", keepInside);

    return () => {
      map.off("moveend", keepInside);
      for (const marker of choiceMarkersRef.current) marker.remove();
      choiceMarkersRef.current = [];
    };
  }, [choices]);

  // Le trafic : tronçons colorés — des propositions pendant le choix, du
  // parcours pendant la navigation — et repères d'incident sur le parcours.
  const navTraffic = navigation?.traffic ?? null;
  useEffect(() => {
    const source = mapRef.current?.getSource(ROUTE_TRAFFIC_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    source?.setData(routeTrafficToGeoJSON(choices, navTraffic, boldRoute));
  }, [choices, navTraffic, boldRoute]);

  // Les repères ne changent qu'avec le trafic lui-même (au départ, puis toutes
  // les trois minutes) : pas à chaque relevé, où ils clignoteraient.
  const incidentMarkersRef = useRef<maplibregl.Marker[]>([]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    for (const marker of incidentMarkersRef.current) marker.remove();
    // maplibre-gl v6 : setLngLat() doit précéder addTo().
    incidentMarkersRef.current = (navTraffic?.incidents ?? []).map((incident) =>
      new maplibregl.Marker({ element: incidentElement(incident) }).setLngLat([incident.lon, incident.lat]).addTo(map)
    );
    return () => {
      for (const marker of incidentMarkersRef.current) marker.remove();
      incidentMarkersRef.current = [];
    };
  }, [navTraffic]);

  // Navigation guidée : le repère du marcheur, et la caméra qui le suit.
  //
  /**
   * Tourne le cône de la boussole. Il vit dans l'élément de la flèche, qui
   * tourne déjà du cap de la marche : le cône ne tourne donc que de l'écart
   * entre les deux. Appelé à chaque relevé du capteur **et** à chaque rotation
   * de la flèche — sans quoi, téléphone immobile, le capteur se tait et le
   * cône suivrait la flèche au lieu de rester sur la boussole.
   */
  function syncNavCone() {
    const marker = navMarkerRef.current;
    const heading = compassRef.current;
    if (!marker || heading === null) return;
    const cone = marker.getElement().querySelector<SVGElement>(".nav-cone");
    if (!cone) return;
    marker.getElement().classList.add("has-cone");
    // Un angle continu plutôt que ramené à 0–360 : la transition CSS ferait
    // sinon un tour complet en passant par le nord.
    const target = heading - marker.getRotation();
    const previous = coneAngleRef.current;
    const angle = previous === null ? target : previous + shortestTurn(previous, target);
    coneAngleRef.current = angle;
    cone.style.transform = `rotate(${angle}deg)`;
  }

  /** Interrompt le glissement en cours, et oublie le relevé précédent. */
  function stopNavGlide() {
    cancelAnimationFrame(navGlideRef.current.frame);
    navGlideRef.current = idleGlide();
  }

  /**
   * Une image du glissement : la flèche, puis la caméra si elle suit. Au plus
   * 60 par seconde — sur un écran à 120 Hz, une image sur deux est sautée.
   */
  function navGlideStep(time: number) {
    const map = mapRef.current;
    const marker = navMarkerRef.current;
    const glide = navGlideRef.current;
    if (!map || !marker) {
      glide.frame = 0;
      return;
    }
    if (glide.drawnAt > 0 && time - glide.drawnAt < navTuning.frameMs - NAV_FRAME_SLACK_MS) {
      glide.frame = requestAnimationFrame(navGlideStep);
      return;
    }
    glide.drawnAt = time;

    const span = Math.max(1, glide.endsAt - glide.startedAt);
    const t = Math.min(1, Math.max(0, (time - glide.startedAt) / span));
    const { arrowFrom: a, arrowTo: b } = glide;
    if (a && b) {
      marker.setLngLat([lerp(a.lng, b.lng, t), lerp(a.lat, b.lat, t)]).setRotation(a.bearing + shortestTurn(a.bearing, b.bearing) * t);
      syncNavCone();
    }

    let tc = 1;
    const { camFrom: from, camTo: to } = glide;
    if (from && to) {
      tc = Math.min(1, Math.max(0, (time - glide.camStartedAt) / Math.max(1, glide.endsAt - glide.camStartedAt)));
      const k = glide.camEase ? easeInOut(tc) : tc;
      // `jumpTo` : un seul rendu par image, sans animation propre à MapLibre.
      // Il n'a pas d'`originalEvent`, et n'est donc pas pris pour un geste.
      map.jumpTo({
        center: [lerp(from.center[0], to.center[0], k), lerp(from.center[1], to.center[1], k)],
        bearing: from.bearing + shortestTurn(from.bearing, to.bearing) * k,
        zoom: lerp(from.zoom, to.zoom, k),
        pitch: lerp(from.pitch, to.pitch, k),
        padding: { top: lerp(from.paddingTop, to.paddingTop, k), bottom: 0, left: 0, right: 0 },
      });
      // Dessinée **tout de suite**, dans la même image que la flèche. Sinon la
      // carte attendait l'image suivante : la flèche bougeait sur l'une, la
      // carte sur l'autre, et l'écran se recomposait deux fois. Mesuré en
      // voiture simulée, fondu des libellés coupé : 63 images par seconde et
      // 1,93 cœur avec, 107 images et 2,52 cœurs sans.
      map.redraw();
    }
    glide.frame = t < 1 || tc < 1 ? requestAnimationFrame(navGlideStep) : 0;
  }

  /**
   * Fait glisser la flèche de là où elle est **affichée** jusqu'à la nouvelle
   * position, et la fait pivoter par le plus court chemin. Un relevé qui arrive
   * en plein glissement repart de la position intermédiaire : pas de saut.
   * Vrai si un glissement est en cours — la caméra s'y raccroche alors.
   */
  function glideNavArrow(marker: maplibregl.Marker, to: [number, number], bearing: number): boolean {
    const glide = navGlideRef.current;
    const now = performance.now();
    const sameTarget = glide.target !== null && glide.target[0] === to[0] && glide.target[1] === to[1];
    // Le guidage a pu se redessiner sans nouveau relevé (reprise du suivi, par
    // exemple) : on laisse finir le glissement en cours au lieu de le relancer.
    if (sameTarget && glide.frame !== 0) return true;
    if (sameTarget) {
      marker.setRotation(bearing);
      syncNavCone();
      return false;
    }

    cancelAnimationFrame(glide.frame);
    const interval = glide.lastAt > 0 ? now - glide.lastAt : NAV_GLIDE_MAX_MS;
    const duration = Math.min(NAV_GLIDE_MAX_MS, Math.max(NAV_GLIDE_MIN_MS, interval));
    const from = marker.getLngLat();

    if (from.distanceTo(new maplibregl.LngLat(to[0], to[1])) > NAV_GLIDE_JUMP_METERS) {
      navGlideRef.current = idleGlide(now, to);
      marker.setLngLat(to).setRotation(bearing);
      syncNavCone();
      return false;
    }

    navGlideRef.current = {
      ...idleGlide(now, to),
      startedAt: now,
      endsAt: now + duration,
      arrowFrom: { lng: from.lng, lat: from.lat, bearing: marker.getRotation() },
      arrowTo: { lng: to[0], lat: to[1], bearing },
    };
    navGlideRef.current.frame = requestAnimationFrame(navGlideStep);
    return true;
  }

  /** La pose où la caméra est à cet instant. */
  function currentPose(map: maplibregl.Map): NavCameraPose {
    const center = map.getCenter();
    return {
      center: [center.lng, center.lat],
      bearing: map.getBearing(),
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      paddingTop: map.getPadding().top ?? 0,
    };
  }

  /** Raccroche la caméra au glissement en cours : depuis là où elle est, jusqu'à la même fin. */
  function glideNavCamera(map: maplibregl.Map, pose: NavCameraPose) {
    const glide = navGlideRef.current;
    glide.camFrom = currentPose(map);
    glide.camTo = pose;
    glide.camStartedAt = performance.now();
    glide.camEase = false;
    if (glide.frame === 0) glide.frame = requestAnimationFrame(navGlideStep);
  }

  /**
   * Recadre sans glissement de flèche — un saut, un changement de zoom, la
   * reprise du suivi — dans la même boucle plafonnée, avec une courbe amortie.
   * Rien du tout si la caméra y est déjà : à l'arrêt, chaque relevé redemande
   * la même pose, et c'est ce qui faisait tourner la carte à 120 Hz.
   */
  function easeNavCamera(map: maplibregl.Map, pose: NavCameraPose) {
    const glide = navGlideRef.current;
    const target = glide.camTo ?? currentPose(map);
    if (samePose(target, pose)) return;
    const now = performance.now();
    cancelAnimationFrame(glide.frame);
    // La flèche est déjà à destination (sans quoi elle glisserait) : elle ne
    // doit pas rejouer son dernier glissement sur la nouvelle durée.
    glide.arrowFrom = null;
    glide.arrowTo = null;
    glide.camFrom = currentPose(map);
    glide.camTo = pose;
    glide.camStartedAt = now;
    glide.startedAt = now;
    glide.endsAt = now + NAV_CAMERA_EASE_MS;
    glide.camEase = true;
    glide.drawnAt = 0;
    glide.frame = requestAnimationFrame(navGlideStep);
  }

  // La définition de la carte, légèrement abaissée tant qu'une flèche est
  // suivie : c'est là que la carte se redessine sans arrêt.
  const arrowFollowed = Boolean(navigation?.position);
  // La durée de fondu d'origine des libellés, rendue à la fin de la navigation.
  const labelFadeRef = useRef<number | null>(null);
  // La définition du moment (`navTuning`) : le mode économe du guidage voiture la change.
  const pixelShare = useSyncExternalStore(subscribeNavTuning, () => navTuning.pixelShare);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const full = window.devicePixelRatio || 1;
    const wanted = arrowFollowed ? full * pixelShare : full;
    if (Math.abs(map.getPixelRatio() - wanted) > 0.01) map.setPixelRatio(wanted);
    // **Pas de fondu des libellés** tant que la flèche est suivie. Carte en
    // mouvement, chaque image replace les libellés, et chaque placement relance
    // 300 ms de fondu : MapLibre se redessinait alors à la fréquence de l'écran
    // au lieu de suivre la boucle — mesuré en voiture simulée, 178 rendus par
    // seconde (175 relancés par le placement) contre 61 sans fondu, et 2,46
    // cœurs contre 2,02. L'option publique `fadeDuration` ne se règle qu'à la
    // création de la carte : c'est son champ interne qui est basculé ici. S'il
    // disparaît d'une version de MapLibre, rien ne casse — le fondu revient,
    // et la mesure le dira.
    const labels = map as unknown as { _fadeDuration?: number };
    if (typeof labels._fadeDuration === "number") {
      labelFadeRef.current ??= labels._fadeDuration;
      labels._fadeDuration = arrowFollowed ? 0 : labelFadeRef.current;
    }
  }, [arrowFollowed, pixelShare]);

  // Le glissement ne survit pas à la carte.
  useEffect(() => () => cancelAnimationFrame(navGlideRef.current.frame), []);

  // Le marqueur est créé une fois puis déplacé — le recréer à chaque relevé le
  // ferait clignoter. Il **glisse** d'un relevé au suivant (`glideNavArrow`), et
  // la caméra fait le même chemin, sur la même durée, à vitesse constante et
  // **dans la même boucle** (`navGlideStep`, 60 images par seconde au plus) : la
  // flèche reste ainsi immobile à l'écran pendant que la carte défile. Avec la
  // courbe d'accélération par défaut d'`easeTo`, la carte rattrapait la flèche
  // en freinant puis repartait — une saccade par relevé.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!navigation) {
      // Le guidage s'arrête : la marge de caméra part avec lui, sinon tous les
      // recentrages suivants — un résultat de recherche, le bouton de position —
      // placeraient leur cible dans le bas de l'écran. L'inclinaison revient du
      // même mouvement à ce que dit le menu des calques : le guidage aplatit la
      // carte le temps qu'il dure, y compris en vue 3D.
      navFrameRef.current = null;
      stopNavGlide();
      if (navMarkerRef.current) {
        navMarkerRef.current.remove();
        navMarkerRef.current = null;
        map.easeTo({
          padding: { top: 0, bottom: 0, left: 0, right: 0 },
          pitch: is3DRef.current ? PITCH_3D : 0,
          duration: 400,
        });
      }
      return;
    }

    // En transports, la position manque le plus souvent — on est sous terre —
    // et c'est le cadrage du tronçon qui renseigne. Pas de flèche, alors : une
    // flèche immobile là où le signal s'est perdu induirait en erreur.
    // Vrai si la flèche glisse : la caméra se raccroche alors à sa boucle.
    let gliding = false;
    if (!navigation.position) {
      stopNavGlide();
      navMarkerRef.current?.remove();
      navMarkerRef.current = null;
    } else {
    const lngLat: [number, number] = [navigation.position.lon, navigation.position.lat];
    const large = navigation.largeArrow === true;
    // Passer de la marche à la voiture change la taille : la flèche se refait.
    if (navMarkerRef.current && navMarkerRef.current.getElement().dataset.large !== String(large)) {
      stopNavGlide();
      navMarkerRef.current.remove();
      navMarkerRef.current = null;
    }
    if (!navMarkerRef.current) {
      // maplibre-gl v6 : setLngLat() doit précéder addTo().
      navMarkerRef.current = new maplibregl.Marker({
        element: navArrowElement(large),
        // La flèche appartient au sol : elle suit la rotation et l'inclinaison
        // de la carte, comme le cône de la vue de rue.
        rotationAlignment: "map",
        pitchAlignment: "map",
      })
        .setLngLat(lngLat)
        .addTo(map)
        .setRotation(navigation.heading);
      coneAngleRef.current = null;
      syncNavCone();
      navGlideRef.current = idleGlide(performance.now(), lngLat);
    } else {
      gliding = glideNavArrow(navMarkerRef.current, lngLat, navigation.heading);
    }
    }

    // Cadrage d'un tronçon (guidage en transports). Il n'est rejoué qu'au
    // changement de jeton : la carte relancerait sinon son animation à chaque
    // battement d'horloge.
    const frame = navigation.frame;
    if (frame && frame.token !== navFrameRef.current) {
      navFrameRef.current = frame.token;
      map.fitBounds(
        [
          [frame.bbox[0], frame.bbox[1]],
          [frame.bbox[2], frame.bbox[3]],
        ],
        // La marge basse est la plus large : le bas de l'écran porte la liste
        // des actions, et un tronçon cadré dessous serait invisible.
        { padding: { top: 130, bottom: 300, left: 50, right: 50 }, maxZoom: 16, duration: 700 }
      );
    }

    const camera = navigation.camera;
    if (!camera) navGlideRef.current.camTo = null;
    if (camera) {
      // La marge haute assied le conducteur dans le bas de l'écran et dégage
      // devant lui la place du parcours à venir.
      const pose: NavCameraPose = {
        center: [camera.center.lon, camera.center.lat],
        bearing: camera.bearing,
        zoom: camera.zoom,
        pitch: camera.pitch,
        paddingTop: camera.paddingTop,
      };
      // Pas de glissement — un saut, un simple changement de zoom, la reprise
      // du suivi, l'arrêt : un recadrage amorti, et seulement s'il y a lieu.
      // **Pas d'`easeTo`** : il suit la fréquence de l'écran.
      if (gliding) glideNavCamera(map, pose);
      else easeNavCamera(map, pose);
    }
  }, [navigation]);

  // La boussole, écoutée seulement quand la navigation montre le cône.
  const wantsCompass = navigation?.compass === true;
  useEffect(() => {
    if (!wantsCompass) return;
    const unsubscribe = subscribeCompass((heading) => {
      compassRef.current = heading;
      syncNavCone();
    });
    return () => {
      unsubscribe();
      compassRef.current = null;
      coneAngleRef.current = null;
      navMarkerRef.current?.getElement().classList.remove("has-cone");
    };
    // `syncNavCone` ne lit que des refs : il n'a pas à relancer l'abonnement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsCompass]);

  // Les traces d'un fichier ouvert (GPX, KML, GeoJSON), et le cadrage sur
  // tout ce qu'il montre — une fois, à l'ouverture. Même patron que le tracé
  // d'une course : sa propre source, reposée après chaque changement de style.
  const geoFileRef = useRef(geoFile);
  geoFileRef.current = geoFile;
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      const current = geoFileRef.current;
      if (!current?.tracks.length) {
        for (const id of [GEOFILE_LAYER_ID, GEOFILE_CASING_ID]) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(GEOFILE_SOURCE_ID)) map.removeSource(GEOFILE_SOURCE_ID);
        return;
      }
      const data: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: { type: "MultiLineString", coordinates: current.tracks.map((track) => track.map((p) => [p.lon, p.lat])) },
          },
        ],
      };
      const source = map.getSource(GEOFILE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
      if (source) {
        source.setData(data);
        return;
      }
      // `isStyleLoaded` reste faux tant que des tuiles arrivent : sans nouvel
      // essai, un fichier ouvert pendant le chargement n'était jamais dessiné.
      if (!styleReady(map)) {
        map.once("idle", apply);
        return;
      }
      map.addSource(GEOFILE_SOURCE_ID, { type: "geojson", data });
      map.addLayer({
        id: GEOFILE_CASING_ID,
        type: "line",
        source: GEOFILE_SOURCE_ID,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#ffffff", "line-width": 7, "line-opacity": 0.85 },
      });
      map.addLayer({
        id: GEOFILE_LAYER_ID,
        type: "line",
        source: GEOFILE_SOURCE_ID,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": GEOFILE_COLOR, "line-width": 4 },
      });
    };
    apply();
    // Sans animation : un fichier ouvert depuis une autre application arrive
    // pendant que la page revient au premier plan, où une animation ne tourne pas.
    if (geoFile) {
      const [west, south, east, north] = geoFileBounds(geoFile);
      if (west === east && south === north) map.jumpTo({ center: [west, south], zoom: Math.max(map.getZoom(), 15) });
      else map.fitBounds([west, south, east, north], { padding: 80, maxZoom: 16, duration: 0 });
    }
    map.on("style.load", apply);
    return () => {
      map.off("style.load", apply);
      map.off("idle", apply);
    };
  }, [geoFile]);

  // Les traces des dossiers allumés : comme leurs points, elles se montrent et
  // se cachent avec le dossier, à sa couleur. Pas de cadrage : allumer un
  // dossier ne déplace pas la carte.
  const savedTracksRef = useRef(savedTracks);
  savedTracksRef.current = savedTracks;
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      const current = savedTracksRef.current;
      if (!current.length) {
        if (map.getLayer(SAVED_TRACKS_LAYER_ID)) map.removeLayer(SAVED_TRACKS_LAYER_ID);
        if (map.getSource(SAVED_TRACKS_SOURCE_ID)) map.removeSource(SAVED_TRACKS_SOURCE_ID);
        return;
      }
      const data: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: current.map((folder) => ({
          type: "Feature",
          properties: { color: folder.color },
          geometry: { type: "MultiLineString", coordinates: folder.tracks.map((track) => track.map((p) => [p.lon, p.lat])) },
        })),
      };
      const source = map.getSource(SAVED_TRACKS_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
      if (source) {
        source.setData(data);
        return;
      }
      if (!styleReady(map)) {
        map.once("idle", apply);
        return;
      }
      map.addSource(SAVED_TRACKS_SOURCE_ID, { type: "geojson", data });
      map.addLayer({
        id: SAVED_TRACKS_LAYER_ID,
        type: "line",
        source: SAVED_TRACKS_SOURCE_ID,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": ["get", "color"], "line-width": 4, "line-opacity": 0.85 },
      });
    };
    apply();
    map.on("style.load", apply);
    return () => {
      map.off("style.load", apply);
      map.off("idle", apply);
    };
  }, [savedTracks]);

  // Le tracé d'une course (`navigation.trace`), dessiné tel qu'il arrive.
  //
  // **Pas par la prop `route`** : chaque changement d'itinéraire recadre la
  // carte sur son emprise, et un tracé qui s'allonge toutes les deux secondes
  // ferait sauter la vue autant de fois. Il a donc sa propre source, mise à jour
  // par `setData`, et reposée après chaque changement de style — `setStyle`
  // détruit toutes les sources.
  const trace = navigation?.trace ?? null;
  const traceRef = useRef(trace);
  traceRef.current = trace;
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      const current = traceRef.current;
      if (!current) {
        for (const id of [RUN_TRACE_LAYER_ID, RUN_TRACE_CASING_ID]) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(RUN_TRACE_SOURCE_ID)) map.removeSource(RUN_TRACE_SOURCE_ID);
        return;
      }
      const data: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: { type: "LineString", coordinates: current.points.map((p) => [p.lon, p.lat]) },
          },
        ],
      };
      const source = map.getSource(RUN_TRACE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
      if (source) {
        source.setData(data);
        return;
      }
      if (!styleReady(map)) return; // `style.load` le posera
      map.addSource(RUN_TRACE_SOURCE_ID, { type: "geojson", data });
      map.addLayer({
        id: RUN_TRACE_CASING_ID,
        type: "line",
        source: RUN_TRACE_SOURCE_ID,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#ffffff", "line-width": 8, "line-opacity": 0.85 },
      });
      map.addLayer({
        id: RUN_TRACE_LAYER_ID,
        type: "line",
        source: RUN_TRACE_SOURCE_ID,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": current.color, "line-width": 5 },
      });
    };
    apply();
    map.on("style.load", apply);
    return () => {
      map.off("style.load", apply);
    };
  }, [trace]);

  // Reprendre la carte en main pendant le guidage arrête le suivi : sinon le
  // recentrage suivant ramènerait aussitôt la vue, et il serait impossible de
  // regarder plus loin sur le parcours.
  //
  // Seuls les gestes de l'utilisateur comptent : les événements déclenchés par
  // notre propre `easeTo` n'ont pas d'`originalEvent`, ce qui les distingue.
  const navigating = navigation !== null;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !navigating) return;
    const notify = (event: { originalEvent?: unknown }) => {
      if (!event.originalEvent) return;
      // La boucle de glissement lâche la caméra tout de suite, sans attendre
      // que le guidage ait appris le geste : sinon elle la tirerait encore une
      // image ou deux contre le doigt.
      navGlideRef.current.camTo = null;
      onNavigationPanRef.current();
    };
    map.on("dragstart", notify);
    map.on("rotatestart", notify);
    // La fin du geste aussi : le recentrage automatique de la voiture compte
    // ses secondes depuis le **dernier** contact, pas depuis le premier.
    map.on("dragend", notify);
    map.on("rotateend", notify);
    map.on("pitchstart", notify);
    map.on("zoomstart", notify);
    map.on("zoomend", notify);
    return () => {
      map.off("dragstart", notify);
      map.off("rotatestart", notify);
      map.off("dragend", notify);
      map.off("rotateend", notify);
      map.off("zoomend", notify);
      map.off("pitchstart", notify);
      map.off("zoomstart", notify);
    };
  }, [navigating]);

  // Modes en direct (`src/live/`). Après la création de la carte : les effets
  // tournent dans l'ordre de déclaration, et celui-ci a besoin d'elle.
  const { shownRef: liveShownRef, itemsRef: liveItemsRef } = useLiveLayer(mapRef, liveShow, fuelPoisRef);

  // Calque « Trafic ». Le flux est lu à l'allumage, puis relu à l'intervalle de
  // son cache (`services/traffic.ts`) : trois minutes, la cadence à laquelle la
  // source elle-même republie. Éteindre le calque arrête la relecture — un
  // calque invisible n'a pas à consommer de données.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!traffic) {
      trafficEventsRef.current = [];
      if (styleReady(map)) applyTraffic(map, false, []);
      return;
    }

    let cancelled = false;

    function refresh() {
      getTrafficEvents()
        .then((events) => {
          if (cancelled) return;
          trafficEventsRef.current = events;
          const current = mapRef.current;
          if ((current && styleReady(current))) applyTraffic(current, true, events);
        })
        .catch(() => {
          // Source injoignable — pas de relais en production, réseau coupé :
          // le calque reste allumé et vide plutôt que de s'éteindre tout seul.
        });
    }

    refresh();
    const timer = window.setInterval(refresh, CONFIG.TRAFFIC_TTL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      const current = mapRef.current;
      if ((current && styleReady(current))) applyTraffic(current, false, []);
    };
  }, [traffic]);

  // Recentrage demandé (résultat de recherche, géolocalisation...)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !flyTo) return;
    // Pendant le guidage, se rendre ailleurs vaut reprise en main : sans cela,
    // le relevé GPS suivant ramènerait la carte sur le marcheur une seconde
    // après, et le lieu qu'on voulait voir aurait disparu. Le bouton
    // « Recentrer » rend la main au guidage.
    // Placement d'ouverture sur la position : immédiat, et abandonné si
    // l'utilisateur a déjà pris la carte en main — le relevé GPS peut arriver
    // plusieurs secondes après le démarrage.
    if (flyTo.initial) {
      if (!userTouchedRef.current) map.jumpTo({ center: [flyTo.lon, flyTo.lat], zoom: flyTo.zoom ?? 16 });
      return;
    }
    if (navMarkerRef.current) onNavigationPanRef.current();
    // Le zoom demandé est un **plancher**, jamais un plafond (demande
    // explicite : toucher un lieu au zoom 19 ramenait la carte au 16 — un
    // dézoom qui ne servait à rien et noyait la rue sous les pastilles). De
    // loin, un résultat de recherche rapproche toujours ; de près, on reste.
    map.flyTo({
      center: [flyTo.lon, flyTo.lat],
      zoom: Math.max(map.getZoom(), flyTo.zoom ?? 16),
      essential: true,
      padding: { ...map.getPadding(), left: insetLeftRef.current },
    });
  }, [flyTo]);

  // Le contour de la ville ou du quartier ouvert, et le cadrage sur lui. Reposé
  // après chaque changement de style, qui retire toutes nos sources.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => applyAreaOutline(map, areaOutline);
    if (styleReady(map)) apply();
    map.on("style.load", apply);
    if (areaOutline) {
      let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
      const rings = areaOutline.type === "Polygon" ? [areaOutline.coordinates] : areaOutline.coordinates;
      for (const polygon of rings) {
        for (const [lon, lat] of polygon[0]) {
          west = Math.min(west, lon); east = Math.max(east, lon);
          south = Math.min(south, lat); north = Math.max(north, lat);
        }
      }
      map.fitBounds([[west, south], [east, north]], {
        // La marge de la colonne du grand écran est déjà celle de la carte
        // (`insetLeft`) : `fitBounds` s'y ajoute.
        padding: { top: 90, bottom: 90, left: 60, right: 80 },
        maxZoom: 15,
        duration: 700,
      });
    }
    return () => {
      map.off("style.load", apply);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [areaOutline]);

  // Le décalage de la colonne du grand écran. Les autres marges de la caméra
  // (celle du guidage, en haut) sont gardées : seule la gauche change.
  //
  // **Jamais pendant un mouvement** : choisir un lieu ouvre la colonne et lance
  // le vol vers lui dans le même rendu, et un `easeTo` l'aurait interrompu à
  // mi-chemin (constaté). Le vol emporte donc le décalage avec lui (voir
  // l'effet `flyTo`), et celui-ci n'est rattrapé qu'à l'arrêt de la carte.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const sync = () => {
      const target = insetLeftRef.current;
      if (map.isMoving() || map.getPadding().left === target) return;
      map.easeTo({ padding: { ...map.getPadding(), left: target }, duration: 300 });
    };
    sync();
    map.on("moveend", sync);
    return () => {
      map.off("moveend", sync);
    };
  }, [insetLeft]);

  // Remise au nord. **Le seul cap est remis**, pas l'inclinaison : en 3D, se
  // réorienter ne veut pas dire renoncer au relief qu'on est en train de
  // regarder.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || northRequest === null) return;
    map.easeTo({ bearing: 0, duration: 400 });
  }, [northRequest]);

  return <div ref={containerRef} className="map-container" />;
});
