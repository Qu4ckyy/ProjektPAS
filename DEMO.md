# DEMO.md — Etap V u CEO (6 minut)

Firma **Konduktor**, wariant: pociąg. Etap V: **partnerzy**. Trzy rzeczy:

- **API partnera** — biuro podróży sprzedaje nasze bilety u siebie kluczem API i rozlicza się z nami.
- **Webhooki** — partner dostaje podpisane zdarzenia „sprzedany” i „wygasł”.
- **Asystent MCP** — Claude znajduje i rezerwuje miejsce, ale płaci zawsze klient, kartą przez nasz link.

Dokumentacja dla partnerów jest pod `/docs`. Prowadzi lider (Mateusz).

Scenariusze wcześniejszych etapów działają dalej:
- Etap IV (lista oczekujących): `git show 97ecc3e:DEMO.md`,
- Etap III (punkty, mail): `git show f65ce2f:DEMO.md`,
- Etap II (płatności): `git show 6865e21:DEMO.md`.

## Przed demem (15 minut wcześniej)

- [ ] **Dane:** DEPLOY.md §8.1: `seed` (kurs `partner-test`) i `reset` (gdy nikt nie płaci). Potem `curl -s https://projekt-pas.vercel.app/api/events/partner-test` → `takenSeats: []`.
- [ ] **Klucze:**
  - `partner-a` i `partner-b` na produkcji (DEPLOY.md §8.2), w terminalu tylko przez `read -s KA` / `read -s KB`. Na ekranie **nigdy** nie pokazujemy klucza.
  - CEO ma swoje klucze prywatnie.
- [ ] **Zegar działa:** cron-job.org → zadanie `/api/cron/partner-events` → History: 200 co minutę (obok `/api/cron/waitlist`).
- [ ] **Vercel:** `PARTNER_WEBHOOK_ALLOW_LOCAL` nie jest ustawione, `APP_URL` jest ustawiony, `RESERVATION_TTL_SECONDS=120`.
- [ ] **webhook.site:** dwie karty z dwoma nowymi adresami (A i B), od razu zarejestrowane (DEPLOY.md §9, kroki 1–2). Sekrety zapisane w pliku poza repo.
- [ ] **Claude Code** z serwerem MCP `konduktor` na kluczu `partner-b` (DEPLOY.md §9, krok 7). `/mcp` → `konduktor` connected, 4 narzędzia.
- [ ] **Podpis:** `scripts/verify-webhook.mjs` (kod przeklejony z `/docs`), sekret A w `read -s WEBHOOK_SECRET && export WEBHOOK_SECRET`. Body zapisujemy do pliku poza repo.
- [ ] **Budżety:**
  - Voucherify (100 wywołań na godzinę): nie puszczaj ataku z punktami w godzinie przed demem.
  - Resend (100 maili dziennie): demo zużywa 1 mail.
  - `partner-test`: atak potwierdza najwyżej 3 miejsca.
- [ ] **Otwarte karty:**
  - `https://projekt-pas.vercel.app/docs`,
  - webhook.site A i B,
  - cron-job.org → History,
  - terminal z `B=https://projekt-pas.vercel.app`,
  - okno Claude Code.

## Scenariusz

**1. Partner czyta `/docs` i dostaje klucz (≈ 45 s)**
1. `/docs`: trzy sekcje, każda z przykładami do skopiowania:
   - **API partnera**: klucz, limit 60/min, `Idempotency-Key`, confirm, błędy;
   - **Zdarzenia i podpis**: dwa zdarzenia, nagłówki, kod weryfikacji w Node i Pythonie, ponowienia;
   - **Asystent MCP**.
2. Klucz: `npm run partner:key -- partner-a "Partner A"` wypisuje go **jeden raz**. W bazie zostaje tylko SHA-256, więc nawet my go nie odczytamy. Pokazujemy samo polecenie, nie wynik.
3. `curl -i $B/api/partner/v1/events` bez klucza → `401` i `WWW-Authenticate: Bearer`. Z kluczem dostajemy te same kursy co strona, plus `X-RateLimit-Limit: 60` i `X-RateLimit-Remaining`.

