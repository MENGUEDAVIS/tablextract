import type { Cell, Grid } from './types.ts'
import { expand } from './html.ts'

// Numeric features for the three models. Training exports and the shipped runtime both call these,
// so names and order are the model's input contract: append new features at the end, never reorder.

// bool: check marks and yes/no cells. The features count them as text exactly as before they had a type of their own
// (legacyType), so numFrac/textFrac/typeMatch and the stub rule keep their meaning; they only feed boolFrac.
export type CellType = 'empty' | 'num' | 'nullish' | 'year' | 'date' | 'sym' | 'text' | 'bool'

const NULLISH = /^(?:[-\u2013\u2014\u2212\u2012~*]+|n\/?a|na|nm|n\.m\.|none|nil|null|tbd|tba|\?|\u2026|x)$/i
const SYM_ONLY = /^[$\u20ac\u00a3\u00a5\u20b9%()\u2030]+$/
const YEARISH = /^(?:(?:fy|cy)\s?)?(?:1[89]|20)\d{2}(?:\s?[-\u2013/]\s?(?:(?:1[89]|20)?\d{2}))?(?:\s?[a-z]{1,2})?$|^q[1-4]\s?(?:1[89]|20)\d{2}$|^(?:1[89]|20)\d{2}\s?q[1-4]$/i
const DATEISH = /^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{2,4})?$|^\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:\s+\d{2,4})?$/i

const BOOL = /^(?:[\u2713\u2714\u2611\u2705\u2717\u2718\u2715\u2716\u2612\u274c\u25cf\u25cb\u25ef]|yes|no|y|n|ja|nein|oui|non|s\u00ed|si|sim|n\u00e3o|nao|\u0434\u0430|\u043d\u0435\u0442|\u0442\u0430\u043a|\u043d\u0456|evet|hay\u0131r|tak|nie|ano|kyll\u00e4|ei|\u306f\u3044|\u3044\u3044\u3048|\u662f|\u5426|\u6709|\u65e0|\u7121|\uc608|\uc544\ub2c8\uc624|\u0646\u0639\u0645|\u0644\u0627|\u05db\u05df|\u05dc\u05d0|\u0939\u093e\u0901|\u0928\u0939\u0940\u0902)$/iu
// Numbers that are numeric for typing but not summable: "12.3 \u00b1 0.4", "12.3 (10.1\u201314.5)", "0.45 (0.12)", ranges "10 \u2014 20"
// ("20 to 24" stays text: age bands and the like are labels)
const NUM_TOKEN = String.raw`[-\u2212+]?[$\u20ac\u00a3\u00a5\u20b9]?\d[\d.,']*%?`
const NUM_PAIR = new RegExp(String.raw`^${NUM_TOKEN}\s*(?:\u00b1|\+/-|\+-)\s*${NUM_TOKEN}$|^${NUM_TOKEN}\s*[(\[]\s*${NUM_TOKEN}(?:\s*(?:[-\u2013\u2014,;]|to)\s*${NUM_TOKEN})?\s*[)\]]$|^${NUM_TOKEN}\s*[-\u2013\u2014~]\s*${NUM_TOKEN}$`, 'i')

