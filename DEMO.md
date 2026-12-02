# DEMO.md — Etap IV u CEO (6 minut)

Firma **Konduktor**, wariant: pociąg. Etap IV: **lista oczekujących**. Na wyprzedanym kursie klient zapisuje się e-mailem i widzi swoje miejsce w kolejce. Gdy miejsce się zwolni, pierwsza osoba dostaje je jako zwykłą rezerwację (2 minuty na testach) i mail z linkiem do zapłaty, z punktami albo bez. Gdy nie zapłaci albo mail do niej nie dojdzie, miejsce dostaje następna osoba. Wypisać się można w każdej chwili. Prowadzi lider (Mateusz).

Scenariusze wcześniejszych etapów działają dalej: Etap III (punkty, mail z biletem) — `git show f65ce2f:DEMO.md`, Etap II (płatność, odmowa, 3D Secure) — `git show 6865e21:DEMO.md`.

## Przed demem (15 minut wcześniej)

- [ ] Vercel: zmienne z DEPLOY.md §3 i §3a (w tym `RESEND_WEBHOOK_SECRET`), `RESERVATION_TTL_SECONDS=120`, zrobiony redeploy.
- [ ] **Zegar działa:** cron-job.org → zadanie `/api/cron/waitlist` → History: ostatnie odpowiedzi 200, co minutę. Bez tego oferta przyjdzie dopiero przy odświeżeniu strony.
- [ ] Webhook Resend: Resend → Webhooks → endpoint `…/api/webhooks/resend` aktywny, zdarzenia `email.bounced` i `email.failed`.
- [ ] Dane: `MONGODB_DB=pociag npm run seed`, potem `curl -H "Authorization: Bearer $CRON_SECRET" https://projekt-pas.vercel.app/api/cron/settle` i `MONGODB_DB=pociag npm run reset -- --yes --prod` (nikt nie płaci, brak ofert w trakcie — skrypt ostrzega).
- [ ] `curl -s https://projekt-pas.vercel.app/api/events/waitlist-test` → `takenSeats: []`, `soldOut: false`.
- [ ] **Budżet Resend: 100 maili dziennie** na zespół i CEO. Demo zużywa ~5, atak `--slow` 4. Nie puszczaj ataku `--slow` w godzinie przed demem; szybki atak nie wysyła żadnej oferty.
- [ ] Voucherify: nie puszczaj ataku z punktami w godzinie przed demem (100 wywołań na godzinę na projekt).
- [ ] Otwarte karty: `/events/waitlist-test` (dwie karty przeglądarki: „klient A” i „klient B”), Resend → Emails, Resend → Webhooks, cron-job.org → History, terminal z `attack.mjs`.
- [ ] E-maile (każdy nowy ma 1000 pkt): `delivered+zajety1@resend.dev`, `delivered+zajety2@resend.dev`, `delivered+kolejka1@resend.dev`, `bounced+kolejka@resend.dev`, `delivered+kolejka2@resend.dev`.

## Scenariusz

**1. Wyprzedany kurs i „Powiadom mnie” (≈ 1 min)**
1. Rozkład → **R 10901 Warszawa Centralna → Warszawa Zachodnia** (`waitlist-test`, dwa miejsca, 29,00 zł). Zarezerwuj `1-1` i `1-2` dwoma e-mailami (`zajety1`, `zajety2`). Nie płać.
2. Strona kursu: „**Wszystkie miejsca zajęte**” i formularz „Powiadom mnie, gdy zwolni się miejsce” nad mapą. Mapa dalej widoczna, ale miejsc nie da się kliknąć.
3. Zapisz `delivered+kolejka1@resend.dev` → strona `/waitlist/<id>`: „**1.** w kolejce”, „Zachowaj ten adres”, „Wypisz mnie”.
4. W drugiej karcie zapisz `bounced+kolejka@resend.dev` → „2.”, potem `delivered+kolejka2@resend.dev` → „3.”.
5. Pokaż, że ten sam e-mail wielkimi literami daje **ten sam** adres kolejki — jedna osoba, jedno miejsce w kolejce.

**2. Zwolnienie miejsca — nikt nie odświeża (≈ 1,5 min opowieści, 2 min czekania)**
Rezerwacje `zajety1` i `zajety2` wygasają po 2 minutach. Nie dotykamy niczego: co minutę cron-job.org woła `/api/cron/waitlist`.
- Strona kolejki `kolejka1` sama zmienia się na „**Zwolniło się miejsce — Wagon 1, miejsce 1! Czeka na Ciebie do HH:MM**” i duży przycisk „Przejdź do płatności”.
- Resend → Emails: mail „Zwolniło się miejsce — R 10901 …, zapłać do HH:MM” dla `kolejka1`. Mail dostała też `bounced+kolejka`, bo zwolniły się dwa miejsca.

