import { useCallback, useRef, useState } from "react";
import { searchBrandPlaces } from "../services/overpass";
import type { Place } from "../types";

// ---------------------------------------------------------------------------
// La recherche d'enseigne : « afficher tous les … » dans l'emprise visible.
// Sorti d'`App` sans rien changer.
// ---------------------------------------------------------------------------

export function useBrandSearch() {
  // Recherche d'enseigne : la carte n'affiche plus que les lieux dont le nom
  // correspond, quelles que soient les catégories cochées — celles-ci sont
  // conservées telles quelles et reprennent la main à la sortie.
  const [brand, setBrand] = useState<string | null>(null);
  const [brandPlaces, setBrandPlaces] = useState<Place[] | null>(null);
  const [brandComplete, setBrandComplete] = useState(true);
  const [brandFailed, setBrandFailed] = useState(false);
  const [brandStale, setBrandStale] = useState(false);
  const [brandLoading, setBrandLoading] = useState(false);

  // L'emprise visible, tenue par une ref : la recherche d'enseigne porte sur ce
  // qu'on voit, sans que chaque déplacement de carte provoque un rendu.
  const viewportRef = useRef<[number, number, number, number] | null>(null);
  const handleViewportChange = useCallback((bbox: [number, number, number, number]) => {
    viewportRef.current = bbox;
  }, []);

  // La recherche en cours. Fermée ou remplacée avant sa réponse, elle se tait :
  // sinon ses résultats se posaient sur la carte après coup, sans bandeau, et
  // remplaçaient les catégories (ou, sur un échec, vidaient la carte).
  const pending = useRef<AbortController | null>(null);

  const runBrandSearch = useCallback(async (query: string) => {
    const bbox = viewportRef.current;
    if (!bbox) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBrand(query);
    setBrandStale(false);
    setBrandLoading(true);
    setBrandFailed(false);
    try {
      const { places, complete } = await searchBrandPlaces(query, bbox, controller.signal);
      if (controller.signal.aborted) return;
      setBrandPlaces(places);
      setBrandComplete(complete);
    } catch {
      if (controller.signal.aborted) return;
      // Un service injoignable n'est pas une absence de magasins : le bandeau
      // doit dire l'un et pas l'autre.
      setBrandPlaces([]);
      setBrandFailed(true);
    } finally {
      if (pending.current === controller) setBrandLoading(false);
    }
  }, []);

  const handleBrandStale = useCallback(() => setBrandStale(true), []);

  const closeBrand = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setBrandLoading(false);
    setBrand(null);
    setBrandPlaces(null);
    setBrandStale(false);
  }, []);

  return { brand, brandPlaces, brandComplete, brandFailed, brandStale, brandLoading, handleViewportChange, runBrandSearch, handleBrandStale, closeBrand };
}
