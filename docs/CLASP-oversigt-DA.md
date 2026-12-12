# CLASP — teknisk oversigt

*Grundlag for kontrakt. Beskriver den nuværende implementering, ikke en
hensigtserklæring. Forbehold i afsnit 6 er en del af beskrivelsen.*

## 1. Hvad CLASP er

CLASP er et modeldrevet agent- og kodningsframework, leveret som en desktop-app
(Electron, TypeScript). Det er **lokalt funderet**: kører på brugerens maskine,
kan drives helt offline med en lokal model, og skriver al tilstand til
projektmappen (`.clasp/`).

CLASP leverer ikke en model. Det leverer den *ramme* modellen arbejder i:
kontekst, hukommelse, værktøjer, standarder og sporbarhed.

## 2. Grundteorien

CLASP's arbejdstese er, at en tilstrækkeligt kapabel modtager bliver mere
kapabel på afgrænsede opgaver, når den får tre ting:

1. **Den rigtige lagdelte kontekst** — ikke mere kontekst, men den *rigtige*
   kontekst, serveret i den dybde situationen kræver.
2. **Viste standarder** — kravet til "godt" er synligt for modellen, *før* den
   erklærer sig færdig.
3. **Verificeret iteration** — en fri løkke, hvor modellen handler, tjekker sit
   eget arbejde mod standarden og selv afgør, hvornår den er færdig.

To principper følger af tesen og er arkitektonisk bindende:

- **Modellen driver.** Der er ingen fasesmaskine og ingen score-gate. Modellen
  planlægger, handler, reflekterer og afslutter selv. De eneste hårde grænser er
  et iterationsbudget og ét nåde-kald.
- **Standarder vises, håndhæves ikke.** Standarden serveres ordret til modellen,
  og løkken kræver en punktvis selvvurdering ved afslutning — men intet parser
  eller bedømmer modellens prosa. De spærringer, der findes, er **mekaniske**
  (bevis, proveniens, verificering), aldrig smagsdomme over sprog. Deterministisk
  kode afviser falsk arbejde; den komponerer ikke.

## 3. Kernefunktioner

- **Fri agentløkke** — værktøjskald, godkendelser, styring undervejs, ærligt
  token-regnskab. Løkken kaster aldrig; interne fejl bliver terminale hændelser.
- **Kapsel-hukommelse (4+2 bånd)** — kundskabens enhed er en kapsel, serveret i
  varme bånd af stigende dybde: **B0 cue** (hvornår den gælder), **B1 grasp**
  (gør/beslut/advar), **B2 enact** (genopbygningsskridt), **B3 scar** (levede
  fejl) — plus to kolde overlejringer: **E exact** (ordrette pinninger: tærskler,
  formler, kilder) og **A archive** (afstamning, kun revision, serveres aldrig
  som standard).
- **Serveringsintentioner** — kapsler rangordnes efter relevans og skrælles efter
  intention: **spark** (B0+B1) → **perform** (+B2) → **harden** (+B3) →
  **audit** (+E/A). Tomt lager giver tom tekst; feltet opdigter aldrig kontekst.
- **To-halvdel kontekstplan** — den serverede systemkontekst deles i en *makro*-del
  (invariabler, miljø, projektkommandoer, repo-kort, hukommelses- og
  skill-indeks, standard) og en *mikro*-del (opgavekontrakt, anmodning,
  notebog, outputbudget, kapseldetalje). Hver halvdel tildeles 50 % af vinduet;
  en halvdel, der bruger mindre, giver sin andel videre. Trimning sker kun, når
  vinduet slet ikke kan rumme blokkene, rammer aldrig en påkrævet blok, og
  oplyses altid til modellen i en `## CONTEXT PLAN`-blok.
- **Skills som filer** — en skill er en mappe med `SKILL.md` plus valgfrie
  referencefiler. Globalt i `~/.clasp/skills/`, projektvis i `.clasp/skills/`
  (projekt overskygger globalt). Der serveres kun navn + beskrivelse; modellen
  henter selv indholdet efter behov.
- **Know-how-pakke** — indbyggede, domæneopdelte rutingsnoter, der injiceres ud
  fra opgavens art *uden* at modellen skal vælge dem.
- **Godkendelser, checkpoints og fareklassificeret shell** — shell-kommandoer
  klassificeres `blocked` / `risky` (menneskelig godkendelse) / `safe`. Før en
  muterende filoperation kopieres målet til `.clasp/checkpoints/<runId>/`, så et
  kørsel kan rulles tilbage. Rene filkopier — kræver ikke git.
- **Leverandøruafhængig** — Anthropic, OpenAI-kompatibel, Gemini samt en
  administreret lokal **llama.cpp**-udbyder (GGUF-modeller, synkroniseret
  kontekststørrelse, valgfri vision) til helt offline kørsel.
- **Rent visuelt bevis** — skærmbilleder fra `verify_ui` gemmes som
  leverancebevis og sendes til visionsdygtige modeller, så et DOM-gyldigt, men
  visuelt dårligt resultat ikke accepteres alene ud fra HTML'ens egen
  beskrivelse.
- **MCP-bro** — CLASP kan være vært for en lokal MCP-server (bundet til
  `127.0.0.1`), så andre agenter og IDE'er kan bruge projektets hukommelse,
  research, ingest og skills. Slukket som standard.

## 4. Research-kompetencer

- **Research-satisfaction-bar** — research erklærer først, hvad *anmodningen*
  kræver: hvert beslutningskriterium bliver et behov med sit eget gulv. Et behov
  er først lukket, når **mindst to uafhængige kilder på forskellige registrerede
  domæner** — eller subjektets egen primærkilde — bærer en understøttet
  påstand, der citerer dem.