**3. Odbity mail — miejsce dla następnej osoby (≈ 45 s)**
Resend → Emails: mail do `bounced+kolejka` ma status **Bounced**, a Webhooks pokazuje `email.bounced` → 200. Strona kolejki `bounced+kolejka` pokazuje „Oferta przepadła”, a `kolejka2` dostała ofertę i mail, bez czekania na koniec 2 minut.

**4. Płatność punktami (≈ 1 min)**
Strona kolejki `kolejka1` → „Przejdź do płatności” → baner „**Miejsce z listy oczekujących — czeka na Ciebie do HH:MM**” nad licznikiem → „Użyj wszystkich” → „Zapłać 19,00 zł” → `4242…` → bilet „kartą 19,00 zł · punktami 1000 pkt · +190 pkt”. Strona kolejki: „Kupiłeś bilet”.

**5. „Wypisz mnie” (≈ 30 s)**
Strona kolejki `kolejka2` (ma ofertę) → „Wypisz mnie” → potwierdzenie → „Wypisałeś się”. Nikt już nie czeka, więc miejsce wraca do puli: strona kursu znowu pokazuje mapę z wolnym miejscem.

**6. Sam atakuję system (≈ 1 min)**
```bash
node scripts/attack.mjs https://projekt-pas.vercel.app
```
Sekcja „Lista oczekujących”, obok kryteriów etapów I–III:
- zapis na kurs z wolnymi miejscami → `409 EVENT_NOT_SOLD_OUT`, złe body → 400, złe id kolejki → 404,
- 5 równoległych zapisów tego samego e-maila → jeden zapis,
- 3 osoby → pozycje 1, 2, 3; w odpowiedzi nie ma e-maila ani imienia,
- sfałszowany webhook Resend → 400, a zegar bez sekretu → 401,
- na końcu `N/N PASS` i liczba maili z ofertą (szybki przebieg: 0).

## Jak obroniliśmy zagrożenia Etapu IV (CONTRACT.md §7)

| # | Zagrożenie | Obrona w jednym zdaniu |
|---|---|---|
| Z56 | Zwolnione miejsce bierze zwykły klient, a nie pierwsza osoba z kolejki | Rezerwacja najpierw przesuwa kolejkę, a gdy ktoś czeka → `409` „Na ten kurs czeka kolejka”; kurs jest „wyprzedany”, dopóki ktoś czeka. |
| Z57 | Dwie oferty na to samo miejsce albo dwie rezerwacje dla jednego zapisu | Kolejkę przesuwa jedna funkcja pod blokadą kursu, a unikalne indeksy miejsca i `waitlistId` łapią resztę. |
| Z58 | Druga osoba dostaje miejsce przed pierwszą | Kolejność z atomowego licznika, który nigdy się nie zmienia; oferta zawsze dla najmniejszego numeru. |
| Z59 | Zapis na kurs z wolnymi miejscami albo odjechany | `409 EVENT_NOT_SOLD_OUT` / `409 EVENT_DEPARTED`, sprawdzane po przesunięciu kolejki. |
| Z60 | Ta sama osoba zapisuje się wiele razy | Unikalny indeks e-maila na kursie i e-mail małymi literami → ten sam zapis. |
| Z61 | Zalewanie kolejki fikcyjnymi e-mailami | Limit ruchu, najwyżej 200 aktywnych zapisów na kurs, a odbity mail od razu oddaje miejsce. |
| Z62 | Podgląd albo wypisanie cudzego zapisu | 128 losowych bitów w adresie, zły format → 404, odpowiedź bez e-maila i imienia. |
| Z63 | Wypisanie w trakcie oferty, a potem płatność ze starej strony Stripe | Wypisanie zamyka rezerwację; spóźniona płatność dostaje zwrot, punkty wracają; opłacona → `409`, bilet zostaje. |
| Z64 | Osoba z ofertą nie płaci | Oferta wygasa jak rezerwacja, a w ciągu minuty miejsce dostaje następna osoba. |
| Z65 | Mail z ofertą nie dochodzi | Odbicie z webhooka, odmowa Resend albo 5 nieudanych prób → oferta przepada i miejsce idzie dalej. |
| Z66 | Sfałszowany webhook „odbity”, żeby zabrać komuś miejsce | Podpis Svix na surowym body, porównanie stałoczasowe, znacznik czasu ±5 min → 400. |
| Z67 | Resend ponawia webhook albo odbicie przychodzi przed zapisem id maila | Log zdarzeń po `svix-id`, przejścia warunkowe, a wczesne odbicie stosujemy po zapisie. |
| Z68 | Mail z ofertą wysłany dwa razy | Atomowe zajęcie wysyłki i klucz idempotencji `offer-<rezerwacja>` w Resend. |
| Z69 | Nikt nie odświeża strony | Zegar cron-job.org co minutę, zapasowy Vercel Cron raz dziennie, a kolejka rusza też przy każdym odczycie. |
| Z70 | Funkcja pada w połowie tworzenia oferty | Blokada wygasa po 15 s, a następny przebieg kończy ofertę po unikalnym `waitlistId`. |
| Z71 | Płatność punktami za miejsce z kolejki | Oferta to zwykła rezerwacja: wszystkie zasady punktów z Etapu III. |
| Z72 | Kurs odjeżdża, a ludzie dalej czekają | Czekający przechodzą w „przepadło (odjazd)”, a oferta trwa najpóźniej do odjazdu. |
| Z73 | Limit Resend (100 maili dziennie, `429`) | `429` → ponowienie, testy bez prawdziwego Resend, atak z budżetem 6 ofert. |
| Z74 | HTML albo link wstrzyknięty w imieniu do maila z ofertą | Escape wszystkich danych klienta, link tylko z `APP_URL`. |
| Z75 | Awaria kolejki psuje rozkład albo rezerwacje | Kolejka łapie własne błędy, a rozkład liczy wtedy „wyprzedany” z samych rezerwacji. |

