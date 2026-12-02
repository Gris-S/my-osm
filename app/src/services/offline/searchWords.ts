// Comment l'index de recherche hors ligne lit un texte. **Une seule lecture**
// pour ce qu'on range (`download.ts`, `addresses.ts`) et pour ce qu'on cherche
// (`index.ts`) : écrite trois fois, une retouche d'un seul côté rendait des
// lieux introuvables sans qu'aucun test le dise.
//
// shortcut: les mots sont découpés sur a-z et 0-9, un nom grec ou cyrillique ne donne donc aucun mot ; passer à `\p{L}\p{N}` demande de réindexer les zones déjà téléchargées (« cœur » est rangé « ur »).

/** Sans accents ni majuscules. */
export function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/** Les mots d'un texte, de deux lettres au moins. */
export function searchWords(text: string): string[] {
  return fold(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}
