# Portfólió-kezelő – szabályok a munkához

## Mielőtt késznek mondasz egy változást
- `npm run lint && npm test && npx tsc -b` legyen zöld. UI-változásnál:
  `npm run test:e2e` is (előtte build; sandboxban `PW_CHROMIUM_PATH`-szal).
- A deploy (`.github/workflows/deploy.yml`) ugyanezt futtatja a
  `checks.yml`-en át — piros teszttel nincs deploy.

## Hibajavítás
- Minden hibajavításhoz tartozzon teszt, ami a javítás ELŐTT elbukik
  (ellenőrizd: vedd vissza a javítást, és nézd meg, hogy piros).
- Ha a hiba egy egész hibacsaládot jelent (pl. dátum, kerekítés, dupla
  számolás), fontold meg a szabályteszt (`scripts/notify/invariants.test.ts`,
  `src/lib/properties.test.ts`) bővítését is, ne csak az egy esetet.

## Dátumok (a leggyakoribb hibaforrás)
- A tárolt tranzakció-dátum egy HELYI időpont ISO-alakja; a kincstári tételek
  helyi éjfélként (Budapesten UTC-ben az előző nap!).
- Soha: `toISOString().slice(0, 10)`, `t.date.slice(0, 10)` — az ESLint tiltja.
  Helyette `src/lib/day.ts`: `txDay`, `toLocalDay`, `todayLocal`, `addDaysIso`,
  `utcDay` (csak ha az érték eleve UTC).
- A tesztek alapból Europe/Budapest időzónában futnak; a CI UTC-ben és
  New Yorkban is. Tesztadatot helyi időből építs (`new Date(y, m-1, d)`).

## Számok változása
- A `scripts/notify/pipeline.test.ts` a teljes számítási lánc eredményét
  rögzíti (`__snapshots__/*.txt`). Ha egy szám szándékosan változik: nézd át a
  diffet, `npm run test:update`, és a commit üzenetében írd le, mi és miért
  változott. Nem szándékos diff = hiba.

## Előrejelzés
- Egyetlen számítás van: `projectFromSettings` (`src/lib/forecast.ts`), mindig **mai forintban**, a célpályát követve (`forecastPlan.ts`: a lejáró kötvény a
  kötvény-csoportba megy, nem részvénybe). Az oldal, a bot és az AI-kontextus is ezt hívja; második módot vagy külön nominális nézetet ne vezess be.
- Az akkori (nominális) forint csak kiegészítő sor a mai forintos szám mellett (a tulajdonos kérése, 2026-12-29), ugyanabból az eredményből szorozva: `inflationFactor`. Az Előrejelzés grafikonján és a Horizont Pálya nézetén vékony szaggatott vonal (a célvonal és a sáv mai pénzben van, ezért ezekhez nem mérhető).
- A kuponos kötvény kamata naponta gyűlik az értékében, és a kupon napján kikerül belőle (`BondLeg.accrued`): a mai értékben már benne van a folyó kupon felhalmozott része,
  ezért a kupon nem teljes egészében új pénz. A hónap pontja a hónap utolsó napjának felhalmozott kamatával számol.
- A `savingGrowth` az infláció FELETTI emelés. A véletlen sorozat futásonként van magozva, így az eredmény nem függ a horizonttól.

## Adatvédelmi mód
- Minden személyes Ft/EUR összeg `.amt` (vagy `<Amt>`), minden célnév `.priv`
  (vagy `<PrivateText>`); generált mondatban `<PrivateText text=… amounts />`.
- Nyilvános adat (piaci árfolyam, fix minta) `data-privacy="public"`.
- Az e2e teszt minden oldalon ellenőrzi, hogy semmi személyes nem olvasható.

## Tesztadat
- Csak a kitalált portfólió (`src/test/fixture.ts`) — valódi adatot (CSV,
  XLS, szinkron-mentés) soha ne tegyél a repóba.

## Az asszisztens-nézet (HTML-popup az asszisztens hubjában)
- A nézetet a `scripts/notify/assistantView.ts` állítja elő (`portfolioViewHtml(ctx, appUrl)`: ugyanaz a `Context`, mint a Telegram-riportoké),
  a `tg-app.ts` `assistant_view` parancsa adja `{ view: { html, title } }` alakban. A leíró az `asszisztens.app.json` (`reads`, `view`, `actions`);
  a parancs szándékosan nincs a `tg-hub.app.json`-ban, Telegramon nem érhető el.