**2. Rezerwacja z `Idempotency-Key` i powtórka (≈ 1 min)**
```bash
curl -i -X POST $B/api/partner/v1/reservations -H "Authorization: Bearer $KA" -H 'Idempotency-Key: zam-1001' \
  -H 'content-type: application/json' \
  -d '{"eventId":"partner-test","seatId":"2-20","customerName":"Jan Partnerski","email":"jan@biuro.example"}'
```
- `201 { reservationId, expiresAt }`.
- **To samo jeszcze raz** (jakby partnerowi zerwało połączenie) → ta sama odpowiedź i `Idempotent-Replayed: true`. Rezerwacja jest jedna.
- Ten sam klucz z innym miejscem → `400 IDEMPOTENCY_KEY_REUSED`.
- Kluczem B ta rezerwacja daje `404`: partner B nie widzi rezerwacji A.

**3. Confirm → zdarzenie z podpisem (≈ 1 min)**
1. `curl -X POST $B/api/partner/v1/reservations/<id>/confirm -H "Authorization: Bearer $KA"` → `200 { code }`.
2. `GET /api/tickets/<code>` → bilet jak z płatności kartą. Mail do klienta nie wychodzi: bilet wysyła partner.
3. webhook.site A, po kilku sekundach: `ticket.purchased` z `X-Signature`, `X-Timestamp`, `X-Event-Id`. W `data` jest kod, kurs, miejsce, kwota i `paidWith: "partner"`, **bez e-maila i imienia** klienta. Karta B — pusto.
4. Podpis sprawdzamy kodem przeklejonym z `/docs`: body z webhook.site (Raw content) do `body.json`, potem `node scripts/verify-webhook.mjs body.json <X-Timestamp> <X-Signature>` → `true`. Zmiana jednego znaku w body → `false`. Trzeba zdążyć w 5 min od wysłania.

**4. Asystent: „znajdź mi miejsce na piątek” (≈ 1,5 min)**
1. W Claude Code: „Znajdź mi wolne miejsce na piątek 4 czerwca do Krakowa, przy oknie”.
   - Claude woła `search_events` → IC 1500, 08:15, 89,00 zł.
   - Potem `get_seats` → wolne miejsca przy oknie.
2. „Zarezerwuj dla Ola Asystentka, delivered+asystent@resend.dev” → `reserve_seat` → link `…/reservations/<id>`. Claude mówi wprost, że zapłacić trzeba samemu.
3. Link w przeglądarce → zwykła strona z licznikiem → „Użyj wszystkich” punktów → `4242…` → bilet.
4. webhook.site B: `ticket.purchased` z `channel: "mcp"` i `paidWith: "customer"`. Karta A — **nic**.
5. „Sprawdź moją rezerwację” → `get_reservation` → `paid` z kodem.

**5. Limit 60/min (≈ 45 s)**
```bash
for i in $(seq 70); do curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $KA" $B/api/partner/v1/events; done | sort | uniq -c
```
- Wynik: `60 200` i `10 429` z `Retry-After`.
- W tej samej chwili kluczem B → `200`: każdy partner ma swój licznik.
- Asystent MCP liczy się do tego samego limitu co API swojego klucza.

**6. Sam atakuję system (≈ 1 min — wynik z przebiegu przed demem, na żywo tylko początek)**
```bash
node scripts/attack.mjs https://projekt-pas.vercel.app --skip-b5 --skip-loyalty --skip-waitlist
```
Sekcja „[E5] Partnerzy” sprawdza:
- auth na 5 sposobów, śmieci → `400`, nigdy `5xx`;
- partner B → `404`;
- 5 równoległych z tym samym `Idempotency-Key` → jedna rezerwacja;
- 5 równoległych confirm → jeden kod i **jedno** zdarzenie;
- webhook na `169.254.169.254`, `localhost` i `10.0.0.1` → `400`;
- podpis sprawdzony kodem z `/docs`;
- po `DELETE` webhooka → zero zdarzeń;
- limit 60 → `429`.

Na końcu `N/N PASS`, liczba potwierdzeń (≤ 3) i liczba odebranych zdarzeń.

## Jak obroniliśmy zagrożenia Etapu V (CONTRACT.md §7)