- **Kildeklasser** — hver hentet kilde klassificeres **primary / secondary /
  aggregator / unusable** med begrundelse. En aggregator (galleri, opsamling,
  katalog, liste, tom skal) kan aldrig lukke et behov — den er et spor.
- **Selvstyret jagt på huller** — står et behov åbent, fortsætter kørslen med
  egne hulrettede forespørgsler, afgrænset af indsats, og stopper først tidligt,
  når en runde ikke henter noget nyt.
- **Afvisning frem for hulhed** — en afslutning, der hviler på én ikke-primær
  kilde, på intet andet end lister, eller som efterlader et erklæret behov
  åbent, afvises med navnene på det manglende (højst to rettelsesrunder, hvorefter
  hullet står som en udtalt begrænsning).
- **Research-hologram** — dybdelæsningsfund gemmes som research-kapsler og
  serveres som en opgave-rangeret kontekst efter samme intentionsstige som
  hukommelsen — aldrig som et dump af hele lageret.
- **Design-DNA, domæneagnostisk** — tre indbyggede skills
  (`look-and-feel-transfer`, `candidate-discovery`, `asset-sourcing`) udgør en
  syvtrinsprotokol: **frame → aim → triage → measure → distil → realise →
  verify**. Den omsætter en anmodning til udvælgelseskriterier *før* søgningen,
  vælger arenaer efter artefakttype på tværs af arenatyper i stedet for at
  falde tilbage til ét galleri, og måler kun det, en kildes egne bytes kan
  bevise.
- **Evidensetiketter** — hver kendsgerning mærkes `[SOURCE]` / `[DECLARED]` /
  `[REPORTED]` / `[UNOBSERVED]`, så det er synligt, hvad der er målt, hvad der er
  udtalt, og hvad der ikke er undersøgt.
- **Instrumentstige** — niveau 1: læsning af leverede bytes; niveau 2: levende
  rendering; niveau 3: udøvet interaktion. Et fund må ikke påstå et højere
  niveau, end det er målt på.
- **Omvendt design fra skærmbilleder** — palet efter rolle, marginer/kolonner/
  mellemrum, sektionsrytme, typografisk stige, kontrast, plus annoteret
  overlejring og sammenligning reference-mod-bygget.
- **Opdagelsesflader er ikke bevis** — en galleri- eller listeside viser
  *kandidater*; den er ikke en observation af et design. En kørsel, hvis eneste
  eksterne læsning er indekssider, afvises ved afslutning med kandidaterne nævnt.

## 5. Sporbarhed og bevis

- **Run-ledger med hash-kæde** — hver hændelse i `.clasp/runs/<runId>/ledger.jsonl`
  bærer versionsnummer, UUID, løbenummer, tidsstempel, art og `prevHash` =
  **sha256** af den foregående hændelse. Ved læsning verificeres både
  løbenummerkontinuitet, skema og hash-kæden. Resultatet er **ready**,
  **recoverable-tail** eller **repair-required** — og i de to sidste tilfælde
  bevares det rå indhold uændret som bevis i `ledger-repair/`, refereret med sin
  egen sha256. Ledgeren er dermed append-only og manipulationssporende.
  Følsomme felter saniteres ved skrivning: nøgler, der matcher resonnering,
  chain-of-thought, API-nøgle, secret eller token, udelades helt. Modellens
  tankestrøm gemmes altså ikke i revisionssporet.
- **Kontekstkvitteringer** — hver kompilering registrerer, hvad modellen faktisk
  så: token-skøn pr. blok, serverede kapsel-id'er og bånd, serveringsintention,
  modtagerprofil, prompt-hash. Det skrives til `.clasp/sessions/<runId>.jsonl`.
- **Bevisfiler** — research og verifikation efterlader navngivne beviser
  (`evidence/E<n>.txt` med metadata) i kørselsmappen.
- **Audit-sealed carry-forward** — færdiggørelse bedømmes i en frisk kontekst
  uden værktøjer og gemmes med sit afgrænsede bevis. Kun en revideret,
  verificeret afslutning kan genbruges som betroet fortilstand; uverificerede
  resuméer forbliver navigationspegere.

## 6. Forbehold og afgrænsning

- Tesen i afsnit 2 er en **ingeniørhypotese**, ikke et krav om generel paritet
  mellem små og store modeller. Rammeværket indeholder en
  modtagerkalibrering, der måler kapabilitet pr. serveret token mod syntetiske
  referenceopgaver; at bevise bred fremgang kræver stadig holdt-ude,
  tværfaglig A/B-evaluering mod samme model uden kapsler.
- Resultatkvaliteten afhænger af den **konfigurerede model**. Ved lokal kørsel
  afhænger hastigheden af hardware, kvantisering, kontekststørrelse og
  serverparametre; CLASP's timeouts og fejlbeskeder oplyser dette, men kan ikke
  opveje det.
- **Mekaniske gates afviser falsk arbejde — de garanterer ikke godt arbejde.**
  Kompositorisk dømmekraft ligger hos modellen.
- Research-kompetencerne måler og mærker; de garanterer ikke, at en given
  ekstern kilde er korrekt, kun at dens status er angivet.

## 7. Kort ordliste

| Begreb | Betydning |
|---|---|
| Kapsel | Mindste kundskabsenhed, serveret i bånd (B0–B3, E, A) |
| Serve intent | Dybden konteksten serveres i: spark → perform → harden → audit |
| Kontekstplan | Fordelingen af det serverede systemkontekst i makro/mikro |
| Ledger | Append-only hændelseslog med hash-kæde pr. kørsel |
| Kvittering | Registrering af hvad modellen faktisk fik serveret |
| Aggregator | Liste-/galleri-/katalogsider — et spor, aldrig et bevis |