- **A szerződés** (mi engedélyezett, stílusváltozók, `data-act` / `data-open` / `data-refresh`): `..\asszisztens\docs\app-view.md`. Röviden: csak HTML +
  CSS + inline SVG; nincs `<script>`, eseménykezelő, külső kép / betűtípus / URL, `<iframe>`, `<form>`. A védelmet az asszisztens CSP-je kényszeríti ki,
  de a nézet maga is tartsa be (a teszt ellenőrzi). Grafikon = szerveroldalon rajzolt SVG.
- Minden szöveg, ami adatból jön (papírnevek, célnevek, címek), `esc()`-en át kerül a HTML-be.
- A gombok a leíró `actions` listájából valók: a `data-act` értéke egy létező művelet azonosítója (a külső hatásúhoz az asszisztens megerősítést kér).
  Új művelethez előbb az `asszisztens.app.json`, aztán a parancs a kezelőben, és a teszt (`assistantView.test.ts`) összeveti a kettőt.
- A nézet gyorsítótárazott (`freshFor`, `refreshOn: ["tick"]`): az első megnyitás egy teljes kontextus-betöltés (~4–5 mp).
- Változtatás után: `npm run lint && npm test && npx tsc -b`; a nézetet az asszisztens popupjában (P) kell megnézni, a UI-szervert nem kell újraindítani
  (a nézetet kérésenként kapja), csak ha a leíró (`asszisztens.app.json`) változott.

## Az AI-oldal „Új elemzés” gombja (helyi híd)
- A gomb nem az Anthropic API-t hívja, hanem az előfizetést, a my-claude-hubon át. A hub a böngészős `Origin`-t elutasítja (403), ezért közvetítő kell:
  `npm run ai-bridge` (`scripts/notify/analysis/bridge.ts`) egy **csak `127.0.0.1:47811`-en** hallgató szerver, ami az éjszakai elemzés jobját
  (`analysisNow` a `tg-app.ts`-ben, `interactive` prioritással) futtatja, és az eredményt a szinkron-repóba is feltölti. Telegram-üzenet nincs.
- „Csak ezen a gépen”: a gomb csak akkor látszik, ha az app eléri a hidat (`src/lib/aiBridge.ts`, `/health` próba). Más eszközről a híd nem érhető el.
- Védelem: `Host` és `Origin` ellenőrzés (az app címe `APP_URL`-ből + a vite 5173/4173 portjai), a `POST` egyedi fejlécet kér (mindig preflight),
  egyszerre egy elemzés (409 `busy`).
- Automatikus indítás: `npm run ai-bridge:install` (Windows ütemezett feladat `portfolio-ai-bridge`, bejelentkezéskor indul, hiba után újraindul, napló: `logs/ai-bridge.log`;
  `-- -Status` / `-- -Remove`). A végleges mappából telepítsd, ne worktree-ből. Ez folyamatos szerver, nem job, ezért nem a schedulerben van.
- Az app AI-chatje is a hídon át megy (`POST /chat`, ugyanaz a fejléc- és Origin-védelem; egyszerre egy kérdés, 409 `busy`): a böngésző küldi a kérdést, az eddigi
  köröket és a beszélgetés indulásakor befagyasztott pillanatképet (`buildFullAiContext`), a híd `askChat`-tal (`scripts/notify/chat/job.ts`) kérdezi a hubot (Opus, webes keresés).
  Az előzmény a böngészőben él (`src/lib/aiChat.ts`, `pf-ai-hub-chat`), külön a Telegramétól. A chat csak akkor jelenik meg, ha a `/health` `chat: true`-t jelez
  (egy régi, még futó híd-folyamat nem tud chatelni: `ai-bridge` újraindítás kell). Más gépen a chat nincs a felületen. A régi, API-kulcsos chat kikerült.
- Az árfolyam-kilátás (böngészős, `src/lib/ai.ts`) továbbra is a saját API-kulccsal megy (böngészős kivétel, lásd a közös CONVENTIONS).
- Chrome a nyilvános oldalról (GitHub Pages) a loopbackre először engedélyt kérhet („helyi hálózat elérése”): egyszer engedélyezni kell.