| # | Zagrożenie | Obrona w jednym zdaniu |
|---|---|---|
| Z76 | Brak albo zły klucz, klucz w `?key=` albo `Basic` | Klucz tylko w `Authorization: Bearer`, w bazie tylko jego SHA-256, i zawsze ta sama odpowiedź `401`, więc nie da się zgadnąć, czy klucz istnieje. |
| Z77 | Partner A czyta albo potwierdza rezerwację B | Każde zapytanie ma warunek `partner.id` z klucza, więc cudza rezerwacja wygląda jak nieistniejąca (`404`). |
| Z78 | Ponad 60 żądań na minutę | Przesuwne okno 60 s w Mongo, wspólne dla API i MCP: dokładnie 60 przechodzi, reszta dostaje `429` z `Retry-After`, a drugi klucz ma swój licznik. |
| Z79 | Ponowiony albo równoległy `POST` | `Idempotency-Key` daje tę samą odpowiedź i jedną rezerwację; inna treść → `400`, trwające → `409`. |
| Z80 | Confirm po czasie, dwa razy albo równolegle | Jedno atomowe przejście `held → paid` z warunkiem `expiresAt > teraz`: powtórka daje ten sam kod, a spóźniony confirm `410`. |
| Z81 | Asystent „płaci” bez płacenia albo klient płaci za rezerwację partnera | MCP nie ma narzędzia do płacenia; confirm rezerwacji asystenta → `409 ASSISTANT_RESERVATION`, a Stripe dla rezerwacji partnera → `409 PARTNER_RESERVATION`. |
| Z82 | Ta sama rezerwacja jest i „sprzedana”, i „wygasła” | Wygaśnięcie najpierw atomowo zamyka rezerwację, a confirm i płatność wymagają otwartej, więc zdarzenie jest tylko jedno. |
| Z83 | Funkcja pada między zmianą statusu a wysyłką | Outbox: zegar co minutę dopisuje brakujące zdarzenia i ponawia porzucone dostawy. |
| Z84 | To samo zdarzenie wysłane dwa razy | Unikalne indeksy zdarzenia i dostawy; powtórka ma to samo `id`, a `/docs` mówi partnerowi, jak ją odrzucić. |
| Z85 | Serwer partnera leży albo odpowiada wolno | Timeout 5 s i 8 prób w ciągu ~22 h, a wysyłka nigdy nie spowalnia rezerwacji. |
| Z86 | SSRF: webhook na `localhost`, `169.254.169.254` albo sieć prywatną | Tylko `https` na porcie 443 i publiczne adresy, sprawdzane przy rejestracji i w DNS przed każdą wysyłką, bez podążania za przekierowaniem. |
| Z87 | Ktoś podszywa się pod nas albo odtwarza stare zdarzenie | HMAC-SHA256 z czasem i osobnym sekretem na webhook; partner sprawdza go w stałym czasie z tolerancją 5 min. |
| Z88 | Cudzy `DELETE` albo zdarzenia po `DELETE` | Cudzy webhook → `404`, a `DELETE` anuluje czekające dostawy, które przed wysyłką i tak sprawdzają `active`. |
| Z89 | Wyciek e-maila, sekretu albo klucza | Zdarzenia i odpowiedzi partnera są bez e-maila i imienia, sekret pada raz w `201`, a błędy `5xx` nie mają szczegółów. |
| Z90 | Prompt injection przez MCP albo zmyślone dane | Narzędzia zwracają tylko kursy i rezerwacje tego partnera, a najgorszy skutek to rezerwacja, która wygaśnie, bo asystent nie płaci. |
| Z91 | Złe argumenty MCP albo zepsuty JSON-RPC | Schematy `zod` dają błąd narzędzia `VALIDATION_ERROR`, zepsute żądanie błąd JSON-RPC, a brak klucza `401` — nigdy `500`. |
| Z92 | Klient partnera rezerwuje cały pociąg | Partner może mieć najwyżej 30 nieopłaconych rezerwacji, do tego limit 60/min, a rezerwacje wygasają po TTL. |
| Z93 | `partnerId`, `channel` albo `amount` w body | Ignorujemy je: partner pochodzi z klucza, kanał z endpointu, a kwota z bazy. |
| Z94 | Śmieci w API partnera | Walidacja daje `400`/`404` w formacie `{ error: { code, message } }`, nigdy `500`. |
| Z95 | Zalew webhooków albo zdarzeń | Najwyżej 5 webhooków na partnera, a przebieg zegara ma limit dostaw i czasu. |
| Z96 | `/docs` mówi co innego niż API | Atak wykonuje przykłady z `/docs` i sprawdza podpis dokładnie kodem z `/docs`. |

