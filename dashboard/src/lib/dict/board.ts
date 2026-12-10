// Spanish and German for this part of the dashboard, keyed by the English text. See ../i18n.ts.
const dict: { es: Record<string, string>; de: Record<string, string> } = {
  es: {
    "Refresh the board automatically": "Refrescar el tablero automáticamente",
    "Refresh the board every": "Refrescar el tablero cada",
    "Reads the board again every so many seconds, in this browser only. Empty means {n}.": "Vuelve a leer el tablero cada tantos segundos, solo en este navegador. Vacío significa {n}.",
    "Board refresh": "Refresco del tablero",
    "Seconds between refreshes": "Segundos entre refrescos",
    "s": "s",
    "The issue's last comment says what it waits for.": "El último comentario del issue dice a qué espera.",
    "Next try in {time}": "Próximo intento en {time}",
    "Next try due now": "El próximo intento toca ya",
    "Waiting for the usage limit or the network. The step paused, and the factory tries again every hour. The issue's last comment says which one.":
      "Esperando al límite de uso o a la red. El paso se pausó y la fábrica lo reintenta cada hora. El último comentario del issue dice cuál de los dos.",
  },
  de: {
    "Refresh the board automatically": "Board automatisch aktualisieren",
    "Refresh the board every": "Board aktualisieren alle",
    "Reads the board again every so many seconds, in this browser only. Empty means {n}.": "Liest das Board alle so vielen Sekunden neu, nur in diesem Browser. Leer heißt {n}.",
    "Board refresh": "Board-Aktualisierung",
    "Seconds between refreshes": "Sekunden zwischen Aktualisierungen",
    "s": "s",
    "The issue's last comment says what it waits for.": "Der letzte Kommentar im Issue sagt, worauf es wartet.",
    "Next try in {time}": "Nächster Versuch in {time}",
    "Next try due now": "Nächster Versuch ist jetzt fällig",
    "Waiting for the usage limit or the network. The step paused, and the factory tries again every hour. The issue's last comment says which one.":
      "Wartet auf das Nutzungslimit oder das Netzwerk. Der Schritt pausiert, und die Fabrik versucht es jede Stunde erneut. Der letzte Kommentar im Issue sagt, worauf.",
  },
};
export default dict;