export function cellType(text: string): CellType {
	const t = text.trim()
	if (!t) return 'empty'
	if (NULLISH.test(t)) return 'nullish'
	if (SYM_ONLY.test(t)) return 'sym'
	if (YEARISH.test(t)) return 'year'
	if (DATEISH.test(t)) return 'date'
	if (BOOL.test(t)) return 'bool'
	const core = t
		.replace(/^[(\[]|[)\]]$/g, '')
		.replace(/[$\u20ac\u00a3\u00a5\u20b9%\u2030+\-\u2212\u2013,'\s\u00a0*]/g, '')
		.replace(/(?:k|m|b|bn|mn|million|billion|thousand|x|pts?|bps)$/i, '')
	if (/^\d+(?:\.\d+)?$|^\.\d+$/.test(core)) return 'num'
	return parseNumber(t) !== null || NUM_PAIR.test(t) ? 'num' : 'text'
}

// cellType with bool counted as text, as the features did before the bool type existed
export const legacyType = (text: string): CellType => { const t = cellType(text); return t === 'bool' ? 'text' : t }

const numeric = (t: CellType) => t === 'num' || t === 'nullish' || t === 'sym'

// Word lists in de fr es it pt nl sv da no fi pl cs ru uk tr ar he ja zh ko hi (English ones below them).
// \b is ASCII-only in JS, so word edges are Unicode lookarounds; CJK words have no edges and match at the start or the
// end of the label ("\u8cc7\u7523\u5408\u8a08" = total assets). Shared with src/rules.ts through EXPLICIT_TOTAL.
const W = String.raw`[\p{L}\p{M}\p{N}]`
const alt = (xs: string[]) => xs.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')).join('|')
const INTL_TOTAL = ['gesamt', 'insgesamt', 'gesamtsumme', 'zwischensumme', 'endsumme', 'summe', 'gesamtbetrag', 'totale', 'totali', 'totales', 'totaux', 'sous-total', 'sous-totaux', 'total g\u00e9n\u00e9ral', 'somme', 'suma total', 'suma', 'soma', 'totaal', 'subtotaal', 'totaal generaal', 'totalt', 'summa', 'delsumma', 'i alt', 'yhteens\u00e4', 'kaikki yhteens\u00e4', 'razem', 'og\u00f3\u0142em', 'celkem', 'celkov\u00fd sou\u010det', '\u00fahrnem', 'sou\u010det', '\u0438\u0442\u043e\u0433\u043e', '\u0432\u0441\u0435\u0433\u043e', '\u043e\u0431\u0449\u0438\u0439 \u0438\u0442\u043e\u0433', '\u0438\u0442\u043e\u0433', '\u0432\u0441\u044c\u043e\u0433\u043e', '\u0443\u0441\u044c\u043e\u0433\u043e', '\u0440\u0430\u0437\u043e\u043c', '\u043f\u0456\u0434\u0441\u0443\u043c\u043e\u043a', 'toplam', 'toplam\u0131', 'genel toplam', 'ara toplam', '\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a', '\u0625\u062c\u0645\u0627\u0644\u064a', '\u0627\u0644\u0627\u062c\u0645\u0627\u0644\u064a', '\u0627\u062c\u0645\u0627\u0644\u064a', '\u0627\u0644\u0645\u062c\u0645\u0648\u0639', '\u0645\u062c\u0645\u0648\u0639', '\u05e1\u05d4\u05f4\u05db', '\u05e1\u05d4"\u05db', "\u05e1\u05d4''\u05db", '\u05e1\u05d4\u05f3\u05f3\u05db', '\u05e1\u05da \u05d4\u05db\u05dc', '\u05e1\u05da \u05d4\u05db\u05d5\u05dc', '\u0915\u0941\u0932', '\u0915\u0941\u0932 \u092f\u094b\u0917', '\u092f\u094b\u0917']
// also as the last word: "Umsatz gesamt", "Aktiver i alt", "Varat yhteens\u00e4", "Aktywa razem", "\u0410\u043a\u0442\u0438\u0432\u043e\u0432 \u0432\u0441\u0435\u0433\u043e"
const INTL_TOTAL_END = ['gesamt', 'insgesamt', 'totale', 'totali', 'totales', 'totaux', 'totaal', 'totalt', 'i alt', 'yhteens\u00e4', 'razem', 'og\u00f3\u0142em', 'celkem', '\u00fahrnem', '\u0438\u0442\u043e\u0433\u043e', '\u0432\u0441\u0435\u0433\u043e', '\u0432\u0441\u044c\u043e\u0433\u043e', '\u0443\u0441\u044c\u043e\u0433\u043e', '\u0440\u0430\u0437\u043e\u043c', 'toplam', 'toplam\u0131', '\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a', '\u0627\u0644\u0645\u062c\u0645\u0648\u0639']
const CJK_TOTAL = ['\u5408\u8a08', '\u7dcf\u8a08', '\u5c0f\u8a08', '\u603b\u8ba1', '\u5408\u8ba1', '\u5c0f\u8ba1', '\u7e3d\u8a08', '\u5171\u8ba1', '\u5171\u8a08', '\ud569\uacc4', '\ucd1d\uacc4', '\uc18c\uacc4']
const INTL_AVERAGE = ['durchschnitt', 'mittelwert', 'moyenne', 'promedio', 'm\u00e9dia', 'gemiddelde', 'gemiddeld', 'genomsnitt', 'medelv\u00e4rde', 'gjennomsnitt', 'gennemsnit', 'keskiarvo', '\u015brednia', 'pr\u016fm\u011br', '\u0441\u0440\u0435\u0434\u043d\u0435\u0435', '\u0432 \u0441\u0440\u0435\u0434\u043d\u0435\u043c', '\u0441\u0435\u0440\u0435\u0434\u043d\u0454', 'ortalama', '\u0627\u0644\u0645\u062a\u0648\u0633\u0637', '\u0645\u062a\u0648\u0633\u0637', '\u05de\u05de\u05d5\u05e6\u05e2', '\u0914\u0938\u0924']
const INTL_TOTAL_RE = String.raw`^(?:${alt(INTL_TOTAL)})(?!${W})|(?<!${W})(?:${alt(INTL_TOTAL_END)})$|^(?:${alt(INTL_AVERAGE)})(?:\s\S+)?$|^(?:${alt(CJK_TOTAL)})|(?:${alt(CJK_TOTAL)})$|^(?:\u8a08|\u8ba1|\uacc4|ensemble)$|^(?:\u5e73\u5747|\ud3c9\uade0)|(?:\u5e73\u5747|\ud3c9\uade0)$`
// notes: unambiguous words at the start; short or ambiguous ones ("Not", "Nota", "\u6ce8") only before a colon or alone
const INTL_NOTE = ['quelle', 'quellen', 'anmerkung', 'anmerkungen', 'fu\u00dfnote', 'fussnote', 'erl\u00e4uterung', 'fuente', 'fuentes', 'observaci\u00f3n', 'observaciones', 'bronnen', 'opmerking', 'k\u00e4lla', 'k\u00e4llor', 'anm\u00e4rkning', 'l\u00e4hde', 'l\u00e4hteet', 'huomautus', '\u017ar\u00f3d\u0142o', '\u017ar\u00f3d\u0142a', 'uwaga', 'uwagi', 'pozn\u00e1mka', 'pozn\u00e1mky', '\u0438\u0441\u0442\u043e\u0447\u043d\u0438\u043a', '\u0438\u0441\u0442\u043e\u0447\u043d\u0438\u043a\u0438', '\u043f\u0440\u0438\u043c\u0435\u0447\u0430\u043d\u0438\u0435', '\u043f\u0440\u0438\u043c\u0435\u0447\u0430\u043d\u0438\u044f', '\u0434\u0436\u0435\u0440\u0435\u043b\u043e', '\u0434\u0436\u0435\u0440\u0435\u043b\u0430', '\u043f\u0440\u0438\u043c\u0456\u0442\u043a\u0430', '\u043f\u0440\u0438\u043c\u0456\u0442\u043a\u0438', 'kaynak', 'kaynaklar', 'a\u00e7\u0131klama', '\u0627\u0644\u0645\u0635\u062f\u0631', '\u0627\u0644\u0645\u0635\u0627\u062f\u0631', '\u0645\u0644\u0627\u062d\u0638\u0629', '\u0645\u0644\u0627\u062d\u0638\u0627\u062a', '\u05de\u05e7\u05d5\u05e8', '\u05de\u05e7\u05d5\u05e8\u05d5\u05ea', '\u05d4\u05e2\u05e8\u05d4', '\u05d4\u05e2\u05e8\u05d5\u05ea', '\u0938\u094d\u0930\u094b\u0924', '\u091f\u093f\u092a\u094d\u092a\u0923\u0940']
const INTL_NOTE_COLON = ['hinweis', 'hinweise', 'remarque', 'remarques', 'nota', 'notas', 'fonte', 'fontes', 'bron', 'noot', 'anm', 'kilde', 'kilder', 'merknad', 'huom', 'zdroj', '\u043f\u0440\u0438\u043c', 'not', 'notlar', '\u0645\u0635\u062f\u0631', '\u0928\u094b\u091f', '\u51fa\u5178', '\u51fa\u6240', '\u8cc7\u6599', '\u8d44\u6599\u6765\u6e90', '\u8cc7\u6599\u4f86\u6e90', '\u6765\u6e90', '\u4f86\u6e90', '\u6ce8', '\u6ce8\u8a18', '\u5907\u6ce8', '\u5099\u8a3b', '\u9644\u6ce8', '\u8bf4\u660e', '\u8aaa\u660e', '\ucd9c\ucc98', '\uc790\ub8cc', '\uc8fc', '\ube44\uace0']
const INTL_NOTE_RE = String.raw`^(?:${alt(INTL_NOTE)})(?!${W})|^(?:${alt(INTL_NOTE_COLON)})\s*(?:[:\uff1a]|[\d\uff11-\uff19]+[:\uff1a)\uff09.]|$)|^\u203b`
const INTL_UNIT = ['in tausend', 'in tsd', 'tsd', 'teur', 't\u20ac', 'in mio', 'mio', 'in millionen', 'in milliarden', 'mrd', 'en milliers', 'en millions', 'en milliards', 'k\u20ac', 'm\u20ac', 'en miles', 'en millones', 'miles de', 'millones de', 'in migliaia', 'in milioni', 'migliaia di', 'milioni di', 'em milhares', 'em milh\u00f5es', 'milhares de', 'milh\u00f5es de', 'in duizenden', 'in miljoenen', 'tkr', 'mkr', 'tusen', 'miljoner', 'tusinde', 'millioner', 'tuhatta', 'miljoonaa', 'tys', 'mln', 'mld', 'tis', 'k\u010d', 'z\u0142', '\u0442\u044b\u0441', '\u043c\u043b\u043d', '\u043c\u043b\u0440\u0434', '\u0440\u0443\u0431', '\u0442\u0438\u0441', '\u0433\u0440\u043d', 'milyon', 'milyar', '\u0628\u0627\u0644\u0622\u0644\u0627\u0641', '\u0628\u0627\u0644\u0645\u0644\u0627\u064a\u064a\u0646', '\u0623\u0644\u0641', '\u0645\u0644\u064a\u0648\u0646', '\u05d1\u05d0\u05dc\u05e4\u05d9', '\u05d1\u05de\u05d9\u05dc\u05d9\u05d5\u05e0\u05d9', '\u05e9"\u05d7', '\u05e9\u05f4\u05d7', '\u0915\u0930\u094b\u0921\u093c', '\u0932\u093e\u0916', '\u0930\u0941\u092a\u092f\u0947']
const CJK_UNIT = ['\u767e\u4e07\u5186', '\u5343\u5186', '\u5104\u5186', '\u4e07\u5186', '\u5358\u4f4d', '\u5355\u4f4d', '\u55ae\u4f4d', '\u4e07\u5143', '\u4ebf\u5143', '\u5343\u5143', '\u767e\u4e07\u5143', '\u4eba\u6c11\u5e01', '\ubc31\ub9cc\uc6d0', '\ucc9c\uc6d0', '\uc5b5\uc6d0', '\ub2e8\uc704']
const INTL_UNIT_RE = String.raw`(?<!${W})(?:${alt(INTL_UNIT)})\.?(?!${W})|${alt(CJK_UNIT)}|[(\uff08](?:\u5186|\u5143|\uc6d0|%)[)\uff09]`
const INTL_HEADER = ['name', 'jahr', 'datum', 'land', 'stadt', 'preis', 'betrag', 'wert', 'anzahl', 'menge', 'typ', 'beschreibung', 'kategorie', 'rang', 'nr.', 'titel', 'punkte', 'ergebnis', 'zeit', 'alter', 'einwohner', 'fl\u00e4che', 'quelle', 'bezeichnung', 'gruppe', 'mannschaft', 'spieler', 'saison',
	'nom', 'ann\u00e9e', 'pays', 'ville', 'prix', 'montant', 'valeur', 'nombre', 'quantit\u00e9', 'cat\u00e9gorie', 'n\u00b0', 'statut', 'titre', 'r\u00e9sultat', 'temps', '\u00e2ge', 'superficie', 'r\u00e9gion', '\u00e9quipe', 'joueur', 'saison',
	'a\u00f1o', 'fecha', 'pa\u00eds', 'ciudad', 'precio', 'importe', 'valor', 'cantidad', 'tipo', 'descripci\u00f3n', 'categor\u00eda', 'puesto', 'estado', 't\u00edtulo', 'puntos', 'resultado', 'tiempo', 'edad', 'poblaci\u00f3n', 'regi\u00f3n', 'equipo', 'jugador', 'temporada',
	'nome', 'anno', 'paese', 'citt\u00e0', 'prezzo', 'importo', 'valore', 'quantit\u00e0', 'descrizione', 'categoria', 'posizione', 'stato', 'titolo', 'punti', 'risultato', 'et\u00e0', 'popolazione', 'regione', 'squadra', 'giocatore', 'stagione',
	'ano', 'pa\u00eds', 'cidade', 'pre\u00e7o', 'quantidade', 'descri\u00e7\u00e3o', 'posi\u00e7\u00e3o', 'pontos', 'idade', 'popula\u00e7\u00e3o', 'regi\u00e3o', 'equipe', 'jogador',
	'naam', 'jaar', 'stad', 'prijs', 'bedrag', 'waarde', 'aantal', 'soort', 'omschrijving', 'categorie', 'positie', 'punten', 'uitslag', 'tijd', 'leeftijd', 'inwoners', 'oppervlakte', 'regio', 'ploeg', 'speler', 'seizoen',
	'namn', '\u00e5r', 'belopp', 'v\u00e4rde', 'antal', 'beskrivning', 'kategori', 'placering', 'po\u00e4ng', 'resultat', 'tid', '\u00e5lder', 'befolkning', 'lag', 'spelare', 's\u00e4song',
	'navn', 'dato', 'bel\u00f8b', 'bel\u00f8p', 'v\u00e6rdi', 'verdi', 'antall', 'beskrivelse', 'plassering', 'tittel', 'poeng', 'alder', 'spiller', 's\u00e6son', 'sesong',
	'nimi', 'vuosi', 'p\u00e4iv\u00e4m\u00e4\u00e4r\u00e4', 'maa', 'kaupunki', 'hinta', 'arvo', 'm\u00e4\u00e4r\u00e4', 'tyyppi', 'kuvaus', 'luokka', 'sijoitus', 'pisteet', 'tulos', 'aika', 'ik\u00e4', 'v\u00e4kiluku', 'alue', 'joukkue', 'pelaaja', 'kausi',
	'nazwa', 'imi\u0119', 'rok', 'kraj', 'miasto', 'cena', 'kwota', 'warto\u015b\u0107', 'liczba', 'ilo\u015b\u0107', 'opis', 'miejsce', 'tytu\u0142', 'punkty', 'wynik', 'czas', 'wiek', 'ludno\u015b\u0107', 'powierzchnia', 'dru\u017cyna', 'zawodnik', 'sezon',
	'n\u00e1zev', 'jm\u00e9no', 'zem\u011b', 'm\u011bsto', '\u010d\u00e1stka', 'hodnota', 'po\u010det', 'mno\u017estv\u00ed', 'popis', 'po\u0159ad\u00ed', 'stav', 'body', 'v\u00fdsledek', '\u010das', 'v\u011bk', 'obyvatelstvo', 'rozloha', 't\u00fdm', 'hr\u00e1\u010d', 'sez\u00f3na',
	'\u043d\u0430\u0437\u0432\u0430\u043d\u0438\u0435', '\u0438\u043c\u044f', '\u0433\u043e\u0434', '\u0434\u0430\u0442\u0430', '\u0441\u0442\u0440\u0430\u043d\u0430', '\u0433\u043e\u0440\u043e\u0434', '\u0446\u0435\u043d\u0430', '\u0441\u0443\u043c\u043c\u0430', '\u0437\u043d\u0430\u0447\u0435\u043d\u0438\u0435', '\u043a\u043e\u043b\u0438\u0447\u0435\u0441\u0442\u0432\u043e', '\u0442\u0438\u043f', '\u043e\u043f\u0438\u0441\u0430\u043d\u0438\u0435', '\u043a\u0430\u0442\u0435\u0433\u043e\u0440\u0438\u044f', '\u043c\u0435\u0441\u0442\u043e', '\u0441\u0442\u0430\u0442\u0443\u0441', '\u043e\u0447\u043a\u0438', '\u0440\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442', '\u0432\u0440\u0435\u043c\u044f', '\u0432\u043e\u0437\u0440\u0430\u0441\u0442', '\u043d\u0430\u0441\u0435\u043b\u0435\u043d\u0438\u0435', '\u043f\u043b\u043e\u0449\u0430\u0434\u044c', '\u0440\u0435\u0433\u0438\u043e\u043d', '\u043a\u043e\u043c\u0430\u043d\u0434\u0430', '\u0438\u0433\u0440\u043e\u043a', '\u0441\u0435\u0437\u043e\u043d', '\u2116',
	'\u043d\u0430\u0437\u0432\u0430', '\u0456\u043c\u02bc\u044f', "\u0456\u043c'\u044f", '\u0440\u0456\u043a', '\u043a\u0440\u0430\u0457\u043d\u0430', '\u043c\u0456\u0441\u0442\u043e', '\u0446\u0456\u043d\u0430', '\u0441\u0443\u043c\u0430', '\u0437\u043d\u0430\u0447\u0435\u043d\u043d\u044f', '\u043a\u0456\u043b\u044c\u043a\u0456\u0441\u0442\u044c', '\u043e\u043f\u0438\u0441', '\u043a\u0430\u0442\u0435\u0433\u043e\u0440\u0456\u044f', '\u043c\u0456\u0441\u0446\u0435', '\u0447\u0430\u0441', '\u0432\u0456\u043a', '\u043d\u0430\u0441\u0435\u043b\u0435\u043d\u043d\u044f', '\u043f\u043b\u043e\u0449\u0430', '\u0440\u0435\u0433\u0456\u043e\u043d', '\u0433\u0440\u0430\u0432\u0435\u0446\u044c',
	'ad\u0131', 'isim', 'y\u0131l', 'tarih', '\u00fclke', '\u015fehir', 'fiyat', 'tutar', 'de\u011fer', 'say\u0131', 'miktar', 't\u00fcr', 'a\u00e7\u0131klama', 'kategori', 's\u0131ra', 'durum', 'ba\u015fl\u0131k', 'puan', 'sonu\u00e7', 's\u00fcre', 'ya\u015f', 'n\u00fcfus', 'b\u00f6lge', 'tak\u0131m', 'oyuncu',
	'\u0627\u0644\u0627\u0633\u0645', '\u0627\u0644\u0633\u0646\u0629', '\u0627\u0644\u062a\u0627\u0631\u064a\u062e', '\u0627\u0644\u062f\u0648\u0644\u0629', '\u0627\u0644\u0645\u062f\u064a\u0646\u0629', '\u0627\u0644\u0633\u0639\u0631', '\u0627\u0644\u0645\u0628\u0644\u063a', '\u0627\u0644\u0642\u064a\u0645\u0629', '\u0627\u0644\u0639\u062f\u062f', '\u0627\u0644\u0643\u0645\u064a\u0629', '\u0627\u0644\u0646\u0648\u0639', '\u0627\u0644\u0648\u0635\u0641', '\u0627\u0644\u0641\u0626\u0629', '\u0627\u0644\u0645\u0631\u062a\u0628\u0629', '\u0627\u0644\u062d\u0627\u0644\u0629', '\u0627\u0644\u0639\u0646\u0648\u0627\u0646', '\u0627\u0644\u0646\u0642\u0627\u0637', '\u0627\u0644\u0646\u062a\u064a\u062c\u0629', '\u0627\u0644\u0648\u0642\u062a', '\u0627\u0644\u0639\u0645\u0631', '\u0627\u0644\u0633\u0643\u0627\u0646', '\u0627\u0644\u0645\u0633\u0627\u062d\u0629', '\u0627\u0644\u0645\u0646\u0637\u0642\u0629', '\u0627\u0644\u0641\u0631\u064a\u0642', '\u0627\u0644\u0644\u0627\u0639\u0628', '\u0627\u0644\u0645\u0648\u0633\u0645',
	'\u05e9\u05dd', '\u05e9\u05e0\u05d4', '\u05ea\u05d0\u05e8\u05d9\u05da', '\u05de\u05d3\u05d9\u05e0\u05d4', '\u05e2\u05d9\u05e8', '\u05de\u05d7\u05d9\u05e8', '\u05e1\u05db\u05d5\u05dd', '\u05e2\u05e8\u05da', '\u05de\u05e1\u05e4\u05e8', '\u05db\u05de\u05d5\u05ea', '\u05e1\u05d5\u05d2', '\u05ea\u05d9\u05d0\u05d5\u05e8', '\u05e7\u05d8\u05d2\u05d5\u05e8\u05d9\u05d4', '\u05de\u05e7\u05d5\u05dd', '\u05e1\u05d8\u05d8\u05d5\u05e1', '\u05db\u05d5\u05ea\u05e8\u05ea', '\u05e0\u05e7\u05d5\u05d3\u05d5\u05ea', '\u05ea\u05d5\u05e6\u05d0\u05d4', '\u05d6\u05de\u05df', '\u05d2\u05d9\u05dc', '\u05d0\u05d5\u05db\u05dc\u05d5\u05e1\u05d9\u05d9\u05d4', '\u05e9\u05d8\u05d7', '\u05d0\u05d6\u05d5\u05e8', '\u05e7\u05d1\u05d5\u05e6\u05d4', '\u05e9\u05d7\u05e7\u05df', '\u05e2\u05d5\u05e0\u05d4',
	'\u540d\u524d', '\u6c0f\u540d', '\u540d\u79f0', '\u5e74', '\u5e74\u5ea6', '\u65e5\u4ed8', '\u56fd', '\u90fd\u5e02', '\u4fa1\u683c', '\u91d1\u984d', '\u5024', '\u6570', '\u6570\u91cf', '\u7a2e\u985e', '\u8aac\u660e', '\u533a\u5206', '\u9806\u4f4d', '\u72b6\u614b', '\u30bf\u30a4\u30c8\u30eb', '\u5f97\u70b9', '\u7d50\u679c', '\u6642\u9593', '\u5e74\u9f62', '\u4eba\u53e3', '\u9762\u7a4d', '\u5730\u57df', '\u30c1\u30fc\u30e0', '\u9078\u624b', '\u30b7\u30fc\u30ba\u30f3', '\u756a\u53f7', '\u9805\u76ee',
	'\u59d3\u540d', '\u5e74\u4efd', '\u65e5\u671f', '\u56fd\u5bb6', '\u57ce\u5e02', '\u4ef7\u683c', '\u91d1\u989d', '\u6570\u503c', '\u7c7b\u578b', '\u8bf4\u660e', '\u63cf\u8ff0', '\u7c7b\u522b', '\u6392\u540d', '\u72b6\u6001', '\u6807\u9898', '\u5f97\u5206', '\u7ed3\u679c', '\u65f6\u95f4', '\u5e74\u9f84', '\u9762\u79ef', '\u5730\u533a', '\u7403\u961f', '\u7403\u5458', '\u8d5b\u5b63', '\u5e8f\u53f7', '\u9879\u76ee', '\u540d\u7a31', '\u570b\u5bb6', '\u50f9\u683c', '\u91d1\u984d', '\u985e\u578b', '\u8aaa\u660e', '\u985e\u5225', '\u72c0\u614b', '\u6a19\u984c', '\u6642\u9593', '\u5e74\u9f61', '\u5730\u5340', '\u7403\u968a', '\u7403\u54e1', '\u8cfd\u5b63',
	'\uc774\ub984', '\uc5f0\ub3c4', '\ub144\ub3c4', '\ub0a0\uc9dc', '\uad6d\uac00', '\ub3c4\uc2dc', '\uac00\uaca9', '\uae08\uc561', '\uac12', '\uc218\ub7c9', '\uc720\ud615', '\uc124\uba85', '\ubd84\ub958', '\uc21c\uc704', '\uc0c1\ud0dc', '\uc81c\ubaa9', '\uc810\uc218', '\uacb0\uacfc', '\uc2dc\uac04', '\ub098\uc774', '\uc778\uad6c', '\uba74\uc801', '\uc9c0\uc5ed', '\ud300', '\uc120\uc218', '\uc2dc\uc98c', '\ubc88\ud638', '\ud56d\ubaa9',
	'\u0928\u093e\u092e', '\u0935\u0930\u094d\u0937', '\u0938\u093e\u0932', '\u0924\u093f\u0925\u093f', '\u0926\u093f\u0928\u093e\u0902\u0915', '\u0926\u0947\u0936', '\u0936\u0939\u0930', '\u092e\u0942\u0932\u094d\u092f', '\u0915\u0940\u092e\u0924', '\u0930\u093e\u0936\u093f', '\u0938\u0902\u0916\u094d\u092f\u093e', '\u092e\u093e\u0924\u094d\u0930\u093e', '\u092a\u094d\u0930\u0915\u093e\u0930', '\u0935\u093f\u0935\u0930\u0923', '\u0936\u094d\u0930\u0947\u0923\u0940', '\u0938\u094d\u0925\u093e\u0928', '\u0938\u094d\u0925\u093f\u0924\u093f', '\u0936\u0940\u0930\u094d\u0937\u0915', '\u092a\u0930\u093f\u0923\u093e\u092e', '\u0938\u092e\u092f', '\u0906\u092f\u0941', '\u091c\u0928\u0938\u0902\u0916\u094d\u092f\u093e', '\u0915\u094d\u0937\u0947\u0924\u094d\u0930\u092b\u0932', '\u0915\u094d\u0937\u0947\u0924\u094d\u0930', '\u091f\u0940\u092e', '\u0916\u093f\u0932\u093e\u0921\u093c\u0940']
const anyOf = (...res: (RegExp | string)[]) => new RegExp(res.map((r) => (typeof r === 'string' ? r : r.source)).join('|'), 'iu')

const TOTAL_WORDS = anyOf(/^(?:sub-?\s?)?totals?\b|^grand total|^net\b|^sum\b|^all\b|^overall\b|^average\b|^avg\b|^mean\b|^median\b|\btotal$|\btotals$/, INTL_TOTAL_RE)
const NOTE_WORDS = anyOf(/^(?:notes?\b|sources?\b|\*|\u2020|\u2021|\(?[a-z1-9]\)\s|\[\d+\]|footnote|n\.b\.|nb:|data:|figures? in|all figures|amounts? in|\(in (?:thousands|millions|billions)|in (?:thousands|millions|billions)\b|unaudited|see note)/, INTL_NOTE_RE)
const UNIT_WORDS = anyOf(/\b(?:in (?:thousands|millions|billions)|usd|eur|gbp|per cent|percent|%|\$000|\u00a3000|\u20ac000|000s|units?|kg|km|mph|\u00b0[cf])\b/, INTL_UNIT_RE)
const HEADER_WORDS = anyOf(/^(?:name|year|date|total|rank|no\.?|#|id|type|category|description|item|country|state|region|city|team|player|price|amount|value|qty|quantity|count|number|status|notes?|title|position|pos|score|result|time|age|population|area|percent|%|change|units?|code|model|size|weight|height|rate|level|class|group|source|period|month|day|from|to|location|address|email|phone|company|product|brand|version|series|season|club|round|winner|votes?|party|candidate)$/, String.raw`^(?:${alt(INTL_HEADER)})$`)

const FIN_SUBTOTAL = /\b(?:gross (?:profit|margin)|operating (?:income|loss|profit)|(?:income|loss|earnings) (?:\(loss\) )?(?:before|from operations)|net (?:income|loss|earnings|cash|increase|decrease|revenues?|sales|assets)|end of (?:the )?(?:period|year)|total)\b/i

const SUPERSCRIPTS: Record<string, string> = { '\u2070': '0', '\u00b9': '1', '\u00b2': '2', '\u00b3': '3', '\u2074': '4', '\u2075': '5', '\u2076': '6', '\u2077': '7', '\u2078': '8', '\u2079': '9', '\u207b': '-', '\u207a': '+' }
const MAGNITUDE: Record<string, number> = { k: 1e3, thousand: 1e3, thousands: 1e3, m: 1e6, mn: 1e6, mio: 1e6, mln: 1e6, million: 1e6, millions: 1e6, b: 1e9, bn: 1e9, mrd: 1e9, mld: 1e9, billion: 1e9, billions: 1e9, tn: 1e12, trillion: 1e12, trillions: 1e12 }

// Numbers as written in tables: 1,234.5 | 1.234,5 | (1,234) | 1.234- | 1,234 CR / DR | \u25b2 3.2 / \u25bc 1.5 | 1.2e-5 | 1.2\u00d710\u207b\u2075 | 1.2bn, 3.4k, \u20ac2m
// (scaled). Pairs and ranges ("12.3 \u00b1 0.4", "10\u201320") are null: numeric for cellType, never summed.
export function parseNumber(text: string): number | null {
	let t = text.trim()
	if (!t || !/\d/.test(t) || YEARISH.test(t)) return null
	let flip = false
	const arrows = new Set(['\u25b2', '\u25b3', '\u2191', '\u25bc', '\u25bd', '\u2193'])
	const downArrows = new Set(['\u25bc', '\u25bd', '\u2193'])
	if (arrows.has(t[0]!)) { flip = downArrows.has(t[0]!); t = t.slice(1).trimStart() }
	else if (arrows.has(t.at(-1)!)) { flip = downArrows.has(t.at(-1)!); t = t.slice(0, -1).trimEnd() }
	const crdr = /(?<=[\d\s)])(cr|dr)\.?$/i.exec(t)
	if (crdr) { flip = crdr[1].toLowerCase() === 'dr'; t = t.slice(0, crdr.index).trim() }
	if (/\d\s?[-\u2212]$/.test(t)) { flip = true; t = t.replace(/\s?[-\u2212]$/, ''); if (YEARISH.test(t)) return null } // "2001-" is a year span
	const v = parseCore(t)
	return v === null ? null : flip && v > 0 ? -v : v
}

function parseCore(t: string): number | null {
	const neg = /^\(|^[-\u2212\u2013]/.test(t)
	const prefix = new Set(['(', '-', '\u2212', '\u2013', '+', '$', '\u20ac', '\u00a3', '\u00a5', '\u20b9', ' ', '\u00a0'])
	const suffix = new Set([')', '%', '\u2030', '$', '\u20ac', '\u00a3', '\u00a5', ' ', '\u00a0'])
	let start = 0, end = t.length
	while (start < end && prefix.has(t[start]!)) start++
	while (end > start && suffix.has(t[end - 1]!)) end--
	let core = t.slice(start, end)
	// Thousands separated by spaces or apostrophes: "860 324", "1'234.5"
	if (/^\d{1,3}(?:[\s\u00a0\u202f\u2009']\d{3})+(?:[.,]\d+)?$/.test(core)) core = core.replace(/[\s\u00a0\u202f\u2009']/g, '')
	const dot = core.lastIndexOf('.'), comma = core.lastIndexOf(',')
	if (dot >= 0 && comma >= 0) core = dot > comma ? core.replace(/,/g, '') : core.replace(/\./g, '').replace(',', '.') // 1,234.5 | 1.234,5
	else if (comma >= 0) core = /^\d{1,3}(?:,\d{3})+$/.test(core) ? core.replace(/,/g, '') : /^\d*,\d+$/.test(core) ? core.replace(',', '.') : core // 1,234 | 51,4
	else if (core.indexOf('.') !== dot && /^\d{1,3}(?:\.\d{3})+$/.test(core)) core = core.replace(/\./g, '') // 1.234.567
	let v: number
	if (/^\d+(?:\.\d+)?$|^\.\d+$/.test(core)) v = Number(core)
	else {
		const sci = /^(\d+(?:[.,]\d+)?)\s?(?:e|[\u00d7x*\u00b7]\s?10\^?)\s?([+\-\u2212]?\d{1,3})$/i.exec(core.replace(/[\u2070\u00b9\u00b2\u00b3\u2074-\u2079\u207a\u207b]/g, (c) => SUPERSCRIPTS[c]))
		const mag = /^(\d+(?:\.\d+)?|\.\d+|\d{1,3}(?:,\d{3})+(?:\.\d+)?)\s?([a-z]+)\.?$/i.exec(core)
		if (sci) v = Number(`${sci[1].replace(',', '.')}e${sci[2].replace('\u2212', '-')}`)
		// single letters only next to a currency ("\u20ac2m", "$3.4k"): "1500 m" is a distance
		else if (mag && MAGNITUDE[mag[2].toLowerCase()] && (mag[2].length > 1 || /[$\u20ac\u00a3\u00a5\u20b9]/.test(t))) v = Number(mag[1].replace(/,/g, '')) * MAGNITUDE[mag[2].toLowerCase()]
		else return null
	}
	return neg ? -v : v
}

// Labelling conventions shared with pipeline/fix-rules.ts, so the features see exactly what the label rules see.
export const EXPLICIT_TOTAL = anyOf(/^(?:sub-?\s?|grand\s|career\s|overall\s)?totals?\b|\btotals?$|^sum\b|^(?:average|mean|median)(?:\s\S+)?$|^all\s\S+$|^both sexes$/, INTL_TOTAL_RE)
export const ELECTION_LINE = /^(?:(?:valid|invalid|blank|null|spoilt|spoiled|rejected|void)\b.*\b(?:votes?|ballots?)|(?:invalid|blank|null|spoilt)\b|turn-?out\b|registered (?:voters|electors)|eligible voters|electorate\b|votes cast\b|absentees?\b|abstentions?\b|majority\b)/i
const words = (s: string) => s.trim().split(/\s+/).length
export const narrative = (s: string) => words(s) >= 8 || s.length > 60 || (/[.!?]$/.test(s.trim()) && words(s) >= 4)

// Whether row r's numbers equal the sum of a whole block of >= 2 numbers directly above (dir -1) or below (dir 1) in the
// same column. The block must end at text, the table edge or a row for which stop() is true (labelled totals and
// headers in the label rules), so long columns of small numbers do not hit by chance. strict: within rounding, else
// within 1%. At least half of the row's numbers must hit, two when it has several; a lone number must be >= 100.
const NEVER = (_row: number) => false
const lowerBound = (xs: readonly number[], x: number) => { let lo = 0, hi = xs.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid] < x) lo = mid + 1; else hi = mid } return lo }

// stop: a predicate, or the ascending list of exactly the rows for which it is true (O(1) per call instead of O(rows))
export function blockSum(m: (Cell | null)[][], r: number, dir: -1 | 1, strict = true, stop: ((row: number) => boolean) | readonly number[] = NEVER): boolean {
	let numeric = 0, hits = 0, big = false
	const at = (i: number, k: number) => { const x = m[i][k]; return x && x.row === i && x.col === k && x.text.trim() ? x : null }
	const num = parsedSlots(m)
	const index = columnIndex(m)
	let stopRows: readonly number[] | null = typeof stop === 'function' ? null : stop // ascending; a predicate is scanned once per call
	const stopFn = typeof stop === 'function' ? stop : (j: number) => stop[lowerBound(stop, j)] === j
	for (let k = 0; k < m[r].length; k++) {
		const v = num[r][k]
		if (v === null || v === undefined) continue
		numeric++
		big ||= Math.abs(v) >= 100
		if (Math.abs(v) < 10) continue
		const dec = /[.,](\d{1,2})\)?%?$/.exec(at(r, k)!.text.trim())?.[1].length ?? 0
		const tol = (n: number) => (strict ? n * 0.51 * 10 ** -dec : Math.max(0.01 * Math.abs(v), n * 0.51 * 10 ** -dec))
		const c = index[k]
		if (!c.finite) { if (walkSum(num, m.length, r, k, v, dir, tol, stopFn)) hits++; continue }
		// The walk from r adds the numbers of one run (list positions s, s+dir, ..., e; it stops at text or the edge) and
		// hits at a position i where the sum matches and the next slot ends the block: i = e, or the next row stop()s.
		// Run sums come from prefix sums; near the tolerance edge the walk's own left-to-right sum decides, so the result
		// is identical to summing slot by slot.
		const s = dir < 0 ? c.lb[r] - 1 : c.lb[r + 1]
		if (s < 0 || s >= c.rows.length || c.isNull[s]) continue
		const e = dir < 0 ? c.prevNull[s] + 1 : c.nextNull[s] - 1
		const check = (i: number): boolean => {
			const n = (i - s) * dir + 1
			if (n < 2) return false
			const lo = Math.min(i, s), hi = Math.max(i, s)
			const d = Math.abs(c.pre[hi + 1] - c.pre[lo] - v), t = tol(n)
			const margin = 1e-9 * (c.abs[hi + 1] + Math.abs(v))
			if (d > t + margin) return false
			if (d < t - margin) return true
			let sum = 0
			for (let q = s; ; q += dir) { sum += c.vals[q]; if (q === i) break }
			return !(Math.abs(sum - v) > t)
		}
		let hit = check(e)
		if (!hit && stop !== NEVER && e !== s) {
			if (!stopRows) {
				const found: number[] = []
				for (let j = dir < 0 ? 0 : r + 1; j < (dir < 0 ? r : m.length); j++) if (stopFn(j)) found.push(j)
				stopRows = found
			}
			// next slots of candidate positions: list positions strictly after s up to e in walk direction
			const lo = Math.min(c.rows[s + dir], c.rows[e]), hi = Math.max(c.rows[s + dir], c.rows[e])
			for (let q = lowerBound(stopRows, lo); q < stopRows.length && stopRows[q] <= hi; q++) {
				const j = stopRows[q], p = c.lb[j]
				if (c.rows[p] === j && check(p - dir)) { hit = true; break }
			}
		}
		if (hit) hits++
	}
	return hits >= Math.min(2, numeric) && hits / numeric >= 0.5 && (numeric > 1 || big)
}

// The plain slot-by-slot walk (columns holding a non-finite number, where prefix sums do not work).
function walkSum(num: (number | null | undefined)[][], nRows: number, r: number, k: number, v: number, dir: -1 | 1, tol: (n: number) => number, stop: (row: number) => boolean): boolean {
	let sum = 0, n = 0
	for (let i = r + dir; i >= 0 && i < nRows; i += dir) {
		const xv = num[i][k]
		if (xv === undefined) continue
		if (xv === null) break
		sum += xv
		n++
		if (n < 2 || Math.abs(sum - v) > tol(n)) continue
		let j = i + dir
		while (j >= 0 && j < nRows && num[j][k] === undefined) j += dir
		if (j < 0 || j >= nRows || num[j][k] === null || stop(j)) return true
	}
	return false
}

// Per column: the slots that hold a number or text (rows ascending), their values (NaN for text), prefix sums of the
// values and of their absolute values, lb[row] = number of such slots above row, and the nearest text slot before and
// after each position. Cached per matrix like parsedSlots.
type ColumnIndex = { rows: Int32Array; vals: Float64Array; isNull: Uint8Array; pre: Float64Array; abs: Float64Array; lb: Int32Array; prevNull: Int32Array; nextNull: Int32Array; finite: boolean }
const indexCache = new WeakMap<(Cell | null)[][], ColumnIndex[]>()
function columnIndex(m: (Cell | null)[][]): ColumnIndex[] {
	let idx = indexCache.get(m)
	if (idx) return idx
	const num = parsedSlots(m)
	const nCols = m.length ? m[0].length : 0
	idx = Array.from({ length: nCols }, (_, k) => {
		const rows: number[] = []
		for (let i = 0; i < m.length; i++) if (num[i][k] !== undefined) rows.push(i)
		const len = rows.length
		const vals = new Float64Array(len), isNull = new Uint8Array(len), pre = new Float64Array(len + 1), abs = new Float64Array(len + 1)
		let finite = true
		rows.forEach((i, p) => {
			const x = num[i][k]
			if (x === null) { isNull[p] = 1; vals[p] = NaN } else { vals[p] = x; finite &&= Number.isFinite(x) }
			pre[p + 1] = pre[p] + (x === null ? 0 : x)
			abs[p + 1] = abs[p] + (x === null ? 0 : Math.abs(x))
		})
		const lb = new Int32Array(m.length + 1)
		for (let i = 0, p = 0; i <= m.length; i++) { while (p < len && rows[p] < i) p++; lb[i] = p }
		const prevNull = new Int32Array(len), nextNull = new Int32Array(len)
		for (let p = 0, last = -1; p < len; p++) { if (isNull[p]) last = p; prevNull[p] = last }
		for (let p = len - 1, next = len; p >= 0; p--) { if (isNull[p]) next = p; nextNull[p] = next }
		return { rows: Int32Array.from(rows), vals, isNull, pre, abs, lb, prevNull, nextNull, finite }
	})
	indexCache.set(m, idx)
	return idx
}

// parseNumber of every slot that starts a non-empty cell (null: text), undefined for empty and covered slots.
// Cached per matrix: blockSum scans whole columns for every row, which is quadratic in parseNumber calls otherwise.
const parsedCache = new WeakMap<(Cell | null)[][], (number | null | undefined)[][]>()
function parsedSlots(m: (Cell | null)[][]): (number | null | undefined)[][] {
	let p = parsedCache.get(m)
	if (!p) {
		p = m.map((row, i) => row.map((x, k) => (x && x.row === i && x.col === k && x.text.trim() ? parseNumber(x.text) : undefined)))
		parsedCache.set(m, p)
	}
	return p
}

// Stub columns by the labelling convention: the first column (among the first three non-empty ones) whose body cells
// are mostly unique text, else mostly unique text/year/date labels; plus the next columns while the previous one
// groups rows with rowspans. body: the rows to judge by.
export function stubColumns(m: (Cell | null)[][], body: number[], nCols: number): Set<number> {
	const stub = new Set<number>()
	const cells = Array.from({ length: nCols }, (_, k) => [...new Set(body.map((r) => m[r][k]).filter((c): c is Cell => !!c && c.col === k && !!c.text.trim()))])
	const live = cells.map((cs, k) => k).filter((k) => cells[k].length && !cells[k].every((c) => SYM_ONLY.test(c.text.trim())))
	const share = (k: number, ok: (t: CellType) => boolean) => cells[k].filter((c) => ok(legacyType(c.text))).length / cells[k].length >= 0.6
	const unique = (k: number) => new Set(cells[k].map((c) => c.text.trim().toLowerCase())).size / cells[k].length >= 0.6
	const label = (t: CellType) => t === 'text' || t === 'year' || t === 'date'
	const first3 = live.slice(0, 3)
	const f = first3.find((k) => share(k, (t) => t === 'text') && unique(k)) ?? first3.find((k) => share(k, label) && unique(k))
	if (f === undefined) return stub
	stub.add(f)
	for (let i = live.indexOf(f); i + 1 < live.length; i++) {
		if (!cells[live[i]].some((c) => c.rowSpan > 1) || !share(live[i + 1], label)) break
		stub.add(live[i + 1])
	}
	return stub
}

// Totals: share of the row's numbers that equal the sum of >= 2 consecutive numbers directly above in the same column
// (the run stops at a text cell; empty and spanned slots are skipped).
// dir = -1: numbers above (totals at the bottom); dir = 1: numbers below (parent rows such as "Violent offences" above their items).
function sumAbove(vals: (number | null | 'text')[][], r: number, dir = -1): [number, number] {
	let numCells = 0, hits = 0
	const row = vals[r]
	for (let k = 0; k < row.length; k++) {
		const v = row[k]
		if (typeof v !== 'number') continue
		numCells++
		if (v === 0) continue
		const tol = Math.abs(v) >= 100 ? Math.max(1, Math.abs(v) * 0.001) : 1e-6
		let s = 0, cnt = 0
		for (let q = r + dir; q >= 0 && q < vals.length && Math.abs(r - q) <= 80; q += dir) {
			const u = vals[q][k]
			if (u === 'text') break
			if (u === null) continue
			s += u
			cnt++
			if (cnt >= 2 && Math.abs(s - v) <= tol) { hits++; break }
		}
	}
	return [numCells ? hits / numCells : 0, Math.min(hits, 5) / 5]
}

const isTitle = (s: string) => /^[A-Z][a-z]/.test(s) && s.split(/\s+/).filter((w) => /^[a-z]/.test(w) && w.length > 3).length === 0
const isCaps = (s: string) => /[A-Z]/.test(s) && s === s.toUpperCase() && /[A-Z]{2}/.test(s)

type Slot = { cell: Cell | null; origin: boolean; fromAbove: boolean; fromLeft: boolean; type: CellType }

type Analysis = {
	grid: Grid
	m: (Cell | null)[][]
	slots: Slot[][]
	colBodyType: (CellType | null)[]
	colTexts: Map<string, number>[]
	firstNumericRow: number
	rowNumFrac: number[]
	bools: Set<Cell> // cells of type bool (their slot type is text, see legacyType)
}

function analyse(grid: Grid): Analysis {
	const m = expand(grid)
	const types = new Map<Cell, CellType>()
	const bools = new Set<Cell>()
	for (const c of grid.cells) {
		const t = cellType(c.text)
		if (t === 'bool') bools.add(c)
		types.set(c, t === 'bool' ? 'text' : t)
	}
	const slots: Slot[][] = m.map((row, r) =>
		row.map((cell, k) => ({
			cell,
			origin: !!cell && cell.row === r && cell.col === k,
			fromAbove: !!cell && cell.row !== r,
			fromLeft: !!cell && cell.row === r && cell.col !== k,
			type: cell ? types.get(cell)! : 'empty',
		})),
	)

	const bodyStart = Math.floor(grid.nRows * 0.3)
	const colBodyType: (CellType | null)[] = []
	const colTexts: Map<string, number>[] = []
	for (let k = 0; k < grid.nCols; k++) {
		const counts = new Map<CellType, number>()
		const texts = new Map<string, number>()
		for (let r = 0; r < grid.nRows; r++) {
			const s = slots[r][k]
			if (!s.origin || !s.cell!.text) continue
			texts.set(s.cell!.text, (texts.get(s.cell!.text) ?? 0) + 1)
			if (r < bodyStart || s.cell!.colSpan > 1) continue
			const t = numeric(s.type) ? 'num' : s.type
			counts.set(t, (counts.get(t) ?? 0) + 1)
		}
		let best: CellType | null = null
		let bestN = 0
		for (const [t, n] of counts) if (n > bestN) { best = t; bestN = n }
		colBodyType.push(best)
		colTexts.push(texts)
	}

	const rowNumFrac = slots.map((row) => {
		let ne = 0, num = 0
		for (const s of row) if (s.origin && s.type !== 'empty') { ne++; if (numeric(s.type)) num++ }
		return ne ? num / ne : 0
	})
	let firstNumericRow = rowNumFrac.findIndex((f) => f >= 0.5)
	if (firstNumericRow < 0) firstNumericRow = grid.nRows

	return { grid, m, slots, colBodyType, colTexts, firstNumericRow, rowNumFrac, bools }
}

const ROW_BASE = [
	'nonEmpty', 'numFrac', 'nullishFrac', 'yearFrac', 'dateFrac', 'symFrac', 'textFrac',
	'th', 'thead', 'tfoot', 'bold', 'italic', 'shaded', 'link', 'refs',
	'fromAbove', 'fromLeft', 'holes', 'distinctFrac', 'maxColSpanFrac', 'spanStarts', 'rowSpanStarts',
	'firstNonEmptyCol', 'onlyFirstNonEmpty', 'singleCell', 'meanLen', 'maxLen', 'longText',
	'capsFrac', 'titleFrac', 'headerWordFrac', 'colonEnd', 'totalWord', 'noteWord', 'unitWord',
	'indentFirst', 'alignR', 'alignC', 'fontScale', 'gapAbove',
	'typeMatch', 'typeMismatch', 'repeatsInCol', 'uniqueInCol', 'sameAsRow0', 'nested',
] as const

const ROW_NEIGHBOUR = ['nonEmpty', 'numFrac', 'th', 'bold', 'shaded', 'typeMatch', 'onlyFirstNonEmpty', 'indentFirst', 'distinctFrac'] as const

const TABLE_CONTEXT = ['t_rows', 't_cols', 't_firstNumericRow', 't_numFrac', 't_thAny', 't_theadAny', 't_boldFrac', 't_shadedFrac'] as const

// Row value compared with the whole table (value - table mean, value - table max), as webxtract does per page.
const ROW_RELATIVE = ['nonEmpty', 'numFrac', 'textFrac', 'th', 'bold', 'shaded', 'meanLen', 'typeMatch', 'indentFirst', 'fontScale', 'distinctFrac'] as const

export const ROW_FEATURES: string[] = [
	...ROW_BASE,
	...ROW_NEIGHBOUR.map((f) => `prev_${f}`),
	...ROW_NEIGHBOUR.map((f) => `next_${f}`),
	...ROW_NEIGHBOUR.map((f) => `prev2_${f}`),
	'r', 'rFromEnd', 'rFrac', 'rMinusFirstNumeric', 'aboveAllHeaderish', 'prevSameShape',
	...TABLE_CONTEXT,
	...ROW_RELATIVE.map((f) => `rel_mean_${f}`),
	...ROW_RELATIVE.map((f) => `rel_max_${f}`),
	'sumAbove', 'sumAboveN', 'finSubtotal',
	'sumBelow', 'sumBelowN',
	'blockSumAbove', 'blockSumBelow', 'explicitTotal', 'electionLine', 'singleLabel', 'fullWidthLabel', 'narrativeLabel', 'titleish',
	'isPdf', 'contLower', 'contFewer', 'contTextUnderNums',
	'boolFrac',
	'gapRatio', 'contJoin', 'captionLike',
]

// Wrapped lines: the cell above ends mid-phrase (comma, hyphen, open bracket, a function word) or this one starts lower-case.
const OPEN_END = /(?:[,;(\[\-\u2013\u2014/&]|\b(?:and|or|of|the|to|for|in|with|a|an|by|on|at|from|per|as|than|including|excluding|de|la|le|des|du|et|und|der|die|das|von|f\u00fcr|del|y|e|di|en|van|het|och|og|i|w|z|na|\u0438|\u0432|\u043d\u0430))$/iu
// Table/figure captions above the table: "Table 1.", "TABLE 5:", "Exhibit 3 \u2013", "Tabelle 2", "\u8868 1", "\ud45c 2"
const CAPTION = /^(?:table|tab\.|figure|fig\.|exhibit|schedule|chart|appendix|tabelle|tableau|tabla|tabella|tabel|tabell|taulukko|tabulka|\u0442\u0430\u0431\u043b\u0438\u0446\u0430|tablo|\u8868|\u56f3|\u56fe|\ud45c|\uadf8\ub9bc)(?!\p{L})\s*(?:\d+[a-z]?|[ivxlc]+(?!\p{L})|[a-z](?=[-.:\d]))(?:[-.]\d+)?\s*(?:[.:\u2013\u2014-]|$|\s)/iu

function rowBase(a: Analysis, r: number): Record<(typeof ROW_BASE)[number], number> {
	const { grid, slots, colBodyType, colTexts } = a
	const row = slots[r]
	const nCols = grid.nCols
	let origin = 0, nonEmpty = 0, fromAbove = 0, fromLeft = 0, holes = 0
	let num = 0, nullish = 0, year = 0, date = 0, sym = 0, text = 0
	let th = 0, thead = 0, tfoot = 0, bold = 0, italic = 0, shaded = 0, link = 0, refs = 0, nested = 0
	let maxColSpan = 0, spanStarts = 0, rowSpanStarts = 0, firstNonEmpty = -1
	let lenSum = 0, maxLen = 0, longText = 0, caps = 0, title = 0, hw = 0, alignR = 0, alignC = 0
	let fontScale = 0, gapAbove = 0, matchN = 0, match = 0, mismatch = 0, repeats = 0, unique = 0, same0 = 0
	let firstText = ''
	let indentFirst = 0
	const distinct = new Set<Cell>()

	for (let k = 0; k < nCols; k++) {
		const s = row[k]
		if (!s.cell) { holes++; continue }
		distinct.add(s.cell)
		if (s.fromAbove) { fromAbove++; continue }
		if (s.fromLeft) { fromLeft++; continue }
		origin++
		const c = s.cell
		const st = c.style
		if (st.th) th++
		if (st.inThead) thead++
		if (st.inTfoot) tfoot++
		if (st.shaded) shaded++
		if (c.nested) nested++
		fontScale += st.fontScale
		gapAbove = Math.max(gapAbove, st.gapAbove)
		maxColSpan = Math.max(maxColSpan, c.colSpan)
		if (c.colSpan > 1) spanStarts++
		if (c.rowSpan > 1) rowSpanStarts++
		if (s.type === 'empty') continue
		nonEmpty++
		if (firstNonEmpty < 0) { firstNonEmpty = k; firstText = c.text; indentFirst = st.indent }
		if (st.bold) bold++
		if (st.italic) italic++
		if (st.link) link++
		if (c.refs.length) refs++
		if (st.align === 'r') alignR++
		if (st.align === 'c') alignC++
		switch (s.type) {
			case 'num': num++; break
			case 'nullish': nullish++; break
			case 'year': year++; break
			case 'date': date++; break
			case 'sym': sym++; break
			default: text++
		}
		const len = c.text.length
		lenSum += len
		maxLen = Math.max(maxLen, len)
		if (len > 80) longText++
		if (isCaps(c.text)) caps++
		if (isTitle(c.text)) title++
		if (HEADER_WORDS.test(c.text)) hw++
		const body = colBodyType[k]
		if (body && c.colSpan === 1) {
			matchN++
			const t = numeric(s.type) ? 'num' : s.type
			if (t === body) match++
			else if ((t === 'num') !== (body === 'num')) mismatch++
		}
		const seen = colTexts[k].get(c.text) ?? 0
		if (seen > 1) repeats++
		else unique++
		const top = slots[0][k]
		if (r > 0 && top.cell && top.cell.text === c.text && !top.fromLeft) same0++
	}

	const ne = Math.max(nonEmpty, 1)
	const o = Math.max(origin, 1)
	return {
		nonEmpty: nonEmpty / nCols,
		numFrac: num / ne, nullishFrac: nullish / ne, yearFrac: year / ne, dateFrac: date / ne, symFrac: sym / ne, textFrac: text / ne,
		th: th / o, thead: thead / o, tfoot: tfoot / o, bold: bold / ne, italic: italic / ne, shaded: shaded / o, link: link / ne, refs: refs / ne,
		fromAbove: fromAbove / nCols, fromLeft: fromLeft / nCols, holes: holes / nCols,
		distinctFrac: distinct.size / nCols, maxColSpanFrac: maxColSpan / nCols, spanStarts: spanStarts / o, rowSpanStarts: rowSpanStarts / o,
		firstNonEmptyCol: firstNonEmpty < 0 ? -1 : firstNonEmpty / nCols,
		onlyFirstNonEmpty: nonEmpty === 1 && firstNonEmpty <= 1 ? 1 : 0,
		singleCell: distinct.size === 1 ? 1 : 0,
		meanLen: lenSum / ne, maxLen, longText: longText / ne,
		capsFrac: caps / ne, titleFrac: title / ne, headerWordFrac: hw / ne,
		colonEnd: /:\s*$/.test(firstText) ? 1 : 0,
		totalWord: TOTAL_WORDS.test(firstText) ? 1 : 0,
		noteWord: NOTE_WORDS.test(firstText) ? 1 : 0,
		unitWord: UNIT_WORDS.test(firstText) && firstText.length < 60 ? 1 : 0,
		indentFirst, alignR: alignR / ne, alignC: alignC / ne,
		fontScale: fontScale / o, gapAbove,
		typeMatch: matchN ? match / matchN : -1, typeMismatch: matchN ? mismatch / matchN : -1,
		repeatsInCol: repeats / ne, uniqueInCol: unique / ne, sameAsRow0: r > 0 ? same0 / ne : 0,
		nested: nested ? 1 : 0,
	}
}

function tableContext(a: Analysis, bases: Record<string, number>[]): number[] {
	const { grid, firstNumericRow, rowNumFrac } = a
	const mean = (f: string) => bases.reduce((s, b) => s + b[f], 0) / Math.max(bases.length, 1)
	return [
		grid.nRows, grid.nCols, firstNumericRow,
		rowNumFrac.reduce((s, x) => s + x, 0) / Math.max(grid.nRows, 1),
		bases.some((b) => b.th > 0) ? 1 : 0, bases.some((b) => b.thead > 0) ? 1 : 0,
		mean('bold'), mean('shaded'),
	]
}

function firstTextOf(a: Analysis, r: number): string {
	for (const sl of a.slots[r]) if (sl.origin && sl.type !== 'empty') return sl.cell!.text
	return ''
}

export function rowFeatures(grid: Grid): number[][] {
	const a = analyse(grid)
	const bases = a.slots.map((_, r) => rowBase(a, r))
	const ctx = tableContext(a, bases)
	const neighbour = (r: number) => ROW_NEIGHBOUR.map((f) => (r >= 0 && r < bases.length ? bases[r][f] : -1))
	const relMean = ROW_RELATIVE.map((f) => bases.reduce((s, b) => s + b[f], 0) / Math.max(bases.length, 1))
	const relMax = ROW_RELATIVE.map((f) => bases.reduce((s, b) => Math.max(s, b[f]), -Infinity))
	let allHeaderish = 1
	const vals = a.slots.map((row) => row.map((sl) => (!sl.origin || sl.type === 'empty' ? null : parseNumber(sl.cell!.text) ?? (numeric(sl.type) ? null : 'text'))))
	const owns = a.slots.map((row) => row.filter((sl) => sl.origin && sl.type !== 'empty').map((sl) => sl.cell!))
	const firstLabel = owns.map((cs) => cs.find((c) => parseNumber(c.text) === null)?.text.trim() ?? '')
	const single = owns.map((cs, r) => cs.length === 1 && parseNumber(cs[0].text) === null && /\p{L}/u.test(cs[0].text) && !a.slots[r].some((sl) => sl.fromAbove && sl.type !== 'empty'))
	const fullWidth = owns.map((cs, r) => single[r] && cs[0].col === 0 && cs[0].colSpan >= Math.max(2, grid.nCols - 1))
	const firstContent = owns.findIndex((cs) => cs.length > 0)
	// vertical gap above the row relative to the largest gap among the 3 rows above and below it (PDF; -1 when the grid
	// has no gaps, e.g. HTML): wrapped lines sit closer than the record starts around them, whatever the table's spacing
	const hasGaps = bases.some((b) => b.gapAbove > 0)
	const gapRatio = (r: number) => {
		if (!hasGaps) return -1
		let max = 0
		for (let i = Math.max(1, r - 3); i <= Math.min(bases.length - 1, r + 3); i++) max = Math.max(max, bases[i].gapAbove)
		return max > 0 ? bases[r].gapAbove / max : 1
	}
	const unbalanced = (t: string) => (t.match(/\(/g)?.length ?? 0) > (t.match(/\)/g)?.length ?? 0)
	const contJoin = (r: number) => {
		if (r === 0 || !owns[r].length) return 0
		let n = 0
		for (const c of owns[r]) {
			const above = a.slots[r - 1][c.col]
			if (!above.origin || above.type === 'empty') continue
			const up = above.cell!.text.trim(), t = c.text.trim()
			if (OPEN_END.test(up) || unbalanced(up) || /^\p{Ll}|^\(\p{L}/u.test(t)) n++
		}
		return n / owns[r].length
	}
	return bases.map((b, r) => {
		const prev = r > 0 ? bases[r - 1] : null
		const shapeSame = prev && Math.abs(prev.nonEmpty - b.nonEmpty) < 0.01 && Math.abs(prev.numFrac - b.numFrac) < 0.2 ? 1 : 0
		const out = [
			...ROW_BASE.map((f) => b[f]),
			...neighbour(r - 1),
			...neighbour(r + 1),
			...neighbour(r - 2),
			r, a.grid.nRows - 1 - r, r / Math.max(a.grid.nRows - 1, 1), r - a.firstNumericRow, allHeaderish, shapeSame,
			...ctx,
			...ROW_RELATIVE.map((f, i) => b[f] - relMean[i]),
			...ROW_RELATIVE.map((f, i) => b[f] - relMax[i]),
			...sumAbove(vals, r),
			FIN_SUBTOTAL.test(firstTextOf(a, r)) ? 1 : 0,
			...sumAbove(vals, r, 1),
			blockSum(a.m, r, -1) ? 1 : 0, blockSum(a.m, r, 1) ? 1 : 0, EXPLICIT_TOTAL.test(firstLabel[r]) ? 1 : 0, ELECTION_LINE.test(firstLabel[r]) ? 1 : 0,
			single[r] ? 1 : 0, fullWidth[r] ? 1 : 0, single[r] && narrative(firstLabel[r]) ? 1 : 0,
			fullWidth[r] && (r === firstContent || owns.slice(r + 1, Math.max(a.firstNumericRow, r + 1)).some((cs) => cs.length >= 2)) ? 1 : 0,
			// wrapped PDF lines (continuation rows): starts lower-case, fewer cells than the row above, text-only under a row with numbers
			grid.source === 'pdf' ? 1 : 0,
			/^\p{Ll}/u.test(owns[r][0]?.text.trim() ?? '') ? 1 : 0,
			r > 0 && owns[r].length > 0 && owns[r].length < owns[r - 1].length ? 1 : 0,
			r > 0 && owns[r].length > 0 && vals[r].every((v) => v === null || v === 'text') && vals[r - 1].some((v) => typeof v === 'number') ? 1 : 0,
			// check marks and yes/no cells among the row's own non-empty cells
			owns[r].filter((c) => a.bools.has(c)).length / Math.max(owns[r].length, 1),
			gapRatio(r),
			contJoin(r),
			CAPTION.test(owns[r][0]?.text.trim() ?? '') ? 1 : 0,
		]
		if (b.numFrac >= 0.5 && b.th < 0.5) allHeaderish = 0
		return out
	})
}

const COL_BASE = [
	'nonEmpty', 'numFrac', 'nullishFrac', 'yearFrac', 'symFrac', 'textFrac', 'th', 'bold', 'link', 'alignR',
	'meanLen', 'uniqueFrac', 'fromLeft', 'fromAbove', 'k', 'kFromEnd', 'kFrac', 'firstTextCol', 'indentMax', 'shaded',
] as const

export const COL_FEATURES: string[] = [
	...COL_BASE,
	...['nonEmpty', 'numFrac', 'symFrac', 'textFrac'].map((f) => `left_${f}`),
	...['nonEmpty', 'numFrac', 'symFrac', 'textFrac'].map((f) => `right_${f}`),
	...TABLE_CONTEXT,
	'ruleStub', 'liveIdx', 'rowSpanFrac', 'emptyAll',
	'isPdf',
	'boolFrac',
]

export function colFeatures(grid: Grid): number[][] {
	const a = analyse(grid)
	const bases = a.slots.map((_, r) => rowBase(a, r))
	const ctx = tableContext(a, bases)
	const start = Math.min(a.firstNumericRow, Math.floor(grid.nRows * 0.3))
	const cols = Array.from({ length: grid.nCols }, (_, k) => {
		let n = 0, ne = 0, num = 0, nullish = 0, year = 0, sym = 0, text = 0, th = 0, bold = 0, link = 0, alignR = 0
		let len = 0, fromLeft = 0, fromAbove = 0, indentMax = 0, shaded = 0
		const texts = new Set<string>()
		for (let r = start; r < grid.nRows; r++) {
			const s = a.slots[r][k]
			n++
			if (s.fromLeft) { fromLeft++; continue }
			if (s.fromAbove) { fromAbove++; continue }
			if (!s.cell || s.type === 'empty') continue
			const st = s.cell.style
			ne++
			texts.add(s.cell.text)
			len += s.cell.text.length
			if (st.th) th++
			if (st.bold) bold++
			if (st.link) link++
			if (st.align === 'r') alignR++
			if (st.shaded) shaded++
			indentMax = Math.max(indentMax, st.indent)
			if (s.type === 'num') num++
			else if (s.type === 'nullish') nullish++
			else if (s.type === 'year' || s.type === 'date') year++
			else if (s.type === 'sym') sym++
			else text++
		}
		const d = Math.max(ne, 1)
		return {
			nonEmpty: ne / Math.max(n, 1), numFrac: num / d, nullishFrac: nullish / d, yearFrac: year / d, symFrac: sym / d, textFrac: text / d,
			th: th / d, bold: bold / d, link: link / d, alignR: alignR / d, meanLen: len / d, uniqueFrac: texts.size / d,
			fromLeft: fromLeft / Math.max(n, 1), fromAbove: fromAbove / Math.max(n, 1),
			k, kFromEnd: grid.nCols - 1 - k, kFrac: k / Math.max(grid.nCols - 1, 1), firstTextCol: 0, indentMax, shaded: shaded / d,
		}
	})
	const firstText = cols.findIndex((c) => c.nonEmpty > 0.3 && c.textFrac > 0.5)
	if (firstText >= 0) cols[firstText].firstTextCol = 1
	const side = (k: number) => (k >= 0 && k < cols.length ? [cols[k].nonEmpty, cols[k].numFrac, cols[k].symFrac, cols[k].textFrac] : [-1, -1, -1, -1])
	const body = Array.from({ length: grid.nRows - start }, (_, i) => start + i)
	const stub = stubColumns(a.m, body, grid.nCols)
	const hasText = cols.map((_, k) => body.some((r) => !!a.m[r][k]?.text.trim()))
	let live = 0
	const liveIdx = hasText.map((h) => (h ? live++ : -1))
	const rowSpanFrac = cols.map((_, k) => {
		const own = body.map((r) => a.slots[r][k]).filter((sl) => sl.origin && sl.type !== 'empty')
		return own.filter((sl) => sl.cell!.rowSpan > 1).length / Math.max(own.length, 1)
	})
	// check marks and yes/no cells among the column's own non-empty body cells
	const boolFrac = cols.map((_, k) => {
		const own = body.map((r) => a.slots[r][k]).filter((sl) => sl.origin && sl.type !== 'empty')
		return own.filter((sl) => a.bools.has(sl.cell!)).length / Math.max(own.length, 1)
	})
	return cols.map((c, k) => [...COL_BASE.map((f) => c[f]), ...side(k - 1), ...side(k + 1), ...ctx, stub.has(k) ? 1 : 0, liveIdx[k], rowSpanFrac[k], hasText[k] ? 0 : 1, grid.source === 'pdf' ? 1 : 0, boolFrac[k]])
}

export const TABLE_FEATURES: string[] = [
	't_rows', 't_cols', 't_cells', 't_depth', 't_nested', 't_caption', 't_thAny', 't_theadAny',
	't_numFrac', 't_textFrac', 't_emptyFrac', 't_linkFrac', 't_longTextFrac', 't_meanLen', 't_boldFrac', 't_shadedFrac',
	't_rowsNumeric', 't_firstNumericRow', 't_col0TextFrac', 't_col0Unique', 't_col0Bold', 't_col0Th', 't_row0Th', 't_row0Bold',
	't_classData', 't_classLayout', 't_border', 't_rolePresentation', 't_spanFrac', 't_twoCols', 't_singleRowCells',
	't_pageCol', 't_tocWords', 't_calendar',
	't_pdf',
]

export function tableFeatures(grid: Grid): number[] {
	const a = analyse(grid)
	const all = grid.cells
	const ne = all.filter((c) => c.text)
	const d = Math.max(ne.length, 1)
	const count = (f: (c: Cell) => boolean, xs: Cell[] = ne) => xs.filter(f).length
	const col0 = all.filter((c) => c.col === 0 && c.text)
	const row0 = all.filter((c) => c.row === 0)
	const cls = `${grid.attrs.class ?? ''} ${grid.attrs.id ?? ''}`.toLowerCase()
	return [
		grid.nRows, grid.nCols, all.length, grid.depth, all.some((c) => c.nested) ? 1 : 0, grid.caption ? 1 : 0,
		all.some((c) => c.style.th) ? 1 : 0, all.some((c) => c.style.inThead) ? 1 : 0,
		count((c) => numeric(cellType(c.text))) / d, count((c) => legacyType(c.text) === 'text') / d,
		1 - ne.length / Math.max(all.length, 1), count((c) => c.style.link) / d, count((c) => c.text.length > 120) / d,
		ne.reduce((s, c) => s + c.text.length, 0) / d, count((c) => c.style.bold) / d, count((c) => c.style.shaded, all) / Math.max(all.length, 1),
		a.rowNumFrac.filter((f) => f >= 0.5).length / Math.max(grid.nRows, 1), a.firstNumericRow / Math.max(grid.nRows, 1),
		count((c) => legacyType(c.text) === 'text', col0) / Math.max(col0.length, 1), new Set(col0.map((c) => c.text)).size / Math.max(col0.length, 1),
		count((c) => c.style.bold, col0) / Math.max(col0.length, 1), count((c) => c.style.th, col0) / Math.max(col0.length, 1),
		count((c) => c.style.th, row0) / Math.max(row0.length, 1), count((c) => c.style.bold, row0) / Math.max(row0.length, 1),
		/\b(wikitable|sortable|data|table-striped|table-bordered|stats?|results?|financ|pric|spec|compar|schedule|grid)\b/.test(cls) ? 1 : 0,
		/\b(layout|nav|menu|footer|header|container|wrapper|form|toolbar|infobox|navbox|sidebar|vertical-navbox|mbox|ambox)\b/.test(cls) ? 1 : 0,
		grid.attrs.border && grid.attrs.border !== '0' ? 1 : 0, /presentation|none/.test(grid.attrs.role ?? '') ? 1 : 0,
		count((c) => c.colSpan > 1 || c.rowSpan > 1, all) / Math.max(all.length, 1), grid.nCols === 2 ? 1 : 0,
		count((c) => c.colSpan >= grid.nCols, all) / Math.max(grid.nRows, 1),
		...layoutHints(a, cls),
		grid.source === 'pdf' ? 1 : 0,
	]
}

// Tables of contents (a last column of non-decreasing page numbers, "Item 1A." / "Part II" / "Note 3" labels) and
// calendar widgets (day numbers running 1, 2, 3 ... along the rows) are layout even though they look numeric.
function layoutHints(a: Analysis, cls: string): number[] {
	const { grid, slots } = a
	let pages: number[] = []
	for (let k = grid.nCols - 1; k >= 0 && !pages.length; k--) {
		const col: number[] = []
		let ne = 0
		for (let r = 0; r < grid.nRows; r++) {
			const s = slots[r][k]
			if (!s.origin || s.type === 'empty') continue
			ne++
			if (/^\d{1,3}$/.test(s.cell!.text.trim())) col.push(Number(s.cell!.text.trim()))
		}
		if (ne >= 3) pages = col.length >= 0.7 * ne ? col : [-1]
	}
	const pageCol = pages.length >= 3 && pages.every((v, i) => i === 0 || v >= pages[i - 1]) ? 1 : 0
	let toc = 0, rowsWithText = 0
	for (let r = 0; r < grid.nRows; r++) {
		const first = slots[r].find((s) => s.origin && s.type !== 'empty')
		if (!first) continue
		rowsWithText++
		if (/^(?:item|part|note|chapter|section|article|schedule|exhibit)\s+[\divxlc]+[a-z]?\b|^\d{1,2}[a-z]?\.$/i.test(first.cell!.text.trim())) toc++
	}
	let steps = 0, nums = 0
	for (let r = 0; r < grid.nRows; r++)
		for (let k = 1; k < grid.nCols; k++) {
			const p = slots[r][k - 1], c = slots[r][k]
			if (!c.origin || !/^\d{1,2}$/.test(c.cell?.text.trim() ?? '')) continue
			nums++
			if (p.origin && Number(c.cell!.text) === Number(p.cell?.text) + 1) steps++
		}
	const calendar = /calendar|datepicker|\bcal\b/.test(cls) ? 1 : nums >= 14 && steps >= 0.6 * nums ? 0.5 : 0
	return [pageCol, rowsWithText ? toc / rowsWithText : 0, calendar]
}