Z1–Z75 z wcześniejszych etapów działają dalej. Tabele są w poprzednich wersjach `DEMO.md` (komendy na górze).

## Pytania, które mogą paść

**„Co, gdy partner wyśle to samo dwa razy?”**
- Z tym samym `Idempotency-Key` dostaje dokładnie tę samą odpowiedź z nagłówkiem `Idempotent-Replayed: true` i nie powstaje druga rezerwacja. Tak jest też przy 5 żądaniach naraz: jedno wykonujemy, reszta czeka albo dostaje `409 IDEMPOTENCY_IN_PROGRESS`.
- Bez klucza działa zasada z Etapu I: ta sama osoba i to samo miejsce dają tę samą rezerwację.
- Confirm wysłany dwa razy daje ten sam kod biletu.

**„Co, gdy jego serwer leży, kiedy wysyłamy zdarzenie?”**
- Zdarzenie jest zapisane w bazie (outbox), zanim cokolwiek wyślemy.
- Próbujemy 8 razy: od razu, potem po 1 min, 5 min, 15 min, 1 h, 3 h, 6 h i 12 h, czyli przez ~22 h. Każda próba ma timeout 5 s.
- Rezerwacja i bilet nigdy na to nie czekają. Ponowienia robi zegar co minutę.

**„Jak partner sprawdzi, że zdarzenie jest od nas?”**
- Każde zdarzenie ma `X-Signature`: HMAC-SHA256 z `X-Timestamp` i body, liczony sekretem webhooka. Sekret partner widzi raz, przy rejestracji.
- `/docs` daje gotowy kod w Node i Pythonie: porównanie w stałym czasie i odrzucanie zdarzeń starszych niż 5 min. Stare zdarzenie wysłane ponownie nie przejdzie.
- Nasz atak sprawdza podpis dokładnie tym kodem.

**„Czy partner B zobaczy rezerwacje A?”**
- Nie. Partner pochodzi z klucza, nie z body. Każde zapytanie ma warunek `partner.id`, więc cudza rezerwacja daje `404`, jak nieistniejąca.
- To samo dotyczy webhooków i zdarzeń: B nie dostał nic po sprzedaży A.

**„Czy asystent może kupić bilet bez płacenia?”**
- Nie. MCP ma cztery narzędzia i żadne nie płaci. `reserve_seat` daje tylko link do naszej strony płatności.
- Gdyby partner spróbował potwierdzić rezerwację asystenta swoim kluczem, dostanie `409 ASSISTANT_RESERVATION`. Taki bilet opłaca klient kartą (`paidWith: "customer"`).
- Odwrotnie też nie przejdzie: klient nie zapłaci Stripe za rezerwację partnera (`409 PARTNER_RESERVATION`), więc nic nie zostanie rozliczone dwa razy.

**„Co, gdy partner zarezerwuje cały pociąg?”**
- Może mieć najwyżej 30 nieopłaconych rezerwacji naraz. Następna dostaje `409 PARTNER_HOLD_LIMIT`.
- Do tego limit 60 żądań na minutę.
- Nieopłacone rezerwacje wygasają po TTL i miejsca wracają do puli, a partner dostaje `reservation.expired`.

**„Co, gdy ktoś zarejestruje webhook na 169.254.169.254?”**
- Rejestracja daje `400`. Przyjmujemy tylko `https` na porcie 443 i adresy publiczne, bez loginu w adresie.
- Blokujemy też sieci prywatne, `localhost`, adresy IPv6 lokalne i mapowane. Atak to sprawdza.
- Przed każdą wysyłką jeszcze raz sprawdzamy DNS i nie podążamy za przekierowaniem, żeby adres nie podmienił się później na wewnętrzny.

**„Czy dostanie i »sprzedany«, i »wygasł«?”**
- Nie, każda rezerwacja dostaje najwyżej jedno z tych zdarzeń.
- Wygaśnięcie najpierw atomowo zamyka rezerwację, a confirm i płatność wymagają otwartej.
- Spóźniona płatność kartą po zamknięciu dostaje zwrot.
- Rezerwacja asystenta wygasa dopiero 60 s po czasie, bo klient może jeszcze kończyć płatność.