## Pénzáramlás a PocketPilotból
- A `pocketpilot-cashflow` job (`scripts/notify/cashflow/`, 09:15, 13:15, 17:15, 21:15, a banki frissítések után) a fizetésnapi hónapokat (a folyó hónapot
  részlegesen) a szinkron-repó `cashflow/pocketpilot.json` fájljába írja, ha változott. Telegram-üzenet csak akkor megy, amikor először lát lezárt hónapot;
  2 napnál régebbi banki adatnál a futás hibás. A naptárat (fizetésnap) a PocketPilot dönti el.
- Az adat a PocketPilot csak olvasó `cli.ts cashflow-export` parancsából jön (`POCKETPILOT_ROOT`, ennek hiányában `..\pocketpilot`): 1. profil,
  **fizetésnapi** hónapok, tételenként nap, kategória, összeg, számla; a függő banki tételek is, megjelölve (nem húzhatók ki,
  kivonat-teendő csak könyvelt tételből lesz, mert a függő azonosítója könyveléskor megváltozik). Partner és közlemény soha. `POCKETPILOT_EXCLUDE` (alap: `szep-huf`) a kimaradó számlák,
  `POCKETPILOT_FROM` (`YYYY-MM`) az első átvett hónap; a korábbiak az appban változatlanok (1Money-import). Mindhárom a `.notify/.env`-ben.
- **Kivonat-teendő** (`src/lib/brokerFlows.ts`): a PocketPilot jelöli a Lightyear / Államkincstár banki tételeit (a partner nevét nem adja át, csak a brókert).
  Amíg egy feltöltött tranzakció nem fedi le (azonos bróker, pénznem, irány, összeg — kártyás befizetés díjjal együtt —, legfeljebb 5 nap), az appban és a
  botban teendő; a kivonat importjától magától teljesül. A tételek eszközönként a `pf-broker-flows` kulcsban vannak, nem szinkronizált pref.
- A tételek tudatosan a privát szinkron-repóba is bekerülnek (a tulajdonos döntése, 2026-11-28; a PocketPilot „csak PC és telefon” szabályának kivétele).
- Az app (`useRemoteCashflow`) és a bot (`data.ts`) ugyanazzal a tiszta függvénnyel veszi be (`src/lib/cashflowRemote.ts` `planRemoteCashflow`):
  az újabb 1Money-import hónapja megmarad, a régi kihúzások az azonos hónapú, irányú, kategóriájú és összegű tételre kerülnek át.
- **Kézi hónapkezdő nap** (`src/lib/monthStarts.ts`, 2026-12-23): a PocketPilotban beállított kezdőnapok a fájl `monthStarts` mezőjében jönnek. A célok, a Havi terv,
  a maradék, a Naptár és a bot hónapja (`effectiveMonth`, `paydayOf`) ezt használja, ennek hiányában az utolsó munkanapot. Eszközönként a `pf-month-starts` kulcsban, nem szinkronizált pref.
- **Hónap végi maradék magától** (2026-12-23, a tulajdonos kérése): a fájl hónapjai a megtakarítások nettó havi forintösszegét is hozzák (`saved`, tétel nélkül). Lezárt hónapnál a
  bankszámlák együttes záró egyenlege az új fizetés nélkül (`free`, egyetlen forintösszeg, csak az utolsó lezárt hónapnál, a zárás óta félretett összeg levonva; ennek hiányában bevétel − kiadás − félretett; `leftoverOffer`) kitölti a „Maradt pénz a hónapból?” mezőt (átírható), a bot kérdésében is ott van, és az appban teendő jelzi (`leftoverAlerts`),
  amíg az elosztást nem rögzíted vagy el nem veted; a lezárt hónapról a fizetésnap után még 7 napig lehet dönteni. 1000 Ft alatt nincs teendő.
- Fizetésnapi hónapnak saját vége van (`CashflowMonth.end`): a lezártságot az `isComplete` dönti el, ne a naptári `monthEnd`.
- A `data.json`-t a job nem írja (versenyhelyzet lenne a böngészővel).

## Lightyear-adatok a connectorból
- A `lightyear-sync` job (`scripts/notify/lightyear/`, 08, 11, 14, 17, 20, 23 óra) a Lightyear MCP-connectorból a számlák készpénzét, pozícióit (csak darabszám) és
  tevékenységeit (rendelések díjakkal, átváltások, befizetések, belső átutalások) a szinkron-repó `broker/lightyear.json` fájljába írja, ha változott. Üzenetet csak tartós eltérésnél küld (lásd Egyeztetés).
  A `data.json`-t nem írja (az a böngészőé). Az app adatait csak a bekapcsolt számláknál érinti (lásd lent).
