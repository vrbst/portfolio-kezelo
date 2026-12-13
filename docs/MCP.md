# Csak olvasó MCP-szerver (célok + Államkincstár)

A portfólió a saját, **csak olvasó** stdio MCP-szerverét adja (`scripts/mcp/server.ts`). Az eszközei a Claude Code-ban és az asztali appban
közvetlenül is használhatók, a közös `mcp-hub`-on át pedig a claude.ai-ra és a telefonra is eljutnak (`portfolio_<eszköz>` néven).
HTTP, OAuth, tunnel itt nincs: az a hub dolga. Adatkör és tiltások: a `CLAUDE.md` „MCP” szakasza.

## Eszközök (mind `readOnlyHint: true`)
| Eszköz | Mit ad |
|---|---|
| `goals` | az aktív megtakarítási célok: név, célösszeg, határidő, hátralévő nap, jelenlegi érték, várható érték a határidőn, hiány, haladás (0–100 %); a hozzárendelt eszközök (név, típus), „minden szabad kupon”, beszámított kupon, félretett és lejáratból álló készpénz; `thisMonth` (e havi keret, félretéve, hátravan, újrabefektetendő kupon, teljesült-e) és `nextMonthsMonthlyHuf` (a következő hónapok havi összege) |
| `dca_goals` | a rögzített, periodikus célok (`computeGoalProgress`): időszak, cél, befektetett, hátralévő, teljesült-e, e havi rész |
| `treasury_holdings` | az Államkincstár-pozíciók: sorozat, típus, névérték, első/utolsó vétel napja, lejárat, kamat, kamatfizetés gyakorisága, következő kamatfizetés, befektetett, érték, ma visszaváltva, nem realizált nyereség |
| `treasury_summary` | típusonkénti összesítés + a kamatfizetések és lejáratok havi ütemezése (`months`: 1–24, alap 12) |

Minden pénzösszeg egész forint szám, mellette `…Text` mező (`Intl.NumberFormat("hu-HU")`). A napok helyi (Europe/Budapest) naptári napok.
A szövegek (cél- és terméknév) tisztítottak és legfeljebb 80 karakteresek. Zárt célok nincsenek benne.

## Adatforrás
A bot betöltője: a privát szinkron-repó `data.json`-ja (`loadSnapshot`, `SYNC_REPO`/`SYNC_PATH`, a token a `.notify/.env`-ből, ennek hiányában
`gh auth token`), a nyilvános `prices.json` / `history.json` / `bond-rates.json`, és a `buildContext`. Az eredmény 5 percig gyorsítótárban van.
Nincs élő árfolyam (Yahoo), PocketPilot-pénzáramlás és Lightyear-feed, és semmi nem íródik (a tervezési beállítások csak memóriában élnek).
Következmény: a Lightyear-összekötésre átállt számlák connectoros tételei nincsenek benne a célok számításában (a cél-értékek ezért
eltérhetnek az appétól, ha egy cél ilyen számla papírjait érinti).

## Használat
- Közvetlenül (Claude Code), bármelyik mappából:
  `claude mcp add portfolio --scope user -- node --import file:///<portfolio-mappa>/node_modules/tsx/dist/loader.mjs <portfolio-mappa>\scripts\mcp\server.ts`
  (a portfolio mappájából futtatva elég: `node --import tsx scripts/mcp/server.ts`; a `tsx` a projekt függősége, `npm ci` kell hozzá).
- A hubra az `mcp.app.json` köti be (`"args": ["--import", "tsx", "scripts/mcp/server.ts"]`, `cwd: "."`): a `mcp-hub/mcp-hub.config.json`-ban
  egy `{ "id": "portfolio", "path": "../portfolio" }` sor kell hozzá. Ellenőrzés a hub mappájából: `node src\cli.ts check`.
- `node --import tsx` egyetlen folyamat (a tsx CLI külön gyereket indítana, amit a hub leállításkor nem ölne ki).
- Tesztekhez: `PORTFOLIO_MCP_SNAPSHOT_FILE` egy helyi pillanatkép-fájlra mutat (GitHub helyett). Éles használatban nem állítjuk.

## Tesztek
`scripts/mcp/mcp.test.ts`: eszközök a kitalált portfólión, tiltott kulcsok és értékek (számlaszám, azonosítók, Lightyear…), szövegtisztítás,
hibás bemenet (tool-hiba), protokoll, és egy gyerekfolyamatos stdio-teszt (minden stdout-sor érvényes JSON-RPC, az első `tools/list` < 5 mp).
