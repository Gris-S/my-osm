/**
 * Pose une entrée dans un cache en mémoire et oublie les plus anciennes au-delà
 * de `max`. Une `Map` garde l'ordre d'insertion : reposer une clé la remet en
 * fin de file, et la première est la plus anciennement écrite.
 *
 * Une dizaine de caches ne s'en servaient pas et ne rendaient jamais rien
 * (itinéraires de transports, météo, commerces hors tuiles) : chacun grossissait
 * jusqu'à la fermeture de l'application.
 */
export function setCapped<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  cache.delete(key);
  cache.set(key, value);
  for (const oldest of cache.keys()) {
    if (cache.size <= max) break;
    cache.delete(oldest);
  }
}