- A hívás a hub **`portfolio-lightyear`** appján megy (külön kulcs: `MY_CLAUDE_HUB_LIGHTYEAR_KEY`; Haiku, `tools: []`, csak a connector olvasó eszközei; az író eszközök
  és a Claude Docs a hub-profil tiltólistáján). A connector-t a hub a felhasználó bejelentkezéséből tölti be.
- **A számokat nem a modell szövege adja, hanem a stream `tool_result`-ja** (`collect.ts`): a modell csak meghívja az eszközöket. A letöltés hiányos, ha hiányzik egy számla
  egyenlege, a tevékenység-lista nem a kért `from`–`to` ablakot kapta, típusra szűrt, vagy nincs végiglapozva: ez hiba, a futás megáll (a következő pótolja), részleges fájl nem készül.
- Egy futás az utolsó 21 napot kéri; az első, a heti (7 naponta) és az új számlát találó futás mindent a `LIGHTYEAR_SINCE` (alap 2026-01-01) naptól. A tevékenységeket kulcs szerint
  fésüli össze (`src/lib/lightyearRemote.ts` `mergeActivities`): az állapot és az összeg nincs a kulcsban, így a függőből teljesült tétel felülírja az eltárolt változatot.
- A fájl nem tartalmaz árat vagy értéket (azok percenként változnának): csak akkor íródik, ha valami történt. Sérült vagy újabb verziójú fájlt nem ír felül, a futás hibás.
- A fájl az egyenlegtörténetet is tartalmazza (`history`: számlánként `[nap, érték]`, a Lightyear zárónapi értéke). Egy futás legfeljebb 60 napot kér (30 napos ablakokban),
  tehát az első futások visszafelé töltik ki; utána naponta egy nap. Ez best-effort: a hibás ablak nem buktatja a futást.
- **Frissítés kézzel** (2026-12-23): az Importálás oldal „Frissítés most” gombja (a helyi hídon át, `POST /lightyear`; csak ahol a `/health` `lightyear: true`) és a bot `/lightyear` parancsa
  ugyanazt a `lightyear-sync` jobot indítja az ütemezőben, tehát két futás nem fedheti át egymást (`scripts/notify/lightyear/manual.ts`). A job a `.notify/lightyear-outcome.json`-ba írja a végét (erre vár a híd;
  egy már futó jobot kivár és újat indít, mert az a vásárlás előtt kérdezhetett), a `/lightyear` kérését (`lightyear-request.json`) az utána induló futás válaszolja meg (ha épp fut egy korábbi, a parancs 30 mp-ig vár, utána a `tick` indítja az újat). Az eltérés csak egy óra elteltével számít újabb ellenőrzésnek.
- **Átállás (CSV helyett): kivágás + hozzáadás, NEM csere.** A szinkron nem ismer tranzakció-tombstone-t, és a helyi példány nyer az egyesítésben, ezért a már meglévő tételeket
  nem írjuk át és nem töröljük (egy másik eszköz visszahozná). Az `Account.lightyearId` + `lightyearFrom` (határidő) bekapcsolása után a határ utáni tevékenységek jönnek az API-ból
  (`src/lib/lightyearMap.ts` `planFeed`, determinisztikus id-kkel, így az app, a bot és minden eszköz ugyanazt építi). A bekapcsolást az Import oldali panel (`LightyearPanel`)
  csak zöld ellenőrzéssel engedi (`verifyAccount`: darabszám, készpénz, hézag nélküli párosítás), mentés-letöltés után. Átállt számlára a CSV-import kimarad (`excludeSwitched`).