Z1–Z35 (Etapy I–II) i Z36–Z55 (Etap III) działają dalej — tabele: `git show 6865e21:DEMO.md` i `git show f65ce2f:DEMO.md`.

## Pytania, które mogą paść

**„Co, gdy nikt nie odświeża strony?”**
Kolejkę przesuwa zegar: cron-job.org co minutę woła `/api/cron/waitlist` z sekretem. Strona kolejki sama odpytuje serwer co 5 sekund, ale nie jest potrzebna — mail wychodzi z zegara. Pokazaliśmy to w punkcie 2: nikt niczego nie dotykał.

**„Co, gdy mail się odbije?”**
Resend wysyła nam webhook `email.bounced`. Sprawdzamy podpis, oferta przepada od razu, a miejsce i mail dostaje następna osoba — bez czekania 2 minut. To samo, gdy Resend odrzuci adres od razu (np. adres spoza testowych) albo 5 razy z rzędu nie odpowie.

**„Skąd wiecie, że mail nie doszedł?”**
Z webhooka Resend, podpisanego przez Svix. Sprawdzamy podpis sami (HMAC-SHA256, porównanie stałoczasowe, znacznik czasu najwyżej 5 minut), więc ktoś z zewnątrz nie zabierze komuś miejsca sfałszowanym „odbiciem”. Każde zdarzenie zapisujemy pod jego `svix-id`, więc ponowienie Resend niczego nie zmienia dwa razy.

**„Czy zwykły klient może podebrać miejsce z kolejki?”**
Nie. Rezerwacja najpierw przesuwa kolejkę, a jeśli ktoś nadal czeka, dostaje `409` „Na ten kurs czeka kolejka — zapisz się na listę oczekujących”. Kurs pokazuje się jako wyprzedany, dopóki ktoś czeka.

**„Co, gdy dwie osoby wypiszą się naraz?”**
Każde wypisanie to jedno atomowe przejście z warunkiem na status, a ofertę zamyka się razem z rezerwacją. Po wypisaniu kolejkę przesuwa jedna funkcja pod blokadą kursu, więc zwolnione miejsca dostają kolejne osoby w kolejności zapisu — każda jedno, bez podwójnych ofert. Atak i testy sprawdzają równoległe wypisania i wypisanie w trakcie tworzenia oferty.

**„Co, gdy cron-job.org padnie?”**
Kolejka dalej rusza przy każdym odczycie kursu, strony kolejki i przy próbie rezerwacji, a Vercel Cron raz dziennie robi zapasowy przebieg. Zaległe maile z ofertą wychodzą przy następnym przebiegu, dopóki oferta jest ważna.

**„Po co osobny kurs waitlist-test?”**
Ma dwa miejsca, więc wyprzedanie to dwie rezerwacje, a nie 40. Atak i demo używają tylko jego i nigdy za niego nie płacą automatycznie — opłacone miejsce nigdy nie wraca do puli, a po teście robimy reset.