- Az app (`useLightyearFeed`, 10 perc) és a bot (`data.ts` `applyLightyearFeed`, 30 perces gyorsítótár) ugyanazzal a `planFeed`-del veszi be.
- **Egyeztetés**: a job feltöltés után összeveti a papírok darabszámát és a készpénzt (`reconcile.ts`); Telegram-üzenet csak ha az azonos eltérés két egymást követő futásban is megvan, naponta legfeljebb egy.
- **Új számla** (pl. a következő TBSZ): a connector csak a megadott engedélyű számlákat látja, a hiányzó engedélyt nem lehet lekérdezni. Ha a `listAccounts`-ban olyan számla jelenik meg,
  amelyhez az appban nincs párja (`unmappedAccounts`), az app megnyitáskor létrehozza (`createNewAccounts`: id `ly-<connector-id>`, a névből TBSZ-gyűjtőév, kezdettől bekapcsolva),
  a bot egyszer jelez Telegramon, januárban egyszeri emlékeztető megy az engedélyről (`tbszReminder`). A kézzel törölt számla nem épül újra. Az így létrejött számlához CSV-t ne importálj
  (a CSV-s számla más id-t kapna, a tételek duplázódnának); a fennmaradó eltérést az egyeztetés jelzi.
- **A Lightyear- és az 1Money-CSV importja ki van kapcsolva** (`src/lib/parsers/index.ts` `DISABLED_IMPORTS`; 2026-12-07): az Importálás oldal hibával visszautasítja (az Államkincstár XLS marad). A parserek kódja megvan
  (a tesztek és egy későbbi visszakapcsolás miatt): visszakapcsolás = a `DISABLED_IMPORTS` megfelelő értéke `false`. A Lightyear adatai a connectorból jönnek, a pénzáramlás a PocketPilotból.
- **Díj-kimutatás**: `src/lib/fees.ts` + a panel „Díjak” kártyája (évente, típusonként, a nap árfolyamán Ft-ban); a bot havi zárásában is egy sor (`lightyearFeeLines`, a `Context.lightyearFees`-ből).
- **Napi érték összevetése**: a panel a számla app-beli értékgörbéjét (`buildValueSeries([számla])`) veti össze a Lightyear zárónapi értékeivel (`lightyearHistory.ts`, 1% tűrés, csak a közös napok); vonaldiagramon (app vs. Lightyear, az eltérő napok pontozva) és listán mutatja, nem pótol semmit.
  Alapból összecsukva; figyelmeztetés csak akkor van, ha az utolsó legalább 5 közös nap mind eltér (`LASTING_DAYS`): a néhány napos eltérés záróár-időzítés.

## Telegram-beszélgetés a portfólióról (szabad szöveg)
- Minden nem-parancs üzenet (`tg-hub.app.json` `freeText: true`) kérdés az AI-nak, a my-claude-hubon át (Opus, csak WebSearch; modell: `CHAT_MODEL`).
  WebFetch szándékosan nincs: a promptban a teljes portfólió ott van, és egy weboldalba rejtett utasítás egy webcímbe írva kivihetné. A hírek, a „miért” és az esemény-követés két hívás (`news/research.ts`, a felhasználó döntése, 2026-12-24): az első nyithat weboldalt, de csak a tartott eszközök nevét kapja (súly, összeg, darabszám, profil nélkül); a második látja a súlyokat és a profilt, de eszköze nincs, és csak az első által talált linkeket adhatja meg. Az első lépést Vox (`..\vox`) futtatja, ha elérhető, és ő kézbesíti a kész hírt az asszisztens botján (`scripts/notify/vox.ts`, 2026-12-26; tartalék: saját keresés, saját bot). Voxnak kulcs és token nem megy át, a portfóliót látó lépés itt marad. Teszt: `chat/tools.test.ts` (`VOX_ROOT`-tal kizárva a valódi keresés), `vox.test.ts`.
  Kivétel: a `/maradek` utáni várt összeg (`expectText`). `/uj` új beszélgetést kezd.
- A válasz percekig tart, a kezelő 60 s-os, ezért a kezelő csak eltárolja a kérdést (`.notify/chat.json`, külön fájl, nem a `state.json`: a tick felülírná),
  elindítja a `chat` jobot (`runJob`) és nyugtáz; a job küldi a választ. Kódja: `scripts/notify/chat/` (`store`, `prompt`, `job`).
- A hubnak nincs session-je: minden körben a teljes pillanatkép (`analysisContext`) + az utolsó ≤20 üzenet megy a promptba. 60 perc csend után új beszélgetés.
- A `chat` jobnak az ütemező miatt kell `every`; a 10 perces futás csak pótlás (nincs függő kérdés → üres). A függő kérdés 25 percig él.
- Hibánál a felhasználó a hub `error.code`-ja szerinti üzenetet kapja (kvóta → mikor nullázódik), a függő kérdés mindig törlődik.
- Éles használathoz: `tg-hub restart` és `scheduler restart` (a leírók változtak); a chat kódjának változása után a `portfolio-ai-bridge` feladat újraindítása is (a híd induláskor tölti be a kódot).

## MCP: célok és Államkincstár a Claude-nak (csak olvasó)
- **Tudatos kivétel (a tulajdonos döntése, 2026-12-08):** a `mcp.app.json` / `scripts/mcp/server.ts` csak olvasó MCP-szervere modellnek ad ki adatot. A közös `mcp-hub`-on át a claude.ai-ra és a telefonra is eljut.
  Adatkör, **csak ennyi**: a megtakarítási célok (`goals`; 2026-12-13 óta a hozzárendelt eszközök neve és típusa, a félretett és lejáratból álló készpénz összege, a beszámított kuponok és az e havi állapot is), a rögzített célok (`dca_goals`), az Államkincstár-pozíciók és ütemezésük (`treasury_holdings`, `treasury_summary`). Csak olvasás; részletek: `docs/MCP.md`.
- **Soha nem mehet ki:** számlaszám (`externalRef`), számlanév, számla- és tranzakcióazonosító, `raw` / `reference`, tartalék-jegyzet (`reserves[].note`), `couponIds`, a Lightyear / bróker tételei, a PocketPilotból jövő pénzáramlás, bármilyen token. A visszapótlás (`refill`) sincs benne.
- Az eszközök mezőnként építik a kimenetet (nincs app-objektum szétterítve), a szövegek tisztítottak és ≤ 80 karakteresek; a `scripts/mcp/mcp.test.ts` tiltott kulcs- és értéklistával ellenőrzi. Új mező csak ennek a szakasznak a frissítésével és tesztelt kivétellel kerülhet be.
- Az adatot a bot betöltője adja (`loadSnapshot` + nyilvános ár-/kötvényfájlok + `buildContext`), 5 perces memóriabeli gyorsítótárral; nem ír semmit, nem hív hubot, Yahoo-t, PocketPilotot vagy Lightyear-feedet.
- Indítás: `node --import tsx scripts/mcp/server.ts` (egyetlen folyamat; a tsx CLI külön gyereket indítana, amit a hub nem ölne ki). Nincs HTTP / OAuth / tunnel: az a hub dolga.

## Horizont: kísérleti második felület (`#/horizont`)
- Külön felület ugyanazon az adaton (`src/horizont/`), saját lusta csomagban; az eredeti felületről szándékosan nem mutat rá link. Négy időlépték
  (Ma, Hónap, Év, Pálya), mindegyik egy kérdésre válaszol. Csak olvas: szerkeszteni a klasszikus oldalakon lehet, oda linkel.
- Saját számítása nincs: a közös horgokat és a `projectFromSettings`-et hívja (e2e teszt veti össze az Előrejelzés oldallal). A háttérmunka
  (betöltés, szinkron, árfrissítés, teendő-előzmény) közös: `src/lib/useAppRuntime.ts`, az `App.tsx` is ezt használja.
- **A havi előrejelzésből napi vonalat a `futureLine.ts` rajzol:** a motor i-edik pontja a teljes hónapot tartalmazza (a hónap elejére bélyegezve), ezért a hónap végén áll;
  a sáv a tényleges napok négyzetgyökével nyílik; a cél / kiadás a saját napján lépcső (`ForecastResult.payouts`), addig a célhoz félretett kupon is benne van.
- **A vászonra személyes összeg vagy célnév nem kerülhet** (az adatvédelmi mód csak a DOM-ot takarja ki): ezek HTML-ben, `.amt` / `.priv` jelöléssel.
- **Teljesítmény:** a vászon csak mozgás közben rajzol (e2e teszt: nyugalomban nulla rajzolás), CSS-ben csak `transform` és `opacity` animálható, nincs
  `backdrop-filter`. Lassú gépen mozgás közben felezi a felbontást. Az előrejelzés üresjáratban fut (`requestIdleCallback`).
- A közös, egyelemű gyorsítótárak (`sharedMemo`, `storeHooks.ts`) azonosság szerint kulcsoltak: beállítást horogban mindig `sharedPref(load)`-dal tölts be,
  a belőle számolt listát `sharedMemo`-val; komponensenkénti másolat kidobja a többiek eredményét (újraszámolási ciklus lett belőle).
