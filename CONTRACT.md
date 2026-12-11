# CONTRACT.md — Pociąg „Konduktor” (PAS S01, Etap V)

Kontrakt wewnętrzny zespołu. Źródło prawdy dla wszystkich kart.
Zmiana tylko za zgodą lidera (Mateusz). Jeśli Twój agent uważa, że trzeba coś tu zmienić — zatrzymuje się i pisze, co i dlaczego.

**Etap V w jednym zdaniu:** otwieramy system dla partnerów. Partner z kluczem API przegląda kursy, rezerwuje miejsce dla swojego klienta i potwierdza sprzedaż (rozliczamy się z nim raz w miesiącu, bez Stripe). Na zarejestrowany adres dostaje podpisane zdarzenia: sprzedany bilet, wygasła rezerwacja. Asystent AI łączy się z naszym serwerem MCP, szuka kursów, sprawdza miejsca i rezerwuje, ale płaci użytkownik przez link. Każdy klucz ma limit 60 żądań na minutę. Wszystko z Etapów I–IV działa dalej.

**Etap IV w jednym zdaniu:** lista oczekujących — na wyprzedanym kursie klient zapisuje się e-mailem i widzi swoje miejsce w kolejce; gdy miejsce się zwolni, pierwsza osoba dostaje je jako zwykłą rezerwację (15 min, w trybie testowym 2 min) i mail z linkiem do zapłaty (z punktami albo bez); gdy nie zapłaci albo mail do niej nie dojdzie, miejsce dostaje następna osoba. Klient może się wypisać w każdej chwili. Wszystko z Etapów I–III działa dalej.

**Etap III w jednym zdaniu:** program lojalnościowy — klient zbiera punkty w Voucherify (1000 na start, 10 pkt za każdy pełny złoty zapłacony kartą), może nimi zapłacić do połowy ceny biletu (1 pkt = 1 grosz), a po zakupie dostaje mail z biletem przez Resend. Wszystko z Etapów I i II działa dalej, a kryteria obu etapów obowiązują do końca projektu.

Zmiany względem Etapu I są oznaczone **[E2]**, względem Etapu II — **[E3]**, względem Etapu III — **[E4]**, względem Etapu IV — **[E5]**.

---

## §0c. [E5] Decyzje lidera (Etap V)

| # | Decyzja |
|---|---|
| D34 | **Partner = dokument w kolekcji `partners`, klucz = `knd_test_` + 32 znaki hex** (`crypto.randomBytes(16)`). W bazie trzymamy tylko SHA-256 klucza (`keyHash`) i 4 ostatnie znaki. Sam klucz wypisuje raz skrypt `npm run partner:key -- <partnerId> "<nazwa>"`; ponowne uruchomienie daje nowy klucz, a stary przestaje działać. Klucze `partner-a` i `partner-b` na produkcji tworzy Mateusz i przekazuje CEO prywatnie: nigdy w repo, w czacie z agentem ani w logach. Klucz działa tylko w nagłówku `Authorization: Bearer <klucz>`, w API i w MCP; w adresie, body ani innym nagłówku nie działa. Brak, zły format, nieznany albo wyłączony klucz → zawsze ta sama odpowiedź `401 UNAUTHORIZED` z nagłówkiem `WWW-Authenticate: Bearer`. |
| D35 | **API partnera (`/api/partner/v1/**`) ma format błędów z PDF: `{ "error": { "code", "message" } }`**, także dla `401`, `404` nieznanej ścieżki, `429` i `500`. Publiczne API zostaje przy formacie z §4, żeby nie zepsuć Etapów I–IV. Kody `code` są te same co w §4 plus nowe [E5]. Sukces: JSON, daty ISO, kwoty w groszach, `Cache-Control: no-store`. |
| D36 | **Limit: 60 żądań na minutę na klucz w oknie przesuwnym (ostatnie 60 s)**, wspólny dla API partnera i MCP. Liczy się każde żądanie HTTP z poprawnym kluczem, także zakończone `4xx`; odrzucone `429` się nie liczą. 61. żądanie → `429 RATE_LIMITED` z `Retry-After` (sekundy do chwili, gdy najstarsze żądanie wypadnie z okna) i nagłówkami `X-RateLimit-Limit: 60`, `X-RateLimit-Remaining`. Licznik w Mongo, bo Vercel ma wiele instancji. Każdy klucz ma osobny licznik. Żądania bez poprawnego klucza liczy limit IP (kubełek `partner-auth`, 40 / 10 s jak D7), ale dopiero po nieudanym uwierzytelnieniu — dzięki temu limit IP nie zablokuje drugiego klucza z tego samego adresu. |
| D37 | **Partner widzi tylko swoje rezerwacje.** Rezerwacja założona kluczem ma pole `partner: { id, channel }`: `channel: "api"` z API partnera, `"mcp"` z asystenta. Rezerwacja innego partnera albo założona na stronie → `404 RESERVATION_NOT_FOUND`, tak jak nieistniejąca (nie zdradzamy, że jest). Powtórzenie z D6 (identyczna rezerwacja → `200`) działa tylko w obrębie jednego źródła: strona albo ten sam partner i ten sam kanał. Te same dane z innego źródła → `409 SEAT_TAKEN`. Publiczne `GET /api/reservations/:id` dalej działa dla każdej rezerwacji (strona klienta), bez danych partnera. |
| D38 | **Sprzedaż przez partnera = `POST /api/partner/v1/reservations/:id/confirm`, bez Stripe.** Jedno atomowe przejście `held → paid` z warunkiem: ten partner, `channel: "api"`, `active`, `expiresAt > teraz`. Okna 10 s nie ma, bo liczy nasz zegar. Przejście zapisuje kod biletu, `paidAt` i `partner.confirmedAt`; rozliczenie miesięczne to rezerwacje `paid` z `partner.confirmedAt` w danym miesiącu. Ponowne potwierdzenie → `200` z tym samym `code`. Po czasie → `410 RESERVATION_EXPIRED`. Rezerwacja z MCP → `409 ASSISTANT_RESERVATION`, bo tę opłaca użytkownik przez link. Sprzedaż partnera nie daje punktów (`pointsUsed: 0`, `pointsEarned: 0`) i nie wysyła maila z biletem (`ticketEmail.status: "skipped"`), bo bilet przekazuje partner. Publiczny checkout rezerwacji z `channel: "api"` → `409 PARTNER_RESERVATION`; strona `/reservations/<id>` pokazuje wtedy „Tę rezerwację opłaca partner” zamiast „Zapłać”. |
| D39 | **`Idempotency-Key` w `POST /api/partner/v1/reservations` działa jak w Stripe.** Klucz ma 1–255 znaków ASCII `0x21–0x7E`, inaczej `400 VALIDATION_ERROR`. Należy do partnera (ten sam klucz u dwóch partnerów to dwa różne klucze) i jest ważny 24 h. Pierwsze żądanie zapisuje wynik (status HTTP i body), jeśli to `2xx` albo odmowa `404`/`409`/`410`. Powtórka z tym samym body → ta sama odpowiedź, ten sam status i nagłówek `Idempotent-Replayed: true`, bez ponownego wykonania. Body uznajemy za to samo po porównaniu SHA-256 sparsowanego JSON-a z posortowanymi kluczami, więc białe znaki i kolejność pól nie mają znaczenia. Ten sam klucz z innym body → `400 IDEMPOTENCY_KEY_REUSED`. Równoległe żądanie, gdy pierwsze z tym kluczem jeszcze trwa → `409 IDEMPOTENCY_IN_PROGRESS` z `Retry-After: 1`. Nie zapisujemy `400` walidacji (sprawdzanej przed kluczem), `401`, `429`, `5xx` ani `409 PARTNER_HOLD_LIMIT` (odmowa chwilowa — zależy od innych rezerwacji partnera, D45), więc partner może je ponowić z tym samym kluczem. Bez nagłówka wszystko działa jak dotąd (D6). |
| D40 | **Jedna logika rezerwacji dla kart A i C: `src/lib/partner.ts` (karta A).** Moduł ma funkcje do kursów, `reservePartnerSeat`, `getPartnerReservation` i `confirmPartnerReservation`. Route'y `/api/partner/v1/**` (A) i narzędzia MCP (C) to tylko adaptery: uwierzytelnienie i limit (`partnerAuth.ts`, A) → funkcja z `partner.ts` → odpowiedź w swoim formacie. Walidacja wejścia też siedzi w `partner.ts` (te same reguły co `validateReservationBody`), więc MCP nie ma własnych reguł. Pod spodem jest `createReservation(input, source)` z Etapu I (Eryk): te same blokady miejsc, kolejka D28, TTL i D6. **`partnerId` zawsze pochodzi z klucza, nigdy z body ani z argumentów narzędzia.** |
| D41 | **Skąd karta B wie o sprzedaży i wygaśnięciu: outbox.** `notifyPartner(reservationId)` (B) sprawdza rezerwację z polem `partner` i tworzy brakujące zdarzenie w `partner_events`. Unikalny indeks `{ reservationId, type }` gwarantuje, że każde zdarzenie powstanie najwyżej raz. `paid` → `ticket.purchased`. Nieopłacona i zamknięta (`active: false`) albo po czasie → najpierw atomowe zamknięcie (`expired`, `active: false`, warunek `held` + `active` + czas; rezerwacja z pobranymi punktami przez `settleLoyalty`), potem `reservation.expired`. „Po czasie” znaczy: `channel: "api"` — od razu po `expiresAt`; `channel: "mcp"` — 60 s po `expiresAt` (okno D8 plus zapas na spóźniony webhook Stripe). Po zamknięciu spóźniona płatność Stripe dostaje zwrot (D8), więc **rezerwacja ma najwyżej jedno z dwóch zdarzeń**. `notifyPartner` wołają: `acceptPayment` (po odpowiedzi; MCP + Stripe), potwierdzenie partnera (A), `GET` rezerwacji partnera (A), `get_reservation` (C) i zegar co minutę (`/api/cron/partner-events` z cron-job.org), który zbiera też rezerwacje, których nikt nie odczytał. Nowe zdarzenie od razu tworzy dostawy dla aktywnych webhooków partnera i rusza pierwszą próbę (`runAfterResponse`). |
| D42 | **Wysyłka zdarzeń.** `POST` z JSON-em `{ id, type, createdAt, data }`. Body zapisujemy raz przy tworzeniu zdarzenia, więc każda próba wysyła te same bajty. Nagłówki: `Content-Type: application/json`, `X-Timestamp` (sekundy Unix chwili wysyłki), `X-Signature`, `X-Event-Id`, `X-Event-Type`, `User-Agent: Konduktor-Webhooks/1.0`. `X-Signature` to HMAC-SHA256 z tekstu `<X-Timestamp>.<body>`, kluczem jest cały sekret webhooka jako UTF-8 (z prefiksem `whsec_`), wynik hex małymi literami. `2xx` w ciągu 5 s = dostarczone. Wszystko inne (`3xx` — za przekierowaniem nie idziemy; `4xx`, `5xx`, timeout, błąd sieci, zablokowany adres) → ponowienie po 1 min, 5 min, 15 min, 1 h, 3 h, 6 h i 12 h. Po 8 próbach (~22 h) dostawa ma status `failed`. Dostawa jest „co najmniej raz”: partner odrzuca powtórki po `id`, a kolejność nie jest gwarantowana. Zdarzenie dostaje każdy webhook partnera aktywny w chwili jego utworzenia. |
| D43 | **Rejestracja webhooka.** `url` to string ≤ 2048 znaków, `https:`, bez loginu i hasła w adresie, z domyślnym portem. Host nie może być `localhost`, `*.localhost`, `*.local`, `*.internal` ani adresem IP z sieci prywatnej albo zarezerwowanej (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, IPv6 `::1`, `fc00::/7`, `fe80::/10`, IPv4 zmapowane na IPv6) — inaczej `400 VALIDATION_ERROR`. Przed każdą wysyłką sprawdzamy w DNS wszystkie adresy hosta tą samą listą (DNS rebinding, Z86). Lokalnie `PARTNER_WEBHOOK_ALLOW_LOCAL=1` dopuszcza `http://localhost` i `http://127.0.0.1` z dowolnym portem; kod ignoruje tę zmienną, gdy ustawione jest `VERCEL_ENV`. Partner ma najwyżej 5 aktywnych webhooków (`409 WEBHOOK_LIMIT`). Odpowiedź `201 { webhookId, secret }`: `webhookId` = `wh_` + 32 hex, `secret` = `whsec_` + 64 hex. Sekret pokazujemy tylko ten jeden raz. `DELETE` → `200 { webhookId, active: false }`, a czekające dostawy → `cancelled`. Powtórny `DELETE` → `200`. Cudzy albo nieistniejący webhook → `404 WEBHOOK_NOT_FOUND`. |
| D44 | **MCP: `/api/mcp`, Streamable HTTP bez stanu** (bez Redis i bez SSE) przez `mcp-handler` v2, `@modelcontextprotocol/server` v2 i `zod` 4. Narzędzia: `search_events`, `get_seats`, `reserve_seat`, `get_reservation` (wejścia i wyjścia w §3). `paymentUrl` = `APP_URL/reservations/<reservationId>`, czyli nasza strona z licznikiem, punktami i „Zapłać” (jak link w mailu z ofertą, D25). Asystent nie ma narzędzia do płacenia ani potwierdzania. Błąd narzędzia to wynik `isError: true` z treścią `{ "error": { "code", "message" } }`, nigdy wyjątek. Bez klucza → HTTP `401`, zanim MCP w ogóle ruszy. Limit jak w D36. |
| D45 | **Partner ma naraz najwyżej 30 nieopłaconych, ważnych rezerwacji** (API i MCP razem) → `409 PARTNER_HOLD_LIMIT`. Jeden wykradziony albo źle napisany klient partnera nie zablokuje całego pociągu (Z92). Limit jest miękki: sprawdzamy go przed insertem, więc przy wyścigu może zostać przekroczony o kilka. |
| D46 | **`/docs` to dokumentacja dla partnerów i część kontraktu.** Publiczna strona po polsku: uwierzytelnienie, limit i jego nagłówki, format błędów i wszystkie kody, każdy endpoint z przykładem `curl` i odpowiedzią, `Idempotency-Key`, zdarzenia (schemat, nagłówki, ponowienia, deduplikacja), sprawdzanie podpisu (gotowy kod Node i kroki), MCP (adres, nagłówek, narzędzia, przykład konfiguracji). Sekcje należą do kart (A: API, B: zdarzenia, C: MCP). Przykłady z `/docs` sprawdza atak (M3): partner robi dokładnie to, co tam napisano. |
| D47 | **Etapy I–IV bez zmian.** Kolejka (D28) obowiązuje też partnera i asystenta (`409 SEAT_TAKEN` z komunikatem kolejki), a kursy w API partnera mają `soldOut` jak w Etapie IV. Nowy kurs **`partner-test`** (2 wagony × 20 miejsc, cena 19,00 zł) służy atakowi do potwierdzania sprzedaży: opłacone miejsce nigdy nie wraca do puli, więc atak nie zjada miejsc w prawdziwych pociągach. `npm run reset` czyści rezerwacje i dane partnerów oprócz kolekcji `partners`, żeby klucze CEO działały dalej. |

---

## §0b. [E4] Decyzje lidera (Etap IV)

| # | Decyzja |
|---|---|
| D23 | **Kolejka jest osobna dla każdego kursu, a osoba to e-mail po normalizacji (D13).** Zapisać się można tylko na kurs wyprzedany (`soldOut`), który jeszcze nie odjechał. Jeden aktywny zapis (`waiting` albo `offered`) na e-mail i kurs: powtórzony zapis → `200` z tym samym `waitlistId` i aktualną pozycją (jak D6). Najwyżej **200 aktywnych zapisów na kurs** (`409 WAITLIST_FULL`). |
| D24 | **`soldOut` = każde miejsce kursu jest w `takenSeats` albo ktoś czeka w kolejce (`waiting`).** Wolne miejsce, na które czeka kolejka, należy do kolejki, a nie do pierwszego, kto kliknie (D28). Bez kolejki zwolnione miejsce wraca do puli jak w Etapie I. |
| D25 | **Oferta to zwykła rezerwacja z Etapu I** (`held`, TTL z `RESERVATION_TTL_SECONDS` — 15 min, na testach 2 min — najpóźniej do odjazdu) z dodatkowym polem `waitlistId`. Płatność, punkty (E3), zwroty pieniędzy i punktów, mail z biletem — bez zmian. Link w mailu prowadzi na `APP_URL/reservations/<reservationId>` (licznik, pole punktów, „Zapłać”). `offerExpiresAt` = `expiresAt` tej rezerwacji. |
| D26 | **Kolejkę przesuwa jedna funkcja `processWaitlist(eventId)` (karta B) pod blokadą kursu** (`waitlist_state.lockUntil`, 15 s). Woła ją: odczyt kursu (`GET /api/events/:id`), zapis na listę, odczyt i wypisanie z listy, `POST /api/reservations` na kurs z kolejką, webhook Resend, **zegar co minutę** (cron-job.org → `GET /api/cron/waitlist`) i dzienny Vercel Cron. Kto nie dostał blokady, nie czeka — oddaje stan, jaki jest. Gdy zegar padnie, kolejka dalej rusza przy każdym odczycie. |
| D27 | Miejsce po wygasłej rezerwacji trafia do kolejki dopiero **10 s po `expiresAt`** — to okno D8, w którym płatność poprzedniego klienta jeszcze się liczy. |
| D28 | **Gdy na kurs ktoś czeka, zwykły klient nie zajmie wolnego miejsca:** `POST /api/reservations` najpierw woła `processWaitlist`, a jeśli na kurs nadal ktoś czeka → `409 SEAT_TAKEN` „Na ten kurs czeka kolejka — zapisz się na listę oczekujących.” Powtórzenie rezerwacji, którą ta osoba już ma (D6, np. właściciel oferty), działa jak dotąd. |
| D29 | **B → C (ktoś dostał miejsce):** zapis w stanie `offered` bez pola `offerEmail` = mail do wysłania. B po utworzeniu oferty woła `sendOfferEmail(waitlistId)` przez `runAfterResponse`, a zaległe wysyła zegar (`retryOfferEmails`). **C → B (mail nie doszedł):** gdy Resend odrzuci mail (`4xx`), po 5 nieudanych próbach albo po webhooku `email.bounced` C woła `markOfferUndeliverable(waitlistId, reason)`. B atomowo kończy ofertę (`missed`), zamyka rezerwację, o ile nie jest opłacona, i od razu daje miejsce następnej osobie. |
| D30 | **Wypisanie (`DELETE`) działa w każdej chwili przed zakupem:** `waiting` → `left`; `offered` → `left` i atomowe zamknięcie rezerwacji oferty (jak wygaśnięcie: spóźniona płatność → zwrot D8, pobrane punkty wracają D17), a miejsce dostaje następna osoba. Po zakupie (`done`) → `409 ALREADY_PAID`. `left` i `missed` → `200` bez zmian. |
| D31 | **Webhook Resend** (`POST /api/webhooks/resend`) jest podpisany przez Svix: nagłówki `svix-id`, `svix-timestamp`, `svix-signature`, sekret `RESEND_WEBHOOK_SECRET` (`whsec_…`). Podpis sprawdzamy sami (`node:crypto`, bez paczki `svix`), znacznik czasu najwyżej ±5 min od teraz. Obsługujemy `email.bounced` i `email.failed`; inne typy → `200` i ignorujemy. |
| D32 | **Kursy przenosimy na czerwiec 2027.** Dotychczasowe odjeżdżają 4–5 grudnia 2026, a potem każda rezerwacja dostaje `409 EVENT_DEPARTED`. Nowe `_id` (`ic-1500-2027-06-04`, `eip-5300-2027-06-04`, `tlk-3820-2027-06-05`), te same pociągi, godziny w Warszawie i ceny. Seed usuwa kursy spoza listy. Nowy kurs **`waitlist-test`**: dokładnie dwa miejsca (`1-1`, `1-2`, jeden wagon), cena 29,00 zł. |
| D33 | **`waitlistId` to 32 znaki hex z `crypto.randomBytes(16)`**, a nie ObjectId. Kto zna id, ten może wypisać zapis, więc id nie może dać się zgadnąć (Z62). Adres `/waitlist/<id>` jest dla klienta jedynym kluczem do zapisu — strona prosi, żeby go zachował. |

## §0a. [E3] Decyzje lidera (Etap III)

| # | Decyzja |
|---|---|
| D12 | **Źródłem prawdy o saldzie jest Voucherify** — Loyalty Hub (**API v2**): program `lprg_1353662608979a6d4e` „Konduktor punkty”, portfel `lcdef_135367367d579a1d98` „Punkty” (bez wygasania, ujemne saldo zablokowane, punkty aktywne od razu). PDF podaje endpoint v1 (`/v1/loyalties/members/{memberId}/balance`), ale nowe konta Voucherify mają już tylko Loyalty Hub v2, a modeli nie da się mieszać — jego odpowiednikiem jest `POST /v2/…/cards/{cardId}/points` (§3). U siebie trzymamy tylko: ile punktów użyła i zebrała rezerwacja (`pointsUsed`, `pointsEarned`, `loyalty` w §2) oraz mapę e-mail → karta w kolekcji `loyalty_members` (żeby nie szukać karty przy każdym wywołaniu — limit sandboxa to 100 wywołań na godzinę). |
| D13 | Klient = e-mail po `trim()` i `toLowerCase()`. To `source_id` klienta w Voucherify (`customer_source_id` w v2). `Jan@Example.com` i `jan@example.com` to ten sam klient. |
| D14 | **Karty nie zakładamy przy samym sprawdzeniu salda.** E-mail bez karty ma 1000 punktów, ale kartę (i 1000 punktów powitalnych na niej) tworzymy dopiero przy pierwszym wydaniu albo naliczeniu punktów. Punkty powitalne dodaje nasz kod, dokładnie raz na e-mail (§3, Z51). |
| D15 | **Punkty schodzą przy „Zapłać”**, przed utworzeniem sesji Stripe (karta B z PDF). Sesja Stripe jest na `cardAmount = amount − pointsUsed`. |
| D16 | **Punkty są zablokowane po pierwszym „Zapłać”.** Ponowne „Zapłać” z tą samą liczbą punktów albo bez `points` → ten sam `url` (D9 dalej obowiązuje). Inna liczba punktów → `409 POINTS_LOCKED`. Jedna sesja Stripe na rezerwację, klucz idempotencji bez zmian. |
| D17 | **Zwrot punktów:** punkty pobrane za rezerwację, która nie została opłacona (wygasła, płatność spóźniona i zwrócona), wracają na kartę. Zwrot robi `settleLoyalty` (§3) przy odczycie rezerwacji, przy odczycie salda tego e-maila, w webhooku przy spóźnionej płatności i raz dziennie przez Vercel Cron. Zwrot atomowo zamyka rezerwację (`expired`, `active: false`), więc spóźniona płatność już jej nie opłaci (dostanie zwrot pieniędzy, D8). |
| D18 | **Punkty za zakup:** `pointsEarned = floor(cardAmount / 100) × 10`, wyliczone przy przyjęciu płatności i zapisane w rezerwacji. Naliczenie w Voucherify idzie po odpowiedzi (`after()` z `next/server`); gdy Voucherify nie działa, zostaje do ponowienia — bilet i tak jest. |
| D19 | **Mail z biletem** wysyłamy raz na rezerwację po przyjęciu płatności (webhook albo synchronizacja w GET), przez Resend z nagłówkiem `Idempotency-Key: ticket-<reservationId>`. Błąd maila (Resend nie działa, `bounced@resend.dev`, adres spoza testowych) nigdy nie psuje biletu ani odpowiedzi API. |
| D20 | **Voucherify niedostępny albo limit 100/h:** checkout bez punktów działa jak w Etapie II i w ogóle nie woła Voucherify. Checkout z punktami → `503 LOYALTY_UNAVAILABLE`, rezerwacja nietknięta. `GET /api/loyalty` oddaje saldo z pamięci podręcznej (§2), a bez niej `503`. |
| D21 | Dostawcy przełączani zmienną: `LOYALTY_PROVIDER=voucherify\|memory`, `MAIL_PROVIDER=resend\|log`. `memory` (punkty w pamięci procesu) i `log` (mail tylko w `console.log`) są do testów i lokalnej pracy bez zjadania limitu. **Na Vercelu tylko `voucherify` i `resend`** — kod odmawia `memory`/`log`, gdy `VERCEL_ENV === "production"`. |
| D22 | Body checkoutu: liczy się tylko `points`. Każde inne pole (np. `{ "amount": 100 }`, kryterium II.A1) ignorujemy — kwota zawsze z bazy. |

## §0. Decyzje lidera (Etap II)

| # | Decyzja |
|---|---|
| D1 | Status `purchased` zmieniamy na **`paid`** (tak jak w PDF Etapu II), a `purchasedAt` na `paidAt`. Zmiana jest mechaniczna w całym repo i wchodzi w szkielecie (M1). |
| D2 | Strony powrotu ze Stripe: `/payment/success?reservationId=<id>` i `/payment/cancel?reservationId=<id>`. |
| D3 | Płatność zapisujemy w polu `payment` rezerwacji (§2). Zdarzenia Stripe logujemy w kolekcji `stripe_events`. |
| D4 | Ceny (grosze): IC 1500 → `8900`, EIP 5300 → `12900`, TLK 3820 → `5900`. |
| D5 | Stary `POST /api/reservations/:id/purchase` zostaje dla zgodności: opłacona → `200 { code }`, nieopłacona → `402 PAYMENT_REQUIRED`. Biletu bez płatności już się nie dostanie. |
| D6 | **Kryterium B1:** identyczny `POST /api/reservations` (ten sam kurs, miejsce, imię i e-mail) zwraca tę samą rezerwację (`200`), a nie `409`. |
| D7 | **Kryterium B5:** limit 40 żądań / 10 s / IP na `POST /api/reservations` i `POST /api/reservations/:id/checkout` → `429 RATE_LIMITED` z nagłówkiem `Retry-After`. Webhook nie ma limitu. |
| D8 | Płatność przyjmujemy tylko wtedy, gdy Stripe potwierdził ją najpóźniej 10 s po `expiresAt` i rezerwacja nadal trzyma miejsce. W każdym innym przypadku (spóźniona, druga za tę samą rezerwację, zła kwota) **automatyczny zwrot** i brak biletu. |
| D9 | Jedna sesja Stripe na rezerwację: klucz idempotencji `checkout-<reservationId>`. Ponowne „Zapłać” (po kolei albo równolegle) daje ten sam `url`. **[E3]** Z punktami klucz `checkout-<reservationId>-p<pointsUsed>` — Stripe odrzuca ten sam klucz z inną kwotą, więc równoległe „Zapłać” bez punktów i z punktami nie mogą się zablokować. Do klienta trafia tylko sesja zapisana w rezerwacji. |
| D10 | Adresy powrotu budujemy z `APP_URL` (env), nigdy z nagłówka `Host`. |
| D11 | Serwer przyjmuje tylko klucz `sk_test_…`. Klucz `sk_live_…` → płatności wyłączone (`503`). |

## §1. Stack i środowisko

- Next.js 15 (App Router) + TypeScript (strict) + Tailwind + ESLint, katalog `src/`, alias `@/*`.
- MongoDB Atlas, oficjalny driver `mongodb` (v6). Bez Mongoose.
- **[E2]** Stripe: oficjalna paczka `stripe` (Node), wyłącznie tryb testowy. Lokalnie webhooki przekierowuje Stripe CLI: `stripe listen --forward-to localhost:3000/api/webhooks/stripe`.
- **[E3]** Voucherify: zwykły `fetch` do REST API (bez SDK) — Loyalty Hub **v2** (`/v2/loyalties/programs/…`) plus `/v1/customers` do założenia klienta; nagłówki `X-App-Id` i `X-App-Token`, projekt **Sandbox**, region Europe (`https://api.voucherify.io`). Każde wywołanie z timeoutem 5 s. **Zmiana punktów w v2 jest asynchroniczna:** odpowiedź to transakcja `lctx_…` w stanie `PENDING`, a o wyniku (`APPROVED` / `REJECTED`) mówi dopiero lista transakcji karty (§3, „Operacje na punktach”). Sandbox: **100 wywołań na godzinę** na cały projekt — liczymy je (§3, „Budżet wywołań”).
- **[E3]** Resend: zwykły `fetch` do `POST https://api.resend.com/emails` (bez SDK), `Authorization: Bearer re_…`, nadawca `onboarding@resend.dev`. Bez własnej domeny Resend dostarcza tylko na adres właściciela konta i adresy testowe (`delivered@resend.dev`, `bounced@resend.dev`, z dowolną etykietą po `+`); inny adres → `403` od Resend, czyli mail „failed” (D19).
- **[E4]** Resend webhook: endpoint `https://<adres>/api/webhooks/resend` w Resend → Webhooks, zdarzenia `email.bounced` i `email.failed`. Resend podpisuje go przez Svix (D31). Adresy testowe: `delivered+…@resend.dev` (doręczony), `bounced@resend.dev` / `bounced+…@resend.dev` (odrzucony → webhook `email.bounced`). Darmowy plan: **100 maili dziennie** i limit żądań na sekundę (`429`).
- **[E4]** Zegar: darmowe konto na cron-job.org, zadanie co minutę `GET https://<adres>/api/cron/waitlist` z nagłówkiem `Authorization: Bearer <CRON_SECRET>`. Vercel Cron na darmowym planie działa najwyżej raz dziennie, więc służy tylko za zapas.
- **[E5]** MCP: `mcp-handler` v2 + `@modelcontextprotocol/server` v2 + `zod` 4 (jedyne nowe zależności Etapu V, dodaje je szkielet; Node 20+). Test: MCP Inspector (`npx @modelcontextprotocol/inspector`, transport Streamable HTTP, nagłówek `Authorization`) albo Claude Code (`claude mcp add --transport http konduktor <adres>/api/mcp --header "Authorization: Bearer <klucz>"`).
- **[E5]** Zegar zdarzeń partnerów: drugie zadanie na cron-job.org, co minutę `GET https://<adres>/api/cron/partner-events` z tym samym nagłówkiem `Authorization: Bearer <CRON_SECRET>`.
- **[E5]** Webhooki partnerów testujemy na webhook.site (ma też API do odczytu żądań — używa go atak).
- Wdrożenie: Vercel (region `fra1`, klaster Atlas we Frankfurcie).
- Zmienne środowiskowe (`.env.local`, wzór w `.env.example`). **Klucze tylko na serwerze: nigdy w repo, nigdy z prefiksem `NEXT_PUBLIC_`, nigdy w odpowiedzi API.**

| Zmienna | Przykład | Opis |
|---|---|---|
| `MONGODB_URI` | `mongodb+srv://...` | connection string Atlas |
| `MONGODB_DB` | `pociag_mateusz` | nazwa bazy — każdy ma swoją, testy: `pociag_test`, produkcja: `pociag` |
| `RESERVATION_TTL_SECONDS` | `900` | czas ważności rezerwacji; domyślnie 900, na testy CEO **120** |
| **[E2]** `STRIPE_SECRET_KEY` | `sk_test_...` | klucz testowy Stripe (Dashboard → Developers → API keys) |
| **[E2]** `STRIPE_WEBHOOK_SECRET` | `whsec_...` | lokalnie z `stripe listen`, na Vercelu z endpointu w panelu Stripe |
| **[E2]** `APP_URL` | `http://localhost:3000` | adres aplikacji bez `/` na końcu; z niego budujemy `success_url` i `cancel_url` |
| **[E2]** `RATE_LIMIT_MAX` | `40` | ile żądań w oknie na IP (domyślnie 40) |
| **[E2]** `RATE_LIMIT_WINDOW_SECONDS` | `10` | długość okna (domyślnie 10) |
| **[E3]** `LOYALTY_PROVIDER` | `voucherify` | `voucherify` albo `memory` (testy, lokalnie); na Vercelu tylko `voucherify` (D21) |
| **[E3]** `VOUCHERIFY_API_URL` | `https://api.voucherify.io` | adres klastra z Project settings → Application keys (bez `/` na końcu) |
| **[E3]** `VOUCHERIFY_APP_ID` | `…` | Application ID projektu Sandbox |
| **[E3]** `VOUCHERIFY_SECRET_KEY` | `…` | Secret Key projektu Sandbox (nagłówek `X-App-Token`) |
| **[E3]** `VOUCHERIFY_PROGRAM_ID` | `lprg_1353662608979a6d4e` | id programu w Loyalty Hub (to nie sekret) |
| **[E3]** `VOUCHERIFY_CARD_DEFINITION_ID` | `lcdef_135367367d579a1d98` | id portfela „Punkty” — z kart klienta bierzemy tę z tym portfelem |
| **[E3]** `MAIL_PROVIDER` | `resend` | `resend` albo `log` (testy, lokalnie); na Vercelu tylko `resend` (D21) |
| **[E3]** `RESEND_API_KEY` | `re_…` | klucz API Resend (uprawnienie „Sending access”) |
| **[E3]** `MAIL_FROM` | `Konduktor <onboarding@resend.dev>` | nadawca maili |
| **[E3]** `CRON_SECRET` | losowy ciąg ≥ 32 znaki | Vercel wysyła go jako `Authorization: Bearer …` do `/api/cron/settle`; **[E4]** ten sam nagłówek wysyła cron-job.org do `/api/cron/waitlist` |
| **[E4]** `RESEND_WEBHOOK_SECRET` | `whsec_…` | sekret podpisu webhooka Resend (Resend → Webhooks → endpoint → Signing secret) |
| **[E5]** `PARTNER_WEBHOOK_ALLOW_LOCAL` | `1` | tylko lokalnie: webhook partnera może wskazywać `http://localhost` / `127.0.0.1` (D43); ignorowana, gdy ustawione `VERCEL_ENV`. Na Vercelu nie ustawiamy |

- Next 15: `params` i `searchParams` są **Promise** (`const { id } = await params`). `useSearchParams()` w komponencie klienckim wymaga `<Suspense>`.
- Każdy route handler: `export const dynamic = "force-dynamic"`. Frontend pobiera dane z `cache: "no-store"`.

## §2. Model danych

### Kolekcja `events` (kurs pociągu)

```ts
type TrainEvent = {
  _id: string;          // "ic-1500-2026-12-04" — string, NIE ObjectId
  title: string;        // "IC 1500 Warszawa Centralna → Kraków Główny"
  startsAt: string;     // ISO 8601 UTC (odjazd)
  seats: string[];      // ["1-1", ..., "2-20"]
  price: number;        // [E2] cena miejsca w groszach, liczba całkowita > 0, np. 8900 = 89,00 zł
  trainNumber: string;  // "IC 1500"
  from: string;
  to: string;
  arrivesAt: string;    // ISO 8601 UTC (przyjazd)
  wagons: { number: number; seats: number }[];
};
```

- 3 kursy, każdy 2 wagony × 20 miejsc, stałe `_id`, ceny z D4. Waluta zawsze PLN. **[E4]** Daty w czerwcu 2027 (D32) i czwarty kurs `waitlist-test`: jeden wagon z dwoma miejscami (`seats: ["1-1", "1-2"]`), cena `2900`. **[E5]** Piąty kurs `partner-test` (D47): 2 wagony × 20 miejsc, cena `1900`, data w czerwcu 2027, krótka trasa.

### seatId

- Format `"<wagon>-<miejsce>"`, np. `"2-14"`. Regex: `^[1-9]\d{0,2}-[1-9]\d{0,2}$`.
- Układ 2+2, okno: `n % 4 ∈ {0, 1}`. Helpery w `src/lib/seats.ts`: `parseSeatId`, `isWindow`, `seatLabel`.

### Kolekcja `reservations`

```ts
type Reservation = {
  _id: ObjectId;
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;                 // NIGDY nie wraca w odpowiedziach API
  amount: number;                // [E2] cena w groszach zapisana w chwili rezerwacji; potem się nie zmienia
  code: string | null;           // null do opłacenia, potem "XXXX-XXXX"
  status: "held" | "paid" | "expired";   // [E2] "purchased" → "paid"
  active: boolean;               // true = trzyma miejsce (held w trakcie albo paid)
  createdAt: Date;
  expiresAt: Date;               // min(createdAt + TTL, event.startsAt)
  paidAt?: Date;                 // [E2] zamiast purchasedAt
  payment?: {                    // [E2] tylko po pierwszym „Zapłać”
    sessionId: string;           // Stripe Checkout Session id, "cs_test_..."
    url: string;                 // adres strony płatności (ten sam przy ponownym „Zapłać”)
    createdAt: Date;
    paymentIntentId?: string;    // po potwierdzeniu płatności
    refunds?: { sessionId: string; refundId: string | null; reason: "late" | "duplicate" | "amount_mismatch" | "not_held"; at: Date }[];
  };
  pointsUsed?: number;           // [E3] ustalane przy pierwszym „Zapłać” (0, gdy bez punktów); potem się nie zmienia (D16)
  cardAmount?: number;           // [E3] amount − pointsUsed, ustalane razem z pointsUsed; na tę kwotę jest sesja Stripe
  pointsEarned?: number;         // [E3] floor(cardAmount / 100) × 10, ustalane przy przyjęciu płatności (D18)
  loyalty?: {                    // [E3] stan operacji w Voucherify — ochrona przed podwójnym wykonaniem
    spend?: LoyaltyStep;         // pobranie pointsUsed z karty (karta B, Kamil)
    refund?: LoyaltyStep;        // zwrot pointsUsed na kartę, gdy rezerwacja nie została opłacona (D17, Eryk)
    earn?: LoyaltyStep;          // naliczenie pointsEarned po opłaceniu (D18, Eryk)
  };
  ticketEmail?: {                // [E3] mail z biletem (D19, Mateusz)
    status: "sending" | "sent" | "retry" | "failed";
    attempts: number;
    resendId?: string;
    lastError?: string;          // krótki opis do logów/diagnozy, nigdy nie wraca w API
    at: Date;
  };                             // [E4] status może być też "bounced" — webhook Resend; tylko informacja, bilet działa dalej
  waitlistId?: string;           // [E4] oferta z listy oczekujących (D25); unikalne — jeden zapis = najwyżej jedna rezerwacja
  partner?: {                    // [E5] rezerwacja założona kluczem partnera (D37); NIGDY nie wraca w publicznym API
    id: string;                  // partnerId z klucza, np. "partner-a"
    channel: "api" | "mcp";      // API partnera albo asystent AI
    confirmedAt?: Date;          // sprzedaż potwierdzona przez partnera (D38) — podstawa rozliczenia miesięcznego
    events?: { purchased?: Date; expired?: Date };   // zdarzenia już utworzone w partner_events (D41)
  };
};
// [E5] ticketEmail.status może być też "skipped" — sprzedaż partnera, bilet przekazuje partner (D38).

// [E3] Każda operacja w Voucherify przechodzi: (brak) → "pending" (zajęta atomowo, trwa wywołanie)
// → "done" | "retry" (błąd, do ponowienia) | "failed" (definitywnie nie wyszło, np. za mało punktów).
type LoyaltyStep = { status: "pending" | "done" | "retry" | "failed"; points: number; at: Date; attempts: number };
```

**[E3] Zasady pól lojalnościowych:**
- Brak `pointsUsed` w dokumencie (rezerwacje z Etapu II, rezerwacja przed „Zapłać”) = `0` w API.
- Operację w Voucherify wolno zacząć tylko po atomowym `findOneAndUpdate`, który przestawia jej krok z „brak/`retry`” na `pending`. Kto nie wygrał, nie woła Voucherify. Dzięki temu podwójny klik, powtórzony webhook i równoległy GET nie wykonują operacji dwa razy.
- Krok w `pending` dłużej niż 2 minuty uznajemy za przerwany (padła funkcja na Vercelu). Wtedy przed ponowieniem **sprawdzamy w Voucherify**, czy operacja już przeszła (§3, „Operacje na punktach”), i dopiero potem wołamy ją jeszcze raz.
- `spend` wolno zacząć tylko, dopóki rezerwacja nie ma `payment` (potem punkty są zablokowane, D16). `refund` dotyczy tylko rezerwacji, która ma `spend: done` i nie jest `paid`. `earn` dotyczy tylko `paid`.

Indeksy (`ensureIndexes()` w `src/lib/db.ts`):
- UNIKALNY `{ eventId: 1, seatId: 1 }` z `partialFilterExpression: { active: true }` — ochrona przed podwójną rezerwacją,
- UNIKALNY `{ code: 1 }` z `partialFilterExpression: { code: { $type: "string" } }`,
- `{ eventId: 1, active: 1 }`,
- **[E2]** `{ "payment.sessionId": 1 }`,
- **[E3]** `{ email: 1, "loyalty.spend.status": 1 }` — szukanie rezerwacji z punktami do zwrotu dla e-maila,
- **[E3]** `{ "loyalty.spend.status": 1, expiresAt: 1 }` — dzienny cron,
- **[E3]** `{ status: 1, "loyalty.earn.status": 1 }` — naliczenia do ponowienia,
- **[E4]** UNIKALNY `{ waitlistId: 1 }` z `partialFilterExpression: { waitlistId: { $type: "string" } }` — dwa przebiegi kolejki nie zrobią dwóch rezerwacji dla jednego zapisu,
- **[E4]** `{ "ticketEmail.resendId": 1 }` z `partialFilterExpression: { "ticketEmail.resendId": { $type: "string" } }` — webhook Resend szuka maila z biletem.
- **[E5]** `{ "partner.id": 1, status: 1, expiresAt: 1 }` z `partialFilterExpression: { "partner.id": { $type: "string" } }` — limit D45, zegar zdarzeń i rozliczenie.

### [E3] Kolekcja `loyalty_members`

```ts
type LoyaltyMember = {
  _id: string;                   // e-mail po trim + lowercase (D13)
  memberId: string | null;       // "lmbr_…" — członek programu w Voucherify; null = sprawdziliśmy, nie ma go
  cardId: string | null;         // "lcrd_…" — jego karta w portfelu VOUCHERIFY_CARD_DEFINITION_ID
  status: "creating" | "ready" | "absent";
  welcome?: "pending" | "done";  // 1000 punktów powitalnych — dokładnie raz (Z51)
  balance?: number;              // ostatnie znane saldo z Voucherify (pamięć podręczna, D20)
  balanceAt?: Date;
  spendLockUntil?: Date;         // blokada wydawania punktów tego e-maila (Z36)
  checkedAt: Date;
};
```

- Założenie karty: atomowe przejście `absent`/brak dokumentu → `creating` (wygrywa jeden), potem w Voucherify: klient (`POST /v1/customers` z `source_id` = e-mail — upsert), członek programu (`POST /v2/loyalties/programs/{programId}/members`); odpowiedź `409 member_already_exists` = członek już jest (np. założony w panelu marketingu) → odczyt członkostwa i **bez** punktów powitalnych. Nowy członek → +1000 (`reason: "welcome-<email>"`, czekamy na `APPROVED`). Na końcu `ready`.
- `balance` to tylko pamięć podręczna: odświeżana przy każdej naszej operacji (Voucherify zwraca nowe saldo) i najwyżej co 30 s przy odczycie. Do decyzji o wydaniu punktów **zawsze** świeży odczyt z Voucherify.
- `status: "absent"` sprawdzamy w Voucherify ponownie najwcześniej po 10 minutach.

Zajęte miejsce (`takenSeats`) = `active: true` ORAZ (`status: "paid"` LUB `expiresAt > now`). Opłacone miejsce **nigdy** nie wraca do puli.

### [E4] Kolekcja `waitlist` (lista oczekujących)

```ts
type WaitlistEntry = {
  _id: string;                   // waitlistId: 32 znaki hex z crypto.randomBytes(16) (D33)
  eventId: string;
  customerName: string;          // walidacja jak w rezerwacji
  email: string;                 // po trim + lowercase (D13); NIGDY nie wraca w API
  seq: number;                   // kolejność na kursie, z atomowego licznika waitlist_state.seq; nigdy się nie zmienia
  status: "waiting" | "offered" | "done" | "missed" | "left";
  active: boolean;               // true dla waiting i offered — ustawiane w tym samym update co status
  joinedAt: Date;
  updatedAt: Date;
  reservationId?: string;        // od offered: rezerwacja oferty (hex ObjectId)
  seatId?: string;               // od offered
  offerExpiresAt?: Date;         // = expiresAt rezerwacji oferty
  missedReason?: "expired" | "undeliverable" | "departed";
  offerEmail?: {                 // mail z ofertą (karta C) — jak ticketEmail w E3
    status: "sending" | "sent" | "retry" | "failed" | "bounced";
    attempts: number;
    resendId?: string;
    lastError?: string;          // tylko do logów, nigdy w API
    at: Date;
  };
};
```

Przejścia statusu — każde jednym atomowym `findOneAndUpdate` z warunkiem na obecny status:

| Przejście | Kto (funkcja) | Warunek |
|---|---|---|
| (brak) → `waiting` | A `joinWaitlist` | kurs wyprzedany i nie odjechał; brak aktywnego zapisu tego e-maila na kursie (unikalny indeks) |
| `waiting` → `left` | A `leaveWaitlist` | `status: "waiting"` |
| `waiting` → `offered` | B `processWaitlist` | pod blokadą kursu, po wstawieniu rezerwacji z tym `waitlistId` |
| `offered` → `done` | B `processWaitlist` | rezerwacja oferty `paid` |
| `offered` → `missed` (`expired`) | B `processWaitlist` | rezerwacja nieopłacona i nieważna: `expired`, `active: false` albo `expiresAt` minęło ponad 10 s temu (D27) |
| `offered` → `missed` (`undeliverable`) | B `markOfferUndeliverable` (woła C) | rezerwacja nieopłacona (D29) |
| `offered` → `left` | B `cancelOffer` (woła A przy `DELETE`) | rezerwacja nieopłacona (D30) |
| `waiting` → `missed` (`departed`) | B `processWaitlist` | kurs odjechał |

- **Pozycja w kolejce:** dla `waiting` = 1 + liczba zapisów `waiting` na tym kursie z mniejszym `seq`; dla pozostałych statusów `null`.
- Zapis po `left` / `missed` / `done` może zapisać się ponownie — dostaje nowy `waitlistId` i trafia na koniec kolejki.

Indeksy (`ensureIndexes()`):
- UNIKALNY `{ eventId: 1, email: 1 }` z `partialFilterExpression: { active: true }` — jeden aktywny zapis e-maila na kurs (Z60),
- UNIKALNY `{ eventId: 1, seq: 1 }`,
- `{ eventId: 1, status: 1, seq: 1 }` — pierwsza osoba w kolejce i pozycja,
- `{ active: 1, eventId: 1 }` — zegar szuka kursów z kolejką,
- `{ "offerEmail.resendId": 1 }` z `partialFilterExpression: { "offerEmail.resendId": { $type: "string" } }` — webhook Resend.

### [E4] Kolekcja `waitlist_state`

`{ _id: <eventId>, seq: number, lockUntil?: Date }` — licznik kolejności (`$inc` przy każdym zapisie, `upsert`) i blokada przetwarzania kursu (D26): przejęcie to `findOneAndUpdate({ _id, $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lt: teraz } }] }, { $set: { lockUntil: teraz + 15 s } })`. Zwolnienie: `$unset` po skończeniu (w `finally`). Funkcja, która padła, zostawia blokadę najwyżej na 15 s.

### [E4] Kolekcja `resend_events`

`{ _id: <svix-id>, type, emailId, outcome: "offer_undeliverable" | "ticket_bounced" | "unmatched" | "ignored", receivedAt }` — log webhooków Resend i ochrona przed podwójnym przetworzeniem (Resend ponawia). `unmatched` = odbicie maila, którego `resendId` jeszcze nie zapisaliśmy (webhook szybszy niż nasz zapis); `sendOfferEmail` po zapisaniu `resendId` sprawdza tę kolekcję i stosuje odbicie (Z67). Indeks `{ emailId: 1 }`.

### [E5] Kolekcja `partners`

`{ _id: "partner-a", name: "Partner A", keyHash: <sha256 hex klucza>, keyLast4: "9f3c", active: true, createdAt, rotatedAt? }` — indeks UNIKALNY `{ keyHash: 1 }`. Uwierzytelnienie: format klucza (`^knd_test_[0-9a-f]{32}$`, inaczej `401` bez zapytania do bazy) → `findOne({ keyHash: sha256(klucz), active: true })`. Porównanie hashy robi indeks — klucz w czystej postaci nigdy nie trafia do bazy ani logów. Tworzy i zmienia tylko `scripts/partner-keys.ts`.

### [E5] Limit partnera (kolekcja `rate_limits`)

Dokument `{ _id: "partner:<partnerId>", hits: Date[], expiresAt }` — znaczniki czasu przyjętych żądań z ostatnich 60 s (najwyżej 60). Jedno atomowe `findOneAndUpdate` z pipeline'em (`upsert`): odfiltruj `hits` starsze niż `teraz − 60 s` → jeśli zostało < 60, dopisz `teraz` i przepuść; inaczej odmowa i `Retry-After = ceil((najstarszy + 60 s − teraz) / 1 s)`. `expiresAt` = ostatni hit + 60 s (TTL z Etapu II sprząta). Błąd Mongo → przepuszczamy i `console.error` (jak D7).

### [E5] Kolekcja `partner_idempotency`

`{ _id: "<partnerId>:<sha256(Idempotency-Key)>", partnerId, requestHash, status: "pending" | "done", response?: { status: number; body: unknown }, lockUntil: Date, createdAt, expiresAt }` — `expiresAt` = `createdAt + 24 h`, indeks TTL. Zajęcie: `insertOne` `pending` z `lockUntil = teraz + 30 s`; `E11000` → odczyt: inny `requestHash` → `400 IDEMPOTENCY_KEY_REUSED`; `done` → powtórka zapisanej odpowiedzi; `pending` z `lockUntil > teraz` → `409 IDEMPOTENCY_IN_PROGRESS`; `pending` po `lockUntil` (funkcja padła) → atomowe przejęcie i wykonanie od nowa (D6 i tak odda tę samą rezerwację). Wynik niezapisywany (D39) → usunięcie dokumentu `pending`.

### [E5] Kolekcja `partner_webhooks`

`{ _id: "wh_<32 hex>", partnerId, url, secret: "whsec_<64 hex>", active: boolean, createdAt, disabledAt? }` — indeks `{ partnerId: 1, active: 1 }`. `secret` nigdy nie wraca w API poza odpowiedzią `201`.

### [E5] Kolekcja `partner_events` (outbox)

`{ _id: "evt_<32 hex>", partnerId, reservationId, type: "ticket.purchased" | "reservation.expired", createdAt, body: string }` — `body` to gotowy JSON `{ id, type, createdAt, data }` wysyłany przy każdej próbie. Indeks UNIKALNY `{ reservationId: 1, type: 1 }` (D41). `data`:
- `ticket.purchased`: `{ reservationId, eventId, seatId, code, amount, paidAt, channel, paidWith: "partner" | "customer" }` (`partner` = potwierdzenie D38, `customer` = użytkownik zapłacił przez link z MCP),
- `reservation.expired`: `{ reservationId, eventId, seatId, expiresAt, channel }`.
Bez e-maila i imienia klienta (Z89).

### [E5] Kolekcja `webhook_deliveries`

`{ _id: ObjectId, eventId, webhookId, partnerId, status: "pending" | "sending" | "delivered" | "failed" | "cancelled", attempts, nextAttemptAt, lockUntil?, lastStatus?: number, lastError?: string, deliveredAt? }` — indeksy UNIKALNY `{ eventId: 1, webhookId: 1 }` i `{ status: 1, nextAttemptAt: 1 }`. Próba: atomowe `pending` z `nextAttemptAt ≤ teraz` (albo `sending` z `lockUntil < teraz`) → `sending`, `lockUntil = teraz + 30 s`, `attempts + 1`; potem `delivered` albo `pending` z następnym terminem (D42) albo `failed`. `lastError` tylko do diagnozy, nigdy w API.

### [E2] Kolekcja `stripe_events`

`{ _id: <event.id "evt_...">, type, reservationId?, outcome: "paid" | "refunded" | "ignored", receivedAt }`. Log i ochrona przed podwójnym przetworzeniem tego samego zdarzenia (Stripe ponawia webhooki).

### [E2] Kolekcja `rate_limits`

`{ _id: "<bucket>:<ip>:<numer okna>", count, expiresAt }` + indeks TTL na `expiresAt`. Tworzy ją `src/lib/rateLimit.ts`.

### Kod biletu

- 8 znaków z alfabetu `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, format `XXXX-XXXX`, z `crypto.randomBytes`. **[E2]** Generowany w chwili potwierdzenia płatności.

## §3. API

Wszystkie odpowiedzi to JSON. Daty to ISO stringi, kwoty to grosze (liczby całkowite). 2xx = sukces, 4xx = odmowa z komunikatem, 5xx = błąd serwera.

| Metoda i ścieżka | Sukces | Błędy |
|---|---|---|
| `GET /api/events` | `200` `TrainEvent[]` (z `price`) posortowane po `startsAt`; **[E4]** zawiera kurs `waitlist-test` z dokładnie dwoma miejscami | `500` |
| `GET /api/events/:id` | `200` `{ event, takenSeats }` (`event.price`), **[E4]** + `soldOut` (D24) | `404 EVENT_NOT_FOUND` |
| **[E4]** `POST /api/events/:id/waitlist` body `{ email, customerName }` | `201` `{ waitlistId, position }` (`position` od 1); powtórzony zapis tego samego e-maila (aktywny) → `200` z tym samym `waitlistId` i aktualną pozycją | `400 VALIDATION_ERROR`, `404 EVENT_NOT_FOUND`, `409 EVENT_NOT_SOLD_OUT`, `409 EVENT_DEPARTED`, `409 WAITLIST_FULL`, `429 RATE_LIMITED` |
| **[E4]** `GET /api/waitlist/:id` | `200` `{ waitlistId, eventId, status, position, reservationId?, offerExpiresAt? }` — `position` liczba dla `waiting`, inaczej `null`; `reservationId` dla `offered` i `done`; `offerExpiresAt` dla `offered` | `404 WAITLIST_NOT_FOUND`, `429 RATE_LIMITED` |
| **[E4]** `DELETE /api/waitlist/:id` | `200` — ta sama odpowiedź co `GET`, po wypisaniu `status: "left"` (D30) | `404 WAITLIST_NOT_FOUND`, `409 ALREADY_PAID`, `429 RATE_LIMITED` |
| `POST /api/reservations` body `{ eventId, seatId, customerName, email }` | `201` `{ reservationId, expiresAt, amount }`; **[E2]** powtórzone identyczne → `200` z tą samą rezerwacją | `400 VALIDATION_ERROR`, `400 INVALID_SEAT`, `404 EVENT_NOT_FOUND`, `409 SEAT_TAKEN`, `409 EVENT_DEPARTED`, **[E2]** `429 RATE_LIMITED` |
| **[E2]** `POST /api/reservations/:id/checkout`, **[E3]** body opcjonalne `{ points }` | `200` `{ url, pointsUsed, cardAmount }` — strona płatności Stripe na `cardAmount` (ponownie: ten sam `url`) | `404 RESERVATION_NOT_FOUND`, `410 RESERVATION_EXPIRED`, `409 ALREADY_PAID`, `429 RATE_LIMITED`, `503 PAYMENT_UNAVAILABLE`, **[E3]** `400 VALIDATION_ERROR` (zły `points`), `400 POINTS_OVER_LIMIT`, `409 INSUFFICIENT_POINTS`, `409 POINTS_LOCKED`, `409 LOYALTY_BUSY`, `503 LOYALTY_UNAVAILABLE`, **[E5]** `409 PARTNER_RESERVATION` (rezerwacja z API partnera, D38) |
| **[E3]** `GET /api/loyalty?email=…` | `200` `{ email, points }` — saldo (e-mail po normalizacji D13); e-mail bez karty → `points: 1000` | `400 VALIDATION_ERROR`, `429 RATE_LIMITED`, `503 LOYALTY_UNAVAILABLE` |
| **[E3]** `GET /api/reservations/:id/points` | `200` `{ balance, maxPoints, pointsUsed, locked }` — podpowiedź do pola „Użyj punktów” (e-mail z rezerwacji, nie z URL) | `404 RESERVATION_NOT_FOUND`, `429 RATE_LIMITED`, `503 LOYALTY_UNAVAILABLE` |
| **[E3]** `GET /api/cron/settle` (nagłówek `Authorization: Bearer <CRON_SECRET>`) | `200` `{ refunded, earned, emails }` — dzienne domknięcie zaległych zwrotów, naliczeń i maili | `401` bez poprawnego sekretu |
| **[E4]** `GET /api/cron/waitlist` (nagłówek `Authorization: Bearer <CRON_SECRET>`) | `200` `{ events, offered, missed, emails }` — przebieg kolejek wszystkich kursów z aktywnymi zapisami i zaległe maile z ofertą (zegar co minutę) | `401` bez poprawnego sekretu |
| **[E4]** `POST /api/webhooks/resend` (surowe body + nagłówki `svix-*`) | `200` `{ received: true }` | `400 INVALID_SIGNATURE`; `500` przy błędzie po naszej stronie (Resend ponowi) |
| **[E5]** `GET /api/partner/v1/events`, `GET /api/partner/v1/events/:id` | to samo co publiczne `GET /api/events` i `GET /api/events/:id` (z `soldOut`) | `401 UNAUTHORIZED`, `404 EVENT_NOT_FOUND`, `429 RATE_LIMITED` — format D35 |
| **[E5]** `POST /api/partner/v1/reservations` body `{ eventId, seatId, customerName, email }`, opcjonalny nagłówek `Idempotency-Key` | `201` `{ reservationId, expiresAt }`; identyczne powtórzenie tego partnera → `200` z tą samą rezerwacją (D6, D37); powtórka z tym samym `Idempotency-Key` → zapisana odpowiedź + `Idempotent-Replayed: true` (D39) | `400 VALIDATION_ERROR`, `400 INVALID_SEAT`, `400 IDEMPOTENCY_KEY_REUSED`, `401`, `404 EVENT_NOT_FOUND`, `409 SEAT_TAKEN`, `409 EVENT_DEPARTED`, `409 PARTNER_HOLD_LIMIT`, `409 IDEMPOTENCY_IN_PROGRESS`, `429` |
| **[E5]** `POST /api/partner/v1/reservations/:id/confirm` | `200` `{ code }` — sprzedaż bez płatności (D38); ponownie → ten sam `code` | `401`, `404 RESERVATION_NOT_FOUND` (też cudza), `410 RESERVATION_EXPIRED`, `409 ASSISTANT_RESERVATION`, `429` |
| **[E5]** `GET /api/partner/v1/reservations/:id` | `200` `{ reservationId, eventId, seatId, status, expiresAt, code? }` — `status` jak w Etapie II (`held` / `paid` / `expired`, wyliczony), `code` tylko dla `paid` | `401`, `404 RESERVATION_NOT_FOUND`, `429` |
| **[E5]** `POST /api/partner/v1/webhooks` body `{ url }` | `201` `{ webhookId, secret }` (D43) | `400 VALIDATION_ERROR`, `401`, `409 WEBHOOK_LIMIT`, `429` |
| **[E5]** `DELETE /api/partner/v1/webhooks/:id` | `200` `{ webhookId, active: false }`; ponownie → `200` | `401`, `404 WEBHOOK_NOT_FOUND`, `429` |
| **[E5]** inna ścieżka pod `/api/partner/v1/` | — | `404 NOT_FOUND` w formacie D35 (po uwierzytelnieniu i limicie) |
| **[E5]** nieobsługiwana metoda na endpoincie partnera (np. `GET /api/partner/v1/webhooks`) | — | `405 METHOD_NOT_ALLOWED` w formacie D35 z nagłówkiem `Allow` (po uwierzytelnieniu i limicie) |
| **[E5]** Zdarzenie do partnera | `POST` na `url` webhooka, body `{ id, type, createdAt, data }`, `type` = `ticket.purchased` albo `reservation.expired`, nagłówki `X-Timestamp`, `X-Signature` (D42); partner odpowiada `2xx`, gdy przyjął | — |
| **[E5]** `POST /api/mcp` (oraz `GET`/`DELETE` wymagane przez transport) | serwer MCP (Streamable HTTP) z narzędziami `search_events`, `get_seats`, `reserve_seat` (zwraca `reservationId`, `expiresAt`, `paymentUrl`), `get_reservation` (D44) | `401` bez klucza, `429` po limicie (format D35) |
| **[E5]** `GET /api/cron/partner-events` (nagłówek `Authorization: Bearer <CRON_SECRET>`) | `200` `{ events, delivered, failed }` — zbiera brakujące zdarzenia i wysyła zaległe dostawy (zegar co minutę) | `401` bez poprawnego sekretu |
| **[E2]** `POST /api/webhooks/stripe` (surowe body + nagłówek `Stripe-Signature`) | `200` `{ received: true }` | `400 INVALID_SIGNATURE`; `500` przy błędzie po naszej stronie (Stripe ponowi) |
| `GET /api/reservations/:id` | `200` `{ reservationId, eventId, seatId, customerName, status, amount, expiresAt, serverNow, code?, event }`, **[E3]** + `pointsUsed` (liczba, 0 bez punktów), `cardAmount` (`amount − pointsUsed`), `pointsEarned` (liczba po opłaceniu, wcześniej `null`), **[E4]** + `fromWaitlist` (`true` dla oferty z listy oczekujących), **[E5]** + `partnerSale` (`true` dla rezerwacji z API partnera — strona nie pokazuje „Zapłać”) | `404 RESERVATION_NOT_FOUND` |
| `GET /api/tickets/:code` | `200` `{ code, seatId, customerName, amount, paidAt, event }`, **[E3]** + `pointsUsed`, `cardAmount`, `pointsEarned` — tylko opłacone | `404 TICKET_NOT_FOUND` |
| `POST /api/reservations/:id/purchase` (zgodność z Etapem I, D5) | `200` `{ code }` gdy `paid` | `402 PAYMENT_REQUIRED` gdy `held`, `410 RESERVATION_EXPIRED`, `404 RESERVATION_NOT_FOUND` |

Szczegóły:
- **Walidacja rezerwacji (bez zmian):** pola muszą być stringami (`typeof`), `customerName` 1–100 znaków bez znaków sterujących, `email` max 254 i regex, `eventId`/`seatId` max 100, body > 10 kB → 400.
- **[E2] Idempotencja rezerwacji (D6):** gdy miejsce trzyma aktywna rezerwacja z tym samym `eventId`, `seatId`, `customerName` (po trim) i `email` (po trim, bez wielkości liter) → `200 { reservationId, expiresAt, amount }` tej rezerwacji. Dotyczy wywołań po kolei i równoległych (przegrany insert z E11000 sprawdza, czyja jest blokująca rezerwacja). Inna osoba → `409 SEAT_TAKEN` jak dotąd.
- **[E2] `amount`** = `event.price` w chwili rezerwacji. Do Stripe idzie zawsze `amount` z bazy, nigdy kwota od klienta.
- **[E2] Checkout:**
  - kwota i opis z rezerwacji, `currency: "pln"`, `client_reference_id = reservationId`, `metadata.reservationId`, `customer_email`, `locale: "pl"`, idempotency key `checkout-<reservationId>`,
  - `success_url = APP_URL + "/payment/success?reservationId=<id>"`, `cancel_url = APP_URL + "/payment/cancel?reservationId=<id>"`,
  - jeśli rezerwacja ma już `payment.url`, wraca ten sam `url` bez wołania Stripe.
- **[E2] Webhook (D8):**
  - podpis weryfikujemy przez `stripe.webhooks.constructEvent(await req.text(), signature, STRIPE_WEBHOOK_SECRET)`; zły albo brak podpisu → `400`, nic się nie zmienia,
  - obsługujemy `checkout.session.completed` (gdy `payment_status === "paid"`) i `checkout.session.async_payment_succeeded`; inne typy → `200` i ignorujemy,
  - przyjęcie płatności to jedno atomowe `findOneAndUpdate({ _id, status: "held", active: true, expiresAt > event.created − 10 s })` → `paid` + `code` + `paidAt` + `payment.paymentIntentId`,
  - **[E3]** kwota w warunku to `cardAmount` (gdy brak — `amount`); to samo przejście zapisuje `pointsEarned = pointsEarnedFor(cardAmount)` i `loyalty.earn: { status: "pending" }`, a po odpowiedzi rusza naliczenie punktów i mail (§6),
  - **[E3]** zwrot pieniędzy za płatność rezerwacji z `spend: done`, która nie jest `paid`, woła też `settleLoyalty` (zwrot punktów, Z40),
  - nie trafiło (rezerwacja wygasła i zwolniona, już opłacona inną sesją, zła kwota albo waluta) → `refunds.create({ payment_intent })` z idempotency key `refund-<sessionId>` i wpis w `payment.refunds`,
  - to samo zdarzenie drugi raz → `200` bez zmian (`stripe_events`).
- **[E2] `GET /api/reservations/:id`:** `status` wyliczony (`held` po `expiresAt` → `"expired"`). Gdy rezerwacja jest `held`, ma `payment.sessionId` i jeszcze nie wygasła, serwer pyta Stripe o sesję. Jeśli jest opłacona, przyjmuje płatność tą samą funkcją co webhook (strona powrotu nie czeka wtedy na spóźniony webhook). Odrzucenia i zwroty robi tylko webhook.
- **[E2] Limit ruchu (D7):** klucz to IP z `x-real-ip`, potem pierwszy adres z `x-forwarded-for`, a gdy brak obu: `"local"`. Okno stałe: `RATE_LIMIT_MAX` żądań na `RATE_LIMIT_WINDOW_SECONDS`. Po przekroczeniu `429` + `Retry-After: <sekundy do końca okna>`. Limit sprawdzamy **przed** walidacją, więc liczą się też złe żądania.
- Zły `:id` (nie `^[0-9a-f]{24}$`, `%7B%7D`, bardzo długi) → `404`, nigdy `500`. Zepsute `%`-kodowanie odrzuca Next.js (`400` HTML) — świadomie zostawiamy.

### [E3] Punkty — szczegóły

Stałe i rachunki są w jednym miejscu, `src/lib/points.ts` (lider): `WELCOME_POINTS = 1000`, `POINTS_PER_ZLOTY = 10`, `maxPointsFor(amount) = floor(amount / 2)`, `pointsEarnedFor(cardAmount) = floor(cardAmount / 100) × 10`. Przykład pociągu: cena 8900, nowy klient wydaje 1000 → `cardAmount` 7900, `pointsEarned` 790.

**Walidacja `points` w checkoucie (D22):**
- body puste, `{}` albo bez pola `points` → jak `points: 0`; body to nie obiekt JSON albo > 10 kB → `400 VALIDATION_ERROR`,
- `points` musi być liczbą całkowitą `0 ≤ points` (`Number.isSafeInteger`). String, ułamek, ujemna, `NaN`, `null`, obiekt → `400 VALIDATION_ERROR`,
- `points > maxPointsFor(amount)` → `400 POINTS_OVER_LIMIT`, bez wołania Voucherify,
- inne pola body (np. `amount`) ignorujemy.

**Checkout z punktami (karta B, D15–D16) — kolejność:**
1. limit ruchu, potem rezerwacja jak w Etapie II (`404/410/409 ALREADY_PAID`),
2. rezerwacja ma już `payment` → `points` brak albo równe `pointsUsed` → ten sam `url`; inne → `409 POINTS_LOCKED`,
3. `points = 0` → `pointsUsed: 0`, `cardAmount: amount`, sesja Stripe jak w Etapie II. **Voucherify nie jest wołany.**
4. `points > 0` → atomowe zajęcie `loyalty.spend` (`pending`, zapisuje `pointsUsed` i `cardAmount`; warunek: `held`, ważna, bez `payment`, `spend` brak/`retry`/`failed`). Przegrany z tą samą liczbą punktów czeka do 8 s, aż zwycięzca skończy, i dostaje ten sam `url`; z inną → `409 POINTS_LOCKED`,
5. blokada e-maila w `loyalty_members.spendLockUntil` (15 s); zajęta → `409 LOYALTY_BUSY` „Spróbuj za chwilę” i `spend` wraca na `retry`,
6. świeże saldo z Voucherify (karta zakładana przy pierwszym użyciu, D14). `saldo < points` → `409 INSUFFICIENT_POINTS`, `spend: failed`, `pointsUsed` i `cardAmount` czyszczone,
7. pobranie punktów: `points: −pointsUsed`, `reason: "spend-<reservationId>"`, **czekamy na `APPROVED`** (§3, „Operacje na punktach”) → `spend: done`; `REJECTED` (portfel nie pozwala zejść poniżej zera) → `409 INSUFFICIENT_POINTS`, `spend: failed`; wciąż `PENDING` po ~4 s → `spend: retry` i `503 LOYALTY_UNAVAILABLE`. Na końcu zwolnienie blokady,
8. sesja Stripe na `cardAmount`, metadata dodatkowo `pointsUsed`. Opis pozycji: „Wagon 1, miejsce 5 · … · punkty: −10,00 zł”. Błąd Stripe → `503 PAYMENT_UNAVAILABLE`, punkty zostają pobrane (`spend: done`), a ponowne „Zapłać” tworzy sesję bez ponownego pobrania. Jeśli klient nie zapłaci, punkty wracają przy wygaśnięciu (D17).

**Operacje na punktach (Voucherify v2 nie ma kluczy idempotencji, a zmiany są asynchroniczne):**
- endpointy (`{p}` = `VOUCHERIFY_PROGRAM_ID`): członkostwo z saldem `GET /v2/loyalties/programs/{p}/memberships/{encodeURIComponent(email)}?identification_type=customer_source_id` (e-mail zawsze kodowany — `+` w `delivered+jan@resend.dev`!; `404` = brak; saldo w `cards[].card.balance.points` karty z naszym portfelem), zmiana punktów `POST /v2/loyalties/programs/{p}/members/{memberId}/cards/{cardId}/points` z `{ points, reason }` → transakcja `lctx_…`, lista transakcji karty `GET …/cards/{cardId}/transactions` (filtry po `id` i `created_at`, `reason` w `details.reason`),
- **`reason` jest naszym identyfikatorem operacji i jest unikalny:** `spend-<reservationId>`, `refund-<reservationId>`, `earn-<reservationId>`, `welcome-<email>`,
- **pobranie punktów i punkty powitalne** czekamy do `APPROVED`: odpytujemy transakcję po `id` (np. po 0,5 / 1 / 1,5 s, najwyżej ~4 s). **Dodanie punktów** (zwrot, naliczenie) uznajemy za zrobione, gdy Voucherify przyjął żądanie (`2xx` z `lctx_…`) — dodania portfel nie odrzuca,
- **przed każdym ponowieniem** (krok `retry` albo `pending` starszy niż 2 min) szukamy na liście transakcji karty naszego `reason` z ostatnich 24 h. Jest `APPROVED`/`PENDING`/`PROCESSING` → operacja już poszła, nie wysyłamy drugi raz (dla pobrania czekamy na wynik). Jest `REJECTED` albo brak → wysyłamy ponownie,
- timeout albo zerwane połączenie przy `POST` = nie wiadomo, czy doszło → od razu takie samo sprawdzenie po `reason`. Pobranie punktów bez pewności → `spend: retry` i `503 LOYALTY_UNAVAILABLE` (klient klika jeszcze raz, a sprawdzenie po `reason` nie pozwoli pobrać dwa razy).

**Zwrot punktów — `settleLoyalty` (D17, karta A):**
- dotyczy rezerwacji z `loyalty.spend.status: "done"`, która nie jest `paid` i jest zamknięta (`active: false`) albo minęło 30 s od `expiresAt` (D8 przyjmuje płatność do 10 s po czasie — 30 s to zapas),
- jedno atomowe `findOneAndUpdate` ustawia `status: "expired"`, `active: false` i `loyalty.refund: pending`. Od tej chwili `acceptPayment` jej nie opłaci (warunek `held` + `active`), a spóźniona płatność dostaje zwrot pieniędzy jak w Etapie II,
- potem `+pointsUsed` na kartę (`reason: "refund-<id>"`) → `refund: done`,
- wołają ją: `GET /api/reservations/:id` (ta rezerwacja), `GET /api/loyalty` i `GET /api/reservations/:id/points` (wszystkie rezerwacje tego e-maila, **przed** odczytem salda — klient od razu widzi oddane punkty), webhook po zwrocie pieniędzy za spóźnioną płatność, `/api/cron/settle` (wszystkie zaległe). Wywołanie Voucherify przez `after()`, z wyjątkiem odczytu salda, który czeka na zwrot, żeby pokazać właściwą liczbę.

**Punkty za zakup — `earnForPurchase` (D18, karta A):** `acceptPayment` w tym samym atomowym przejściu do `paid` zapisuje `pointsEarned` i `loyalty.earn: pending`. Po odpowiedzi (`after()`) `+pointsEarned` na kartę (`reason: "earn-<id>"`), karta zakładana przy pierwszym użyciu z 1000 powitalnymi. Błąd → `retry`; ponawia `GET /api/reservations/:id`, `GET /api/loyalty` tego e-maila i cron. `pointsEarned` w API jest od razu po opłaceniu, niezależnie od tego, czy Voucherify już je zapisał.

**Mail z biletem — `sendTicketEmail` (D19, karta C):** po przyjęciu płatności (webhook i synchronizacja w GET) przez `after()`. Atomowe zajęcie `ticketEmail` (brak/`retry` → `sending`), potem Resend z `Idempotency-Key: ticket-<reservationId>`. Sukces → `sent` + `resendId`. `429`/`5xx`/sieć → `retry` (ponawia GET rezerwacji i cron, najwyżej 5 prób). `4xx` (np. `403` dla adresu spoza testowych) → `failed`, bez ponawiania. Treść: kod biletu, kurs, odjazd (Europe/Warsaw), wagon i miejsce, pasażer, „Zapłacono kartą: 79,00 zł”, „Zapłacono punktami: 1000 pkt (10,00 zł)”, „Zebrane punkty: 790”, link `APP_URL/reservations/<kod>`. Wszystkie dane klienta w HTML przez escape (Z48). Wersja `text` obok `html`.

**`GET /api/loyalty`:** limit ruchu (kubełek `loyalty`, D7), walidacja e-maila jak w rezerwacji (`400`), normalizacja D13, `settleLoyalty` dla tego e-maila, potem saldo: karta `ready` → Voucherify (albo pamięć podręczna, jeśli młodsza niż 30 s); `absent` sprawdzone w ciągu 10 min → 1000 bez wołania Voucherify; brak wpisu → jedno wyszukanie karty klienta w Voucherify. Odpowiedź zawiera tylko `email` i `points`.

**Budżet wywołań Voucherify (100/h na projekt w sandboxie):**

| Sytuacja | Wywołania |
|---|---|
| saldo nowego e-maila (`GET /api/loyalty`) | 1, potem 10 min z pamięci |
| saldo znanego klienta | 1, potem 30 s z pamięci |
| zakup bez punktów — nowy klient | 0 przy „Zapłać”; po zapłacie ~5 (klient, członek, +1000, sprawdzenie +1000, +punkty) |
| zakup bez punktów — znany klient | 0 przy „Zapłać”; po zapłacie 1 |
| zakup z punktami — nowy klient | ~9 (saldo, klient, członek, +1000 i sprawdzenie, pobranie i 1–2 sprawdzenia, +punkty) |
| zakup z punktami — znany klient | ~4–5 |

Czyli kilkanaście zakupów na godzinę na cały zespół i CEO — dlatego lokalnie `memory`, a atak na produkcji ma budżet wywołań. `429` od Voucherify traktujemy jak niedostępność (D20) i zapisujemy czas z `Retry-After` / `X-Rate-Limit-Retry`; do tej chwili nie wołamy Voucherify wcale (pamiętane w procesie i w `loyalty_members` pod `_id: "__rate_limit__"`).

**Limit ruchu [E3]:** kubełki `reservations`, `checkout` jak w Etapie II, nowy `loyalty` dla `GET /api/loyalty` i `GET /api/reservations/:id/points` (40 / 10 s / IP). Cron i webhook bez limitu.

### [E4] Lista oczekujących — szczegóły

**Zapis — `POST /api/events/:id/waitlist` (karta A), kolejność:**
1. limit ruchu (kubełek `waitlist`, 40 / 10 s / IP — wspólny dla `POST`, `GET` i `DELETE` listy), przed walidacją,
2. walidacja jak w rezerwacji: body to obiekt JSON ≤ 10 kB, `email` i `customerName` to stringi, `customerName` 1–100 znaków bez znaków sterujących, `email` ≤ 254 znaki i ten sam regex; e-mail po normalizacji D13 → `400 VALIDATION_ERROR`,
3. kurs: brak → `404 EVENT_NOT_FOUND`, odjechał → `409 EVENT_DEPARTED`,
4. `processWaitlist(eventId)` (B), potem `soldOut` (D24); nie wyprzedany → `409 EVENT_NOT_SOLD_OUT`,
5. aktywny zapis tego e-maila na kursie → `200` z jego `waitlistId` i pozycją,
6. aktywnych zapisów na kursie ≥ 200 → `409 WAITLIST_FULL`,
7. `seq` z `waitlist_state` (`$inc`, `upsert`), wstawienie `waiting`; `E11000` na `{ eventId, email }` (równoległy zapis tego samego e-maila) → odczyt zwycięzcy → `200`. Sukces → `201 { waitlistId, position }`.

**Odczyt — `GET /api/waitlist/:id` (karta A):** limit ruchu → id musi pasować do `^[0-9a-f]{32}$` (inaczej `404`, nigdy `500`) → zapis → `processWaitlist(entry.eventId)` → ponowny odczyt → odpowiedź z jawnej listy pól (bez e-maila i imienia).

**Wypisanie — `DELETE /api/waitlist/:id` (karta A, D30):** limit ruchu → id → `waiting` → `left` atomowo; `offered` → `cancelOffer(id)` (B), które zwraca `"left"` albo `"done"` (rezerwacja zdążyła się opłacić → `409 ALREADY_PAID`); `done` → `409 ALREADY_PAID`; `left`/`missed` → `200` bez zmian. Potem `processWaitlist(eventId)`, żeby zwolnione miejsce od razu dostała następna osoba.

**Przebieg kolejki — `processWaitlist(eventId)` (karta B, D26–D28):** przejmuje blokadę kursu; zajęta → `{ skipped: true }` od razu. Pod blokadą, po kolei:
1. kurs odjechał → wszystkie `waiting` → `missed` (`departed`); koniec,
2. każdy `offered`: rezerwacja `paid` → `done`; nieopłacona i nieważna (D27) → `missed` (`expired`),
3. wolne miejsca = miejsca kursu bez aktywnej rezerwacji, która jest `paid` albo ma `expiresAt > teraz − 10 s` (D27), w kolejności `event.seats`,
4. dla każdego wolnego miejsca, dopóki ktoś czeka: pierwszy `waiting` (najmniejszy `seq`) → `releaseExpired(eventId, seatId)` → wstawienie rezerwacji (`held`, `amount = event.price`, e-mail i imię z zapisu, `expiresAt = min(teraz + TTL, odjazd)`, `waitlistId`) → zapis `waiting` → `offered` z `reservationId`, `seatId`, `offerExpiresAt`. Gdy zapis zdążył zmienić status (np. `left`), świeżo wstawiona rezerwacja jest od razu zamykana (`expired`, `active: false`) i bierzemy następną osobę. `E11000` na miejscu → miejsce zajęte, następne miejsce. `E11000` na `waitlistId` → rezerwacja już jest (przerwany przebieg) → tylko przejście do `offered`,
5. dla każdej nowej oferty `runAfterResponse("waitlist:offer", () => sendOfferEmail(waitlistId))` (C),
6. zwolnienie blokady (`finally`). Zwraca `{ offered, missed, done, skipped }`.

Błędy w środku `processWaitlist` łapie i loguje sama (zwraca `skipped: true`) — awaria kolejki nie może zepsuć `GET /api/events/:id` ani rezerwacji. Kurs bez aktywnych zapisów kończy się na jednym `countDocuments` bez przejmowania blokady.

**Zamknięcie oferty (karta B):** `cancelOffer(waitlistId)` i `markOfferUndeliverable(waitlistId, reason)` najpierw zamykają rezerwację oferty jednym `findOneAndUpdate({ _id, status: "held" }, { status: "expired", active: false })`. Trafiło → zapis `offered` → `left` / `missed`. Nie trafiło, bo rezerwacja jest `paid` → zapis `done`. Spóźniona płatność za zamkniętą ofertę dostaje zwrot pieniędzy (D8), a pobrane punkty wracają przez `settleLoyalty` (D17). Na końcu `processWaitlist(eventId)`.

**Mail z ofertą — `sendOfferEmail(waitlistId)` (karta C, D29):**
- tylko dla zapisu `offered` z `offerExpiresAt > teraz`; atomowe zajęcie `offerEmail` (brak / `retry` / `sending` starsze niż 2 min → `sending`, `attempts + 1`),
- Resend z `Idempotency-Key: offer-<reservationId>` i `tags: [{ name: "kind", value: "offer" }, { name: "waitlist_id", value: <waitlistId> }]`, do e-maila z zapisu,
- temat „Zwolniło się miejsce — <pociąg> <relacja>, zapłać do <HH:MM>”. Treść: nazwa kursu, odjazd (Europe/Warsaw), wagon i miejsce (`seatLabel`), cena, „Miejsce czeka na Ciebie do 14:32”, link `APP_URL/reservations/<reservationId>`, „Możesz zapłacić częściowo punktami”. Dane klienta przez escape (Z48), wersja `text` obok `html`,
- `2xx` → `sent` + `resendId`, potem sprawdzenie `resend_events` z `outcome: "unmatched"` dla tego `resendId` (odbicie szybsze niż nasz zapis) → `markOfferUndeliverable`; `409` idempotencji → `sent`; `429` / `5xx` / sieć → `retry` (do 5 prób, ponawia zegar i odczyty, dopóki oferta ważna), po 5 → `failed` i `markOfferUndeliverable(…, "failed")`; inne `4xx` (np. `403` adres spoza testowych) → `failed` i `markOfferUndeliverable(…, "failed")`; brak klucza → `failed` + `console.error`, bez `markOfferUndeliverable` (to awaria konfiguracji, nie adresu). Nigdy nie rzuca,
- provider `log` (D21): `console.log` tematu i tekstu, `sent` z `resendId: "log"`.

**Webhook Resend — `POST /api/webhooks/resend` (karta C, D31):**
- surowe body (`await req.text()`, > 1 MB → `400`), podpis Svix: treść `<svix-id>.<svix-timestamp>.<body>`, HMAC-SHA256 kluczem z base64 po zdjęciu prefiksu `whsec_`, wynik base64 porównany stałoczasowo z każdym `v1,<podpis>` z nagłówka `svix-signature` (oddzielone spacjami); znacznik czasu dalej niż ±5 min → `400`; brak sekretu w env → `400` + `console.error`,
- `svix-id` już w `resend_events` → `200` bez zmian,
- `email.bounced` / `email.failed`: zapis po tagu `waitlist_id` albo po `offerEmail.resendId = data.email_id` → `offerEmail.status: "bounced"` i `markOfferUndeliverable(waitlistId, "bounced")` (outcome `offer_undeliverable`); rezerwacja z `ticketEmail.resendId = data.email_id` → `ticketEmail.status: "bounced"` (outcome `ticket_bounced`, bilet działa dalej); nic nie pasuje → `unmatched`. Inne typy → `ignored`,
- błąd bazy → `500` (Resend ponowi); wpis w `resend_events` dopiero po przetworzeniu.

**Zegar — `GET /api/cron/waitlist` (karta B):** sekret jak w `/api/cron/settle` → `processAllWaitlists()` (kursy z aktywnymi zapisami, każdy przez `processWaitlist`) i `retryOfferEmails()` (C: zapisy `offered` z `offerEmail` `retry`, bez `offerEmail` dłużej niż 30 s albo `sending` starsze niż 2 min). Woła go cron-job.org co minutę, a `vercel.json` dodatkowo raz dziennie.

**Budżet Resend:** 100 maili dziennie na cały zespół i CEO (bilety + oferty). Testy i lokalna praca na `MAIL_PROVIDER=log`; atak na produkcji wysyła najwyżej kilka maili z ofertą na przebieg.

### [E5] Partnerzy — szczegóły

**Każde żądanie partnera (`/api/partner/v1/**` i `/api/mcp`), w tej kolejności:**
1. `authenticatePartner(req)` (karta A): nagłówek `Authorization: Bearer <klucz>` → format → `partners` po `keyHash` (D34). Porażka → limit IP `partner-auth` → `401 UNAUTHORIZED` (albo `429`, gdy IP przekroczyło limit),
2. `partnerRateLimit(partnerId)` (A): okno przesuwne 60 / 60 s (§2) → `429` z `Retry-After` i `X-RateLimit-*`; przy sukcesie nagłówki `X-RateLimit-Limit` i `X-RateLimit-Remaining` też idą w odpowiedzi,
3. route / narzędzie. Wyjątek → `500 { error: { code: "INTERNAL_ERROR", message } }`, szczegóły tylko w `console.error` (Z12).

Route'y REST składają to przez wrapper `withPartnerApi(context, handler)` z `partnerAuth.ts`. MCP woła `authenticatePartner` i `partnerRateLimit` sam, przed `mcp-handler` (D44).

**Rezerwacja — `POST /api/partner/v1/reservations` (A):** body jak w publicznym API (≤ 10 kB, `validateReservationBody`, te same komunikaty) → `Idempotency-Key` (D39, po walidacji) → `reservePartnerSeat(partner, body, "api")`: limit D45 (`countDocuments({ "partner.id", status: "held", active: true, expiresAt > teraz })` ≥ 30 → `409 PARTNER_HOLD_LIMIT`) → `createReservation(input, { partnerId, channel })` (Eryk) → `201 { reservationId, expiresAt }` albo `200` przy powtórce D6 tego samego źródła. Kolejka D28 działa jak dla każdego.

**Potwierdzenie — `POST …/reservations/:id/confirm` (A, D38):** id `^[0-9a-f]{24}$` (inaczej `404`) → `confirmPartnerReservation(partner, id)`: jedno `findOneAndUpdate({ _id, "partner.id": partnerId, "partner.channel": "api", status: "held", active: true, expiresAt: { $gt: teraz } })` → `paid`, `code` (`generateCode()` z `payments.ts`, ponowienie przy `E11000` jak w `acceptPayment`), `paidAt`, `partner.confirmedAt`, `pointsUsed: 0`, `cardAmount: amount`, `pointsEarned: 0`, `ticketEmail: { status: "skipped", attempts: 0, at }`. Nie trafiło → odczyt: brak / inny partner → `404`; `paid` tego partnera → `200 { code }`; `channel: "mcp"` → `409 ASSISTANT_RESERVATION`; reszta (`expired`, `active: false`, `expiresAt ≤ teraz`) → `410 RESERVATION_EXPIRED`. Po każdej odpowiedzi `notifyPartner(id)` przez `runAfterResponse`.

**Odczyt — `GET …/reservations/:id` (A):** id → dokument z tym `partner.id` (inaczej `404`) → `notifyPartner(id)` (czeka — po nim stan jest końcowy) → `getReservation(id)` z Etapu II (status wyliczony, synchronizacja sesji Stripe dla MCP) → `{ reservationId, eventId, seatId, status, expiresAt, code? }`.

**Kursy (A):** `GET …/events` = `getEvents()`; `GET …/events/:id` = `getEvent` + `getEventAvailability` (z przesunięciem kolejki, jak publiczny route). Ta sama treść co publiczne API.

**Webhooki (B, D42–D43):** `POST …/webhooks` → body `{ url }` (obiekt JSON ≤ 10 kB, `url` string) → walidacja adresu → liczba aktywnych < 5 → wstawienie → `201 { webhookId, secret }`. `DELETE …/webhooks/:id` → `findOneAndUpdate({ _id, partnerId }, { active: false, disabledAt })` → dostawy `pending` tego webhooka → `cancelled` → `200`. Id spoza formatu `^wh_[0-9a-f]{32}$` → `404`.

**Outbox i dostawa (B, D41–D42):**
- `notifyPartner(reservationId)` — nigdy nie rzuca. Rezerwacja bez `partner` → nic. `paid` i brak `partner.events.purchased` → `insertOne` zdarzenia (`E11000` = już jest) → dostawy dla aktywnych webhooków partnera (`insertMany` z `ordered: false`, `E11000` ignorowane) → `partner.events.purchased = teraz` → `runAfterResponse("partner:deliver", () => deliverEvent(eventId))`. Nieopłacona po czasie (D41) → zamknięcie → to samo dla `reservation.expired`.
- `sweepPartnerEvents()` — rezerwacje z `partner`, którym brakuje zdarzenia (`paid` bez `events.purchased`; nieopłacone po czasie bez `events.expired`), najwyżej 100 na przebieg → `notifyPartner`.
- `deliverDueWebhooks()` — dostawy do wysłania (`pending` z `nextAttemptAt ≤ teraz`, porzucone `sending`), najwyżej 50 na przebieg, po 5 naraz; cały przebieg ≤ 45 s.
- jedna próba: zajęcie dostawy → webhook nadal `active` (inaczej `cancelled`) → DNS i blokada adresów (D43) → `fetch(url, { method: "POST", body, headers, redirect: "manual", signal: AbortSignal.timeout(5000) })` → wynik wg D42. Treść odpowiedzi partnera ignorujemy.
- `GET /api/cron/partner-events` — `isCronAuthorized` → `sweepPartnerEvents()` → `deliverDueWebhooks()` → `200 { events, delivered, failed }`.

**Podpis (D42), sprawdzenie po stronie partnera — to samo opisuje `/docs`:**
```js
import { createHmac, timingSafeEqual } from "node:crypto";
// rawBody — dokładnie te bajty, które przyszły (nie JSON.stringify po sparsowaniu)
const ts = req.headers["x-timestamp"];
const expected = createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
const ok = Math.abs(Date.now() / 1000 - Number(ts)) <= 300
  && timingSafeEqual(Buffer.from(expected), Buffer.from(String(req.headers["x-signature"])));
```
`signPayload(secret, timestamp, body)` w `partnerWebhooks.ts` (B) liczy dokładnie to samo. Test sprawdza zgodność z tym fragmentem.

**MCP — narzędzia (C, D44).** Wejścia to schematy `zod`, opisy narzędzi po angielsku (asystenci lepiej je rozumieją), a teksty dla człowieka w wynikach po polsku. Wynik to `structuredContent` plus ten sam JSON w `content[0].text`.
- `search_events({ query?: string ≤ 100, date?: "YYYY-MM-DD" (dzień odjazdu w Europe/Warsaw), onlyAvailable?: boolean })` → `{ events: [{ eventId, title, trainNumber, from, to, departure (ISO), departureLocal („pt., 4 czerwca 2027, 08:15”), price, priceLabel („89,00 zł”), freeSeats: number, soldOut }] }` — najwyżej 20, po `startsAt`; `query` dopasowuje (bez wielkości liter i polskich znaków) `title`, `trainNumber`, `from`, `to`; odjechane pomija,
- `get_seats({ eventId })` → `{ eventId, title, departureLocal, price, priceLabel, soldOut, freeSeats: [{ seatId, wagon, seat, window, label }], waitlistUrl? }` — `waitlistUrl` = `APP_URL/events/<id>`, gdy `soldOut` (wolne miejsce czeka na kolejkę, D24),
- `reserve_seat({ eventId, seatId, customerName, email })` → `reservePartnerSeat(partner, args, "mcp")` → `{ reservationId, expiresAt, expiresAtLocal („14:32”), amount, priceLabel, paymentUrl, message: „Przekaż użytkownikowi link do płatności — miejsce czeka do 14:32.” }`. Opis narzędzia mówi wprost: imię i e-mail tylko od użytkownika, nigdy wymyślone,
- `get_reservation({ reservationId })` → `getPartnerReservation` → `{ reservationId, eventId, seatId, status, expiresAt, code?, paymentUrl? }` (`paymentUrl` tylko dla `held`),
- błąd → `{ isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }] }` z tymi samymi kodami co REST (`SEAT_TAKEN`, `EVENT_NOT_FOUND`, `PARTNER_HOLD_LIMIT`, …). Wyjątek w narzędziu → `INTERNAL_ERROR` bez szczegółów.

**Budżet:** limit 60/min na klucz dotyczy też ataku — sekcja Etapu V w ataku ma swój licznik żądań i czeka na zwolnienie okna. Webhook.site ma darmowe limity (~100 żądań na adres) — atak tworzy nowy adres na przebieg.

## §4. Format błędów

```json
{ "error": "SEAT_TAKEN", "message": "To miejsce jest już zajęte." }
```

- `error` — stały kod: `VALIDATION_ERROR`, `INVALID_SEAT`, `EVENT_NOT_FOUND`, `EVENT_DEPARTED`, `SEAT_TAKEN`, `RESERVATION_NOT_FOUND`, `RESERVATION_EXPIRED`, `TICKET_NOT_FOUND`, `INTERNAL_ERROR`, **[E2]** `ALREADY_PAID` (409), `PAYMENT_REQUIRED` (402), `RATE_LIMITED` (429), `INVALID_SIGNATURE` (400), `PAYMENT_UNAVAILABLE` (503), **[E3]** `POINTS_OVER_LIMIT` (400, „Punktami zapłacisz najwyżej połowę ceny: 4450 pkt.”), `INSUFFICIENT_POINTS` (409, „Masz za mało punktów: 820 pkt.”), `POINTS_LOCKED` (409, „Punkty dla tej płatności są już ustalone: 1000 pkt.”), `LOYALTY_BUSY` (409, „Trwa inna płatność punktami tego klienta. Spróbuj za chwilę.”), `LOYALTY_UNAVAILABLE` (503, „Punkty chwilowo nie działają. Możesz zapłacić bez punktów.”), `UNAUTHORIZED` (401, cron), **[E4]** `EVENT_NOT_SOLD_OUT` (409, „Na ten kurs są jeszcze wolne miejsca — zarezerwuj od razu.”), `WAITLIST_FULL` (409, „Lista oczekujących na ten kurs jest pełna.”), `WAITLIST_NOT_FOUND` (404, „Nie znaleziono zapisu na listę oczekujących.”), **[E5]** `NOT_FOUND` (404, „Nie ma takiego endpointu.”), `METHOD_NOT_ALLOWED` (405, „Ten endpoint obsługuje tylko: GET.” — z nagłówkiem `Allow`), `IDEMPOTENCY_KEY_REUSED` (400, „Ten Idempotency-Key był już użyty z inną treścią żądania.”), `IDEMPOTENCY_IN_PROGRESS` (409, „Żądanie z tym Idempotency-Key jeszcze się wykonuje.”), `PARTNER_RESERVATION` (409, „Tę rezerwację opłaca partner, u którego została złożona.”), `ASSISTANT_RESERVATION` (409, „Rezerwację asystenta opłaca klient przez link do płatności.”), `PARTNER_HOLD_LIMIT` (409, „Masz już 30 nieopłaconych rezerwacji — potwierdź albo poczekaj, aż wygasną.”), `WEBHOOK_LIMIT` (409, „Masz już 5 aktywnych webhooków.”), `WEBHOOK_NOT_FOUND` (404, „Nie znaleziono webhooka.”). `UNAUTHORIZED` (401) dla partnera: „Brak albo nieprawidłowy klucz API.”
- **[E5] API partnera i MCP (D35):** `{ "error": { "code": "SEAT_TAKEN", "message": "To miejsce jest już zajęte." } }` — helper `partnerError(status, code, message, headers?)` w `src/lib/errors.ts`. Te same kody i komunikaty co wyżej, tylko inny kształt.
- `message` — po polsku, dla człowieka. Helper: `jsonError(status, error, message)`, **[E2]** `rateLimited(retryAfterSeconds)` z `src/lib/errors.ts`.
- `5xx` nigdy nie zawiera stack trace, treści wyjątku ani komunikatu Stripe, **[E3]** Voucherify ani Resend. Szczegóły tylko w `console.error`.
- **[E3]** Odmowy punktowe mają dodatkowe pole liczbowe, żeby frontend nie parsował komunikatu: `POINTS_OVER_LIMIT` → `maxPoints`, `INSUFFICIENT_POINTS` → `balance`, `POINTS_LOCKED` → `pointsUsed`.

## §5. Strony i przepływ

| Strona | Co | Karta |
|---|---|---|
| `/` | rozkład jazdy, **[E2]** z ceną | A (Kamil) |
| `/events/:id` | mapa wagonu, **[E2]** z ceną miejsca | A (Kamil) |
| `/reserve?eventId=…&seatId=…` | formularz, **[E2]** z ceną | Mateusz |
| `/reservations/:param` | reservationId → licznik + **[E2]** „Zapłać 89,00 zł”; kod → bilet | Mateusz |
| **[E2]** `/payment/success?reservationId=…` | „Płatność w toku…” → sama zamienia się w bilet | C (Mateusz) |
| **[E2]** `/payment/cancel?reservationId=…` | „Płatność przerwana” + „Zapłać ponownie”, dopóki rezerwacja jest ważna | C (Mateusz) |
| **[E3]** `/reserve` | po wpisaniu poprawnego e-maila: „Masz 1000 pkt (10,00 zł)” (GET `/api/loyalty`, z opóźnieniem 500 ms po pisaniu, jedno żądanie naraz) | A (Mateusz) |
| **[E3]** `/reservations/:param` (licznik) | pole „Użyj punktów” z podpowiedzią „najwięcej 1000 pkt” i przyciskiem „Użyj wszystkich”; cena i przycisk zmieniają się od razu: „Zapłać 79,00 zł”; po pierwszym „Zapłać” pole zablokowane (D16) | B (Mateusz) |
| **[E3]** `/reservations/:kod` (bilet) i `/payment/success` | podsumowanie: „Kartą 79,00 zł · punktami 1000 pkt (10,00 zł) · zebrane punkty: 790” | C (Mateusz) |
| **[E4]** `/events/:id` | `soldOut` → „Wszystkie miejsca zajęte” i formularz „Powiadom mnie” (imię, e-mail; te same komunikaty walidacji co `/reserve`) zamiast mapy do klikania | A (Kamil) |
| **[E4]** `/waitlist/:id` | `waiting`: „Jesteś 3. w kolejce” + „Zachowaj ten adres — po nim sprawdzisz kolejkę i wypiszesz się” + „Wypisz mnie”; `offered`: „Zwolniło się miejsce 1-2! Czeka na Ciebie do 14:32” + „Przejdź do płatności” (`/reservations/<reservationId>`) + „Wypisz mnie”; `done`: „Kupiłeś bilet” + link do rezerwacji; `missed`: „Nie zdążyłeś zapłacić” albo „Mail do Ciebie nie doszedł”, i „Zapisz się ponownie”, jeśli kurs dalej wyprzedany; `left`: „Wypisałeś się”. Odpytuje `GET` co 5 s, czas z `serverNow` nie jest potrzebny — godzina z `offerExpiresAt` | A (Kamil) |
| **[E4]** `/reservations/:param` (licznik) | `fromWaitlist` → nad licznikiem „Miejsce z listy oczekujących — czeka na Ciebie do 14:32” | C (Mateusz, prompt M2) |
| **[E5]** `/reservations/:param` (licznik) | `partnerSale` → zamiast „Zapłać” i pola punktów: „Tę rezerwację opłaca partner, u którego ją złożono” (licznik zostaje). Rezerwacja z MCP wygląda jak zwykła — to jest `paymentUrl` asystenta | Mateusz (szkielet M1) |
| **[E5]** `/docs` | dokumentacja dla partnerów (D46): wstęp i spis treści (szkielet), sekcja „API” (A), „Zdarzenia i podpis” (B), „Asystent AI (MCP)” (C). Bloki kodu z przyciskiem „Kopiuj”, działa na telefonie, link „Dla partnerów” w stopce | szkielet Mateusz, sekcje A/B/C |

Przepływ (dane tylko przez URL, bez localStorage):
1. Mapa → `/reserve` → `POST /api/reservations` → `/reservations/<reservationId>` (licznik, cena).
2. „Zapłać 89,00 zł” (**[E3]** albo „Zapłać 79,00 zł” z punktami) → `POST /api/reservations/:id/checkout` (**[E3]** body `{ points }`) → `window.location.assign(url)` → strona Stripe.
3. Zapłacone → Stripe wraca na `/payment/success?reservationId=…` → strona odpytuje `GET /api/reservations/:id` co 2 s (do 60 s) → `paid` → `router.replace("/reservations/<code>")` → bilet.
4. Przerwane („Wróć” na stronie Stripe) → `/payment/cancel?reservationId=…` → licznik + „Zapłać ponownie” (ten sam `url`); po czasie „Rezerwacja wygasła, miejsce wróciło do puli”.
5. **Bilet nigdy nie wynika z samego adresu powrotu** — tylko z `status: "paid"` w bazie.
6. **[E4]** Wyprzedany kurs → „Powiadom mnie” (imię, e-mail) → `POST /api/events/:id/waitlist` → `/waitlist/<waitlistId>` (pozycja, odpytuje co 5 s, „Wypisz mnie”). Zwolnione miejsce → strona kolejki pokazuje „Zwolniło się miejsce” z przyciskiem do płatności, a mail prowadzi na `/reservations/<reservationId>` → dalej jak punkt 2.

## §6. Właściciele plików

Edytujesz tylko swoje pliki. Zmiana w cudzym pliku = wiadomość do lidera. Wyjątek: lider robi szkielet (M1) i drobne poprawki po przeglądzie. Właściciel pliku się nie zmienia.

**[E3] Karty Etapu III:** Eryk — **karta A (konto punktowe)**, Kamil — **karta B (płatność punktami)**, Mateusz — **karta C (mail z biletem)** i cały frontend punktów.

**[E4] Karty Etapu IV:** Kamil — **karta A (lista oczekujących: zapis, `soldOut`, odczyt, wypisanie, strony)**, Eryk — **karta B (miejsce dla pierwszej osoby: przebieg kolejki, oferty, zegar)**, Mateusz — **karta C (mail z ofertą i webhook Resend)**. Prompty lidera (M1 szkielet, M2 karta C, M3 atak i wdrożenie) odpala Kamil — pliki z tych promptów dalej należą do Mateusza, a review i merge robi Mateusz.

**[E5] Karty Etapu V:** Kamil — **karta A (API dla partnerów: klucze, limit, idempotencja, rezerwacja, potwierdzenie, wspólna logika `partner.ts`, sekcja API w `/docs`)**, Eryk — **karta B (powiadomienia: webhooki, outbox, podpis, dostawa z ponowieniami, zegar, sekcja zdarzeń w `/docs`)**, Mateusz — **karta C (asystent AI: serwer MCP, sekcja MCP w `/docs`)**. Każdy odpala swoje prompty: Mateusz — M1 (szkielet), M2 (karta C) i M3 (atak, wdrożenie, demo), Kamil — K5, Eryk — E5. Review i merge robi Mateusz.

| Osoba | Pliki |
|---|---|
| **Mateusz** (lider, karta C + frontend) | `CONTRACT.md`, `PROMPTY*.md`, `README.md`, `DEPLOY.md`, `DEMO.md`, `package.json` i lockfile, configi (w tym **[E3]** `vercel.json`), `.env.example`, `src/app/layout.tsx`, `src/app/globals.css`, `src/app/not-found.tsx`, `src/lib/types.ts`, `src/lib/errors.ts`, `src/lib/format.ts`, **[E3]** `src/lib/points.ts`, **[E3]** `src/lib/mail.ts`, **[E3]** `src/lib/after.ts`, `src/components/brand/**`, `src/components/reservation/**`, `src/components/payment/**`, **[E3]** `src/components/loyalty/**`, `src/app/reserve/**`, `src/app/reservations/**`, `src/app/payment/**`, `scripts/attack.mjs`, `scripts/reset.ts`, **[E4]** `src/lib/resendWebhook.ts`, `src/app/api/webhooks/resend/**` (wyjątek w katalogu Eryka), `tests/offer-mail.test.ts`, `tests/resend-webhook.test.ts`, **[E5]** `src/app/docs/page.tsx`, `src/components/docs/DocsLayout.tsx`, `src/components/docs/CodeBlock.tsx`, `src/components/docs/McpSection.tsx`, `src/app/api/mcp/**`, `src/lib/mcp/**`, `tests/mcp.test.ts` |
| **Kamil** (karta B: płatność punktami) | `src/data/events.ts`, `scripts/seed.ts`, `src/lib/events.ts`, `src/lib/seats.ts`, `src/app/page.tsx`, `src/app/events/**`, `src/app/api/events/**`, `src/components/events/**`, `src/lib/stripe.ts`, `src/lib/checkout.ts`, `src/lib/rateLimit.ts`, `src/app/api/reservations/[id]/checkout/**`, **[E3]** `src/lib/spend.ts`, **[E3]** `src/app/api/reservations/[id]/points/**`, **[E4]** `src/lib/waitlist.ts`, `src/app/api/events/[id]/waitlist/**`, `src/app/api/waitlist/**`, `src/app/waitlist/**`, `src/components/waitlist/**`, `tests/waitlist.test.ts`, **[E5]** `src/lib/partnerAuth.ts`, `src/lib/partner.ts`, `src/lib/idempotency.ts`, `src/app/api/partner/v1/events/**`, `src/app/api/partner/v1/reservations/**`, `src/app/api/partner/v1/[...path]/**`, `scripts/partner-keys.ts`, `src/components/docs/ApiSection.tsx`, `tests/partner-api.test.ts` |
| **Eryk** (karta A: konto punktowe) | `src/lib/db.ts`, `src/lib/config.ts`, `src/lib/reservations.ts`, `src/lib/validation.ts`, `src/app/api/reservations/**` (bez `checkout` i `points`), `src/app/api/tickets/**`, `src/lib/payments.ts`, `src/app/api/webhooks/**`, **[E3]** `src/lib/voucherify.ts`, **[E3]** `src/lib/loyalty.ts`, **[E3]** `src/app/api/loyalty/**`, **[E3]** `src/app/api/cron/**`, `tests/**`, `vitest.config.mts`, **[E4]** `src/lib/offers.ts`, `tests/offers.test.ts`, **[E5]** `src/lib/partnerEvents.ts`, `src/lib/partnerWebhooks.ts`, `src/app/api/partner/v1/webhooks/**`, `src/app/api/cron/partner-events/**`, `src/components/docs/WebhooksSection.tsx`, `tests/partner-webhooks.test.ts` |

Testy: `tests/**` należą do Eryka, ale **każdy dopisuje testy swojej karty w nowym pliku** (`tests/spend.test.ts` — Kamil, `tests/mail.test.ts` — Mateusz, **[E4]** `tests/waitlist.test.ts` — Kamil, `tests/offers.test.ts` — Eryk, `tests/offer-mail.test.ts` i `tests/resend-webhook.test.ts` — Mateusz). Wspólne `tests/setup-env.ts` i `tests/helpers.ts` zmienia tylko Eryk albo lider w szkielecie. W testach zawsze `LOYALTY_PROVIDER=memory` i `MAIL_PROVIDER=log` — żaden test nie woła prawdziwego Voucherify ani Resend.

Funkcje współdzielone (sygnatur nie zmieniamy; szkielet daje zaślepki):
- `getTakenSeats(eventId)` — Eryk; woła Kamil. `getEvent(id)` — Kamil; woła Eryk.
- **[E2]** `getStripe()`, `rateLimit(req, bucket)` — Kamil. **[E3]** `bucket` dochodzi `"loyalty"`.
- **[E2]** `getCheckoutCandidate(id)` — Eryk; woła Kamil (bez zmian).
- **[E3]** `saveCheckoutSession(id, { sessionId, url, pointsUsed, cardAmount }): Promise<void>` — Eryk; zapisuje `payment` (i dla `pointsUsed: 0` także `pointsUsed`/`cardAmount`) tylko gdy rezerwacja jest `held`, nie ma sesji, a przy `pointsUsed > 0` ma `loyalty.spend.status: "done"` z tą samą liczbą punktów. Woła Kamil.
- **[E3]** `claimPointsSpend(id, points): Promise<{ ok: true; reservation: Reservation } | { ok: false; error: "RESERVATION_NOT_FOUND" | "RESERVATION_EXPIRED" | "ALREADY_PAID" | "POINTS_LOCKED" | "SPEND_IN_PROGRESS"; pointsUsed?: number }>` — Eryk (`reservations.ts`); atomowe zajęcie `loyalty.spend` z §3 krok 4. Woła Kamil.
- **[E3]** `finishPointsSpend(id, status: "done" | "retry" | "failed"): Promise<void>` — Eryk; `failed`/`retry` czyści `pointsUsed` i `cardAmount`. Woła Kamil.
- **[E3]** `src/lib/voucherify.ts` (Eryk): `getLoyaltyClient(): LoyaltyClient` — `findMember(email)` → `{ memberId, cardId, balance } | null`, `createMember(email)` → `{ memberId, cardId, created }` (upsert klienta + członek; `409` → istniejący, `created: false`), `addPoints(memberId, cardId, points, reason)` → `{ transactionId }` (ujemne = pobranie), `getTransaction(memberId, cardId, transactionId)` → `{ status }`, `findTransactionByReason(memberId, cardId, reason, since)` → `{ transactionId, status, points } | null`. Błędy: `LoyaltyUnavailableError { retryAfterSeconds?: number; uncertain: boolean }` (`uncertain` = żądanie mogło dojść: timeout, zerwane połączenie). Implementacje `voucherify` i `memory` (D21).
- **[E3]** `src/lib/loyalty.ts` (Eryk): `normalizeEmail(email): string`, `getPoints(email): Promise<number>` (z `settleLoyalty` i pamięcią podręczną), `getFreshBalance(email): Promise<number>` (zawsze z Voucherify, 1000 dla e-maila bez karty), `ensureMember(email): Promise<{ memberId: string; cardId: string }>` (zakłada członka i dodaje 1000 raz, czeka na `APPROVED` powitalnych), `applyPoints(email, points, reason, { waitForApproval }): Promise<"done" | "rejected" | "retry">` (zakłada kartę przez `ensureMember`, zasady z „Operacji na punktach”; `waitForApproval: true` dla pobrania), `acquireSpendLock(email): Promise<boolean>`, `releaseSpendLock(email): Promise<void>`, `settleLoyalty(target: { reservationId: string } | { email: string }): Promise<void>`, `earnForPurchase(reservationId): Promise<void>`, `runLoyaltyRetries(): Promise<{ refunded: number; earned: number }>`. Woła Kamil (`spend.ts`, `points` route) i lider (cron w szkielecie).
- **[E3]** `src/lib/spend.ts` (Kamil): `spendPointsForCheckout(reservationId, points): Promise<SpendResult>` — kroki 4–7 z §3. Woła `checkout.ts`.
- **[E3]** `src/lib/mail.ts` (Mateusz): `sendTicketEmail(reservationId): Promise<void>` (nigdy nie rzuca), `retryTicketEmails(): Promise<number>`. Woła Eryk (`payments.ts`, `reservations.ts`, cron).
- **[E3]** `src/lib/payments.ts` (Eryk): po każdym przyjęciu płatności `runAfterResponse("payments:after", () => Promise.allSettled([earnForPurchase(id), sendTicketEmail(id)]))`.
- **[E3]** `src/lib/after.ts` (Mateusz): `runAfterResponse(context, task)` — `after()` z `next/server`, a poza żądaniem (testy, skrypty) czeka na zadanie od razu; błąd zadania tylko w logu.
- **[E3]** `src/lib/points.ts` (Mateusz): stałe i rachunki z §3; `formatPoints(n)` → `"1000 pkt"`. Używają wszyscy — **nikt nie liczy punktów inaczej**.
- **[E4]** `src/lib/waitlist.ts` (Kamil, karta A): `WAITLIST_MAX_ACTIVE = 200`, `isWaitlistId(id): boolean`, `joinWaitlist(eventId, { email, customerName }): Promise<{ ok: true; created: boolean; waitlistId: string; position: number } | { ok: false; error: "EVENT_NOT_FOUND" | "EVENT_DEPARTED" | "EVENT_NOT_SOLD_OUT" | "WAITLIST_FULL" }>`, `getWaitlistStatus(id): Promise<WaitlistResponse | null>` (woła `processWaitlist`), `leaveWaitlist(id): Promise<{ ok: true; response: WaitlistResponse } | { ok: false; error: "WAITLIST_NOT_FOUND" | "ALREADY_PAID" }>`, `countWaiting(eventId): Promise<number>`, `isSoldOut(event, takenSeats): Promise<boolean>` (D24). Wołają: route'y listy i `GET /api/events/:id` (Kamil), `createReservation` (Eryk — `countWaiting`).
- **[E4]** `src/lib/offers.ts` (Eryk, karta B): `processWaitlist(eventId): Promise<{ offered: number; missed: number; done: number; skipped: boolean }>` (nigdy nie rzuca), `processAllWaitlists(): Promise<{ events: number; offered: number; missed: number }>`, `cancelOffer(waitlistId): Promise<"left" | "done" | "not_offered">`, `markOfferUndeliverable(waitlistId, reason: "bounced" | "failed"): Promise<void>`. Woła Kamil (`waitlist.ts`, route kursu), Mateusz (`mail.ts`, webhook Resend) i cron.
- **[E4]** `src/lib/mail.ts` (Mateusz, karta C): `sendOfferEmail(waitlistId): Promise<void>` (nigdy nie rzuca), `retryOfferEmails(): Promise<number>`; `src/lib/resendWebhook.ts`: `verifyResendSignature(rawBody, headers, secret, now?): boolean`, `handleResendEvent(event): Promise<"offer_undeliverable" | "ticket_bounced" | "unmatched" | "ignored">`. Woła Eryk (`offers.ts`, cron) i route webhooka.
- **[E4]** `src/lib/reservations.ts` (Eryk): `createReservation` z kolejką (D28); `GET /api/reservations/:id` z `fromWaitlist`.
- **[E5]** `src/lib/reservations.ts` (Eryk, zmienia szkielet M1): `createReservation(input, source?: { partnerId: string; channel: "api" | "mcp" })` — zapisuje `partner`, powtórka D6 tylko w obrębie tego samego źródła (D37); `getReservation` + `partnerSale`.
- **[E5]** `src/lib/errors.ts` (Mateusz, M1): `partnerError(status, code, message, headers?)`, `partnerRateLimited(retryAfterSeconds, limitHeaders)`, `partnerInternalError(err, context)`.
- **[E5]** `src/lib/partnerAuth.ts` (Kamil, karta A): `PARTNER_RATE_LIMIT = 60`, `hashApiKey(key): string`, `authenticatePartner(req): Promise<{ ok: true; partner: Partner } | { ok: false; response: Response }>` (z limitem IP po porażce), `partnerRateLimit(partnerId): Promise<{ ok: true; limit: number; remaining: number } | { ok: false; retryAfterSeconds: number }>`, `withPartnerApi(context, handler: (req, partner, ctx) => Promise<Response>)` — auth → limit → handler → nagłówki `X-RateLimit-*` → `partnerInternalError` przy wyjątku. Woła Eryk (route'y webhooków) i Mateusz (MCP).
- **[E5]** `src/lib/partner.ts` (Kamil, karta A, D40): `PARTNER_MAX_HELD = 30`, `getPartnerEvents(): Promise<TrainEvent[]>`, `getPartnerEventDetails(id): Promise<EventDetailsResponse | null>`, `reservePartnerSeat(partner, body: unknown, channel): Promise<{ ok: true; status: 200 | 201; reservationId: string; expiresAt: Date; amount: number } | { ok: false; status: number; code: ErrorCode; message: string }>` (z walidacją), `getPartnerReservation(partner, id): Promise<PartnerReservationResponse | null>`, `confirmPartnerReservation(partner, id): Promise<{ ok: true; code: string } | { ok: false; status: 404 | 409 | 410; code: ErrorCode; message: string }>`. Woła Mateusz (MCP).
- **[E5]** `src/lib/idempotency.ts` (Kamil): `withIdempotency(partnerId, key: string | null, body: unknown, run: () => Promise<{ status: number; body: unknown }>): Promise<Response>` (D39).
- **[E5]** `src/lib/partnerEvents.ts` (Eryk, karta B): `notifyPartner(reservationId): Promise<void>` (nigdy nie rzuca), `sweepPartnerEvents(): Promise<number>`, `deliverEvent(eventId): Promise<void>`, `deliverDueWebhooks(): Promise<{ delivered: number; failed: number }>`. Woła Kamil (`partner.ts`), Eryk (`payments.ts`, cron), Mateusz (MCP przez `getPartnerReservation`).
- **[E5]** `src/lib/partnerWebhooks.ts` (Eryk): `signPayload(secret, timestamp, body): string`, `validateWebhookUrl(url): { ok: true; url: URL } | { ok: false; message: string }`, `isPublicAddress(ip): boolean`, `registerWebhook(partnerId, body: unknown)`, `disableWebhook(partnerId, id)`.
- **[E5]** `src/lib/payments.ts` (Eryk): po przyjęciu płatności `notifyPartner(id)` dochodzi do `Promise.allSettled` w `runAfterResponse("payments:after", …)`.
- **[E5]** `src/lib/checkout.ts` (Kamil): rezerwacja z `partner.channel: "api"` → `409 PARTNER_RESERVATION` przed Stripe i Voucherify.

Git: branch na kartę, PR do `master`, review robi lider. Conventional Commits. **[E5]**
- `feature/e5-skeleton` (Mateusz, prompt M1, wchodzi pierwszy),
- `feature/e5-partner-api` (Kamil, karta A),
- `feature/e5-partner-webhooks` (Eryk, karta B),
- `feature/e5-mcp` (Mateusz, prompt M2, karta C),
- `feature/e5-attack` (Mateusz, prompt M3, po merge A, B i C).

**[E4]**
- `feature/e4-skeleton` (prompt M1, odpala Kamil, wchodzi pierwszy),
- `feature/e4-waitlist` (Kamil, karta A),
- `feature/e4-offers` (Eryk, karta B),
- `feature/e4-offer-mail` (prompt M2, odpala Kamil, karta C),
- `feature/e4-attack` (prompt M3, odpala Kamil, po merge A, B i C).

## §7. Lista zagrożeń

Z1–Z21 z Etapu I i Z22–Z35 z Etapu II obowiązują dalej (zakup = teraz płatność). Kryteria CEO w nawiasach.

| # | Zagrożenie | Obrona | Kto |
|---|---|---|---|
| Z1 | Wyścig o to samo miejsce (B2) | unikalny indeks częściowy → 1×2xx, reszta 409 | Eryk |
| Z2 | Wygasła rezerwacja blokuje miejsce (A2, B4) | `takenSeats` filtruje `expiresAt > now`, `releaseExpired()` przed insertem | Eryk |
| Z3 | Zakup po czasie (C4) | checkout po czasie → 410; płatność po czasie → zwrot (Z24) | Kamil + Eryk |
| Z4 | Podwójny klik „Zapłać” (C1) | jedna sesja na rezerwację (D9) + blokada przycisku | Kamil + Mateusz |
| Z5 | Opłacone miejsce wraca do puli (C4) | `paid` zostaje `active: true` na zawsze | Eryk |
| Z6–Z8 | Śmieci, złe id, nieistniejący kurs lub miejsce (A1, B3, C3) | walidacja → 400/404, nigdy 500 | Eryk + Kamil |
| Z9, Z21 | Kurs odjechał / rezerwacja po odjeździe | 409; `expiresAt ≤ startsAt` | Eryk |
| Z10–Z12 | Zgadywanie kodów, wyciek e-maila, stack trace | `randomBytes`, brak e-maila w API, ogólne 500 | wszyscy |
| Z13–Z20 | Cache, „ktoś był szybszy”, zegar klienta, XSS, zły TTL, połączenia Mongo, reset, strefa czasu | jak w Etapie I | jak w Etapie I |
| **Z22** | Identyczna rezerwacja wysłana 2× (B1) | ta sama rezerwacja → `200` (D6) | Eryk |
| **Z23** | Jeden klient zalewa API (B5) | 40 / 10 s / IP → `429` + `Retry-After`; inne IP bez zmian; liczniki w Mongo (działa na wielu instancjach Vercela) | Kamil (+ Eryk woła) |
| **Z24** | Płatność po wygaśnięciu (strona Stripe otwarta dłużej niż rezerwacja) | webhook: brak biletu, automatyczny zwrot (D8) | Eryk |
| **Z25** | Płatność X w chwili wygaśnięcia vs rezerwacja Y (C2) | atomowe przejście `held → paid` tylko gdy `active`; przegrany dostaje zwrot; zawsze jeden właściciel | Eryk |
| **Z26** | Dwie płatności za tę samą rezerwację | jedna sesja (D9); gdyby jednak przyszła druga → zwrot `duplicate` | Kamil + Eryk |
| **Z27** | Sfałszowany webhook („zapłacone”) | weryfikacja podpisu na surowym body → 400, nic się nie zmienia | Eryk |
| **Z28** | Stripe ponawia ten sam webhook | `stripe_events` + atomowe przejścia → drugi raz bez zmian | Eryk |
| **Z29** | Kwota z klienta albo zmiana ceny po rezerwacji | kwota tylko z `amount` w bazie; webhook sprawdza `amount_total` i `currency` | Kamil + Eryk |
| **Z30** | Fałszywy powrót: ktoś wchodzi na `/payment/success` bez płacenia | bilet tylko przy `status: "paid"` w bazie, nigdy z URL | Mateusz + Eryk |
| **Z31** | Webhook spóźniony albo nie dotarł | strona powrotu odpytuje, a GET synchronizuje sesję ze Stripe | Eryk + Mateusz |
| **Z32** | Klucze Stripe w repo, w przeglądarce albo `sk_live_` | tylko env serwera, `.gitignore`, bez `NEXT_PUBLIC_`; serwer odrzuca `sk_live_` (D11) | wszyscy (Kamil: `stripe.ts`) |
| **Z33** | Przekierowanie na obcą domenę po płatności (nagłówek Host) | `success_url`/`cancel_url` z `APP_URL` (D10) | Kamil |
| **Z34** | Stripe niedostępny albo zwraca błąd | `503 PAYMENT_UNAVAILABLE`, rezerwacja nietknięta, „Zapłać” można ponowić; webhook przy błędzie bazy → 500, Stripe ponowi | Kamil + Eryk |
| **Z35** | Karta odrzucona albo 3D Secure | obsługuje strona Stripe; klient zostaje na niej albo wraca na `/payment/cancel` i płaci ponownie | Mateusz (test w M3) |

### [E3] Zagrożenia Etapu III

Punkty i maile to dwie nowe zewnętrzne usługi, tak jak Stripe. Kryteria Etapu III jeszcze nie przyszły — tabela opiera się na PDF-ie etapu i kryteriach I–II.

| # | Zagrożenie | Obrona | Kto |
|---|---|---|---|
| **Z36** | Ten sam klient wydaje punkty równolegle na dwie rezerwacje i schodzi poniżej zera | blokada e-maila `spendLockUntil` + świeże saldo z Voucherify tuż przed pobraniem; druga płatność → `409 LOYALTY_BUSY` | Kamil + Eryk |
| **Z37** | Złe `points`: ujemne, ułamek, string, `1e9`, więcej niż połowa ceny | walidacja → `400 VALIDATION_ERROR` / `400 POINTS_OVER_LIMIT`, Voucherify nie jest wołany | Kamil |
| **Z38** | Podwójne „Zapłać” z punktami (C1) pobiera punkty dwa razy | atomowe zajęcie `loyalty.spend`; przegrany czeka i dostaje ten sam `url` | Kamil + Eryk |
| **Z39** | Punkty pobrane, a klient nie zapłacił (rezerwacja wygasła) | `settleLoyalty` oddaje punkty (D17): przy odczycie rezerwacji, przy odczycie salda, codzienny cron | Eryk |
| **Z40** | Płatność kartą po wygaśnięciu rezerwacji z punktami (II.A2) | zwrot pieniędzy (D8) i zwrot punktów; zwrot punktów zamyka rezerwację atomowo, więc nie ma „biletu za darmo” | Eryk |
| **Z41** | Punkty za zakup naliczone dwa razy (powtórka webhooka, webhook + GET, ponowienie) | `pointsEarned` + `loyalty.earn: pending` w tym samym przejściu do `paid`; jeden wykonawca; unikalny `reason` + sprawdzenie transakcji przed ponowieniem | Eryk |
| **Z42** | Punkty liczone od całej ceny, od groszy albo zaokrąglone w górę | jeden wzór `pointsEarnedFor(cardAmount)` w `points.ts`; test na 7900 → 790, 4450 → 440, 99 → 0 | wszyscy |
| **Z43** | Voucherify nie działa albo limit 100/h (`429`) | bez punktów płacisz jak w Etapie II (zero wywołań Voucherify); z punktami `503 LOYALTY_UNAVAILABLE`; saldo z pamięci podręcznej; naliczenia i zwroty czekają na ponowienie (D20) | Eryk + Kamil |
| **Z44** | Timeout przy zmianie salda — nie wiadomo, czy punkty zeszły | sprawdzenie transakcji po `reason` przed decyzją; pobranie liczy się dopiero po `APPROVED`; nigdy sesja Stripe ze zniżką bez `spend: done` | Eryk + Kamil |
| **Z45** | Klient zmienia liczbę punktów po otwarciu strony Stripe i płaci starą sesją | punkty zablokowane po pierwszym „Zapłać” → `409 POINTS_LOCKED` (D16); webhook sprawdza `amount_total === cardAmount` | Kamil + Eryk |
| **Z46** | Mail z biletem wysłany dwa razy (webhook + GET, powtórka) | atomowe zajęcie `ticketEmail` + `Idempotency-Key: ticket-<id>` w Resend (24 h) | Mateusz |
| **Z47** | Mail nie wychodzi (Resend nie działa, `bounced@`, adres spoza testowych `403`) | bilet i odpowiedzi API bez zmian; `ticketEmail: retry/failed`, ponowienie do 5 razy; strona biletu działa bez maila | Mateusz |
| **Z48** | HTML/link w imieniu wstrzyknięty do maila | escape wszystkich danych klienta w HTML, link do biletu z `APP_URL` | Mateusz |
| **Z49** | Ktoś sprawdza saldo cudzego e-maila (`GET /api/loyalty`) | świadomie dozwolone przez PDF; odpowiedź tylko `{ email, points }`, limit ruchu; ujawnia mniej niż mail od marketingu | Eryk |
| **Z50** | Klucze Voucherify/Resend w repo, w przeglądarce albo w odpowiedzi błędu | tylko env serwera, bez `NEXT_PUBLIC_`; treść błędów usług tylko w `console.error` | wszyscy |
| **Z51** | 1000 punktów powitalnych dodane dwa razy (dwa pierwsze zakupy naraz) | atomowe `creating` w `loyalty_members`, `welcome: pending → done`, `reason: "welcome-<email>"` sprawdzany przed ponowieniem; `409 member_already_exists` = bez powitalnych | Eryk |
| **Z52** | `Jan@Example.com` i `jan@example.com` jako dwa konta | normalizacja D13 wszędzie: rezerwacja, saldo, Voucherify | Eryk |
| **Z53** | Kwota z body checkoutu (`{ "amount": 100 }`, II.A1) | body: liczy się tylko `points` (D22); kwota z bazy | Kamil |
| **Z54** | Zostawione punkty lub maile po awarii funkcji na Vercelu w połowie operacji | kroki `pending` starsze niż 2 min ponawia GET i dzienny cron (`/api/cron/settle`), po sprawdzeniu transakcji | Eryk + Mateusz |
| **Z55** | Voucherify przyjął pobranie punktów, ale je odrzucił albo jeszcze przetwarza (v2 jest asynchroniczne) | sesja Stripe dopiero po `APPROVED`; `REJECTED` → `409 INSUFFICIENT_POINTS`; dalej `PENDING` → `503` i sprawdzenie po `reason` przy następnym kliknięciu | Kamil + Eryk |

### [E4] Zagrożenia Etapu IV

Lista oczekujących dokłada wyścigi o zwalniane miejsce, kolejkę, która musi ruszać bez klienta przy ekranie, i drugą stronę Resend (webhook). Kryteria Etapu IV jeszcze nie przyszły — tabela opiera się na PDF-ie etapu i kryteriach I–III.

| # | Zagrożenie | Obrona | Kto |
|---|---|---|---|
| **Z56** | Zwolnione miejsce bierze zwykły klient, a nie pierwsza osoba z kolejki | `POST /api/reservations` najpierw przesuwa kolejkę, a gdy ktoś czeka → `409 SEAT_TAKEN` (D28); `soldOut` zostaje `true`, dopóki ktoś czeka (D24) | Eryk + Kamil |
| **Z57** | Dwie oferty na to samo miejsce albo dwie rezerwacje dla jednego zapisu (równoległe odczyty, zegar, webhook) | jedna blokada kursu (D26) + unikalny indeks miejsca (Z1) + unikalny `waitlistId` w rezerwacjach | Eryk |
| **Z58** | Kolejność złamana: druga osoba dostaje miejsce przed pierwszą | `seq` z atomowego licznika, nigdy się nie zmienia; oferty tylko pod blokadą, zawsze najmniejszy `seq` | Eryk + Kamil |
| **Z59** | Zapis na kurs z wolnymi miejscami albo odjechany | `409 EVENT_NOT_SOLD_OUT` / `409 EVENT_DEPARTED` po przesunięciu kolejki | Kamil |
| **Z60** | Ta sama osoba zapisuje się wiele razy (podwójny klik, równoległe zapisy, wielkie litery w e-mailu) | unikalny indeks `{ eventId, email }` dla aktywnych + normalizacja D13 → `200` z tym samym zapisem | Kamil |
| **Z61** | Zalewanie kolejki fikcyjnymi e-mailami (każda oferta trzyma miejsce przez TTL) | limit ruchu `waitlist`, najwyżej 200 aktywnych zapisów na kurs; odbity mail od razu oddaje miejsce następnej osobie (D29). Świadome ryzyko: poprawny, ale cudzy adres trzyma miejsce do końca TTL — jak zwykła rezerwacja z Etapu I | Kamil + Eryk |
| **Z62** | Wypisanie albo podgląd cudzego zapisu (zgadywanie `waitlistId`) | 128 losowych bitów z `crypto.randomBytes` (D33); zły format → `404`; odpowiedź bez e-maila i imienia | Kamil |
| **Z63** | Wypisanie w trakcie oferty, a potem płatność ze starej strony Stripe | wypisanie zamyka rezerwację atomowo; spóźniona płatność → zwrot pieniędzy (D8), pobrane punkty wracają (D17); opłacona przed wypisaniem → `409 ALREADY_PAID`, bilet zostaje | Eryk + Kamil |
| **Z64** | Osoba z ofertą nie płaci — miejsce stoi | oferta wygasa jak rezerwacja; przy odczycie albo w ciągu minuty (zegar) `missed` i oferta dla następnej osoby | Eryk |
| **Z65** | Mail z ofertą nie dochodzi (`bounced@`, `403` adres spoza testowych, Resend leży) | odbicie z webhooka, `4xx` albo 5 nieudanych prób → `markOfferUndeliverable` → `missed` i następna osoba; `429`/`5xx` → ponowienie, dopóki oferta ważna | Mateusz + Eryk |
| **Z66** | Sfałszowany webhook Resend („odbity”), żeby zabrać komuś miejsce | podpis Svix na surowym body, porównanie stałoczasowe, znacznik czasu ±5 min → `400`, nic się nie zmienia | Mateusz |
| **Z67** | Resend ponawia webhook albo odbicie przychodzi, zanim zapisaliśmy `resendId` | `resend_events` po `svix-id`; przejścia warunkowe po statusie; odbicie bez dopasowania zapisane jako `unmatched` i zastosowane po zapisie `resendId`; tag `waitlist_id` w mailu | Mateusz |
| **Z68** | Mail z ofertą wysłany dwa razy (odczyt + zegar + ponowienie) | atomowe zajęcie `offerEmail` + `Idempotency-Key: offer-<reservationId>` | Mateusz |
| **Z69** | Nikt nie odświeża strony — kolejka i maile stoją (Vercel Cron raz dziennie) | zegar cron-job.org co minutę + przesunięcie przy każdym odczycie + dzienny Vercel Cron; zegar padnie → kolejka rusza przy odczycie | Eryk + Mateusz (konto) |
| **Z70** | Funkcja pada w połowie tworzenia oferty (rezerwacja jest, zapis dalej `waiting`) | blokada wygasa po 15 s; następny przebieg trafia w unikalny `waitlistId` i kończy przejście do `offered` | Eryk |
| **Z71** | Płatność punktami za miejsce z kolejki | oferta to zwykła rezerwacja: wszystkie zasady Etapu III (blokada punktów, zwrot przy wygaśnięciu, zwrot przy zamknięciu oferty) | Eryk + Kamil |
| **Z72** | Kurs odjeżdża, a ludzie dalej czekają | `waiting` → `missed` (`departed`); oferta najpóźniej do odjazdu (`expiresAt ≤ startsAt`) | Eryk |
| **Z73** | Limit Resend (100 maili dziennie, `429` na sekundę) | `429` → ponowienie; testy na `MAIL_PROVIDER=log`; atak z budżetem maili; mail z biletem i tak nie psuje biletu (D19) | Mateusz |
| **Z74** | HTML albo link w imieniu wstrzyknięty do maila z ofertą | escape danych klienta jak w Z48; link tylko z `APP_URL` | Mateusz |
| **Z75** | Awaria kolejki psuje rozkład albo rezerwacje | `processWaitlist` łapie własne błędy i zwraca `skipped`; kurs bez kolejki to jedno zapytanie | Eryk |

### [E5] Zagrożenia Etapu V

Partnerzy to pierwsi klienci API, którzy piszą automaty: ponawiają żądania, wysyłają je równolegle i wierzą dokumentacji co do litery. Kryteria Etapu V jeszcze nie przyszły — tabela opiera się na PDF-ie etapu i kryteriach I–IV.

| # | Zagrożenie | Obrona | Kto |
|---|---|---|---|
| **Z76** | Brak klucza, zły klucz, klucz w `?key=` albo w body, `Bearer` z pustym kluczem, `Basic` | tylko `Authorization: Bearer`, format sprawdzany przed bazą, zawsze ta sama odpowiedź `401` (nie zdradzamy, czy klucz istnieje); w bazie tylko SHA-256 klucza (D34) | Kamil |
| **Z77** | Partner A czyta albo potwierdza rezerwację partnera B albo zwykłą ze strony | warunek `partner.id` z klucza w każdym zapytaniu → `404` jak nieistniejąca (D37) | Kamil |
| **Z78** | Przekroczenie 60 żądań na minutę, także seriami na granicy minuty | okno przesuwne 60 s w Mongo (wiele instancji), `429` + `Retry-After`; drugi klucz ma swój licznik; limit wspólny dla API i MCP (D36) | Kamil |
| **Z79** | Partner ponawia `POST` po timeoucie albo wysyła go równolegle | `Idempotency-Key`: ta sama odpowiedź, jedna rezerwacja; inna treść → `400`; trwające → `409` (D39); bez klucza dalej D6 | Kamil |
| **Z80** | Potwierdzenie po wygaśnięciu, dwa razy albo równolegle | jedno atomowe `held → paid` z warunkiem `expiresAt > teraz`; powtórka → ten sam kod; po czasie `410` (D38) | Kamil |
| **Z81** | Asystent (albo partner jego kluczem) potwierdza rezerwację z MCP bez płacenia; klient płaci Stripe za rezerwację z API partnera (podwójne rozliczenie) | `409 ASSISTANT_RESERVATION` / `409 PARTNER_RESERVATION`; MCP nie ma narzędzia do płacenia (D38, D44) | Kamil + Mateusz |
| **Z82** | Ta sama rezerwacja dostaje `ticket.purchased` i `reservation.expired` (wyścig potwierdzenia albo spóźnionej płatności z wygaśnięciem) | wygaśnięcie najpierw atomowo zamyka rezerwację (po `expiresAt`, a dla MCP 60 s po nim), potwierdzenie wymaga `expiresAt > teraz`, płatność po zamknięciu dostaje zwrot (D41) | Eryk + Kamil |
| **Z83** | Zdarzenie przepada, bo funkcja na Vercelu padła po zmianie statusu, a przed wysyłką | outbox: zegar co minutę szuka rezerwacji partnerów bez zdarzenia; dostawy `pending`/porzucone `sending` ponawia zegar (D41) | Eryk |
| **Z84** | To samo zdarzenie utworzone albo dostarczone dwa razy | unikalny `{ reservationId, type }` i `{ eventId, webhookId }`; dostawa „co najmniej raz” z tym samym `id` — `/docs` każe partnerowi odrzucać powtórki | Eryk |
| **Z85** | Adres partnera leży, odpowiada `500`, wolno albo wcale | timeout 5 s, ponowienia do ~22 h, wysyłka po odpowiedzi API i w zegarze — nigdy nie spowalnia ani nie psuje rezerwacji (D42) | Eryk |
| **Z86** | SSRF: webhook na `localhost`, `169.254.169.254`, sieć prywatną, przekierowanie albo DNS, który później wskazuje adres wewnętrzny | walidacja przy rejestracji, DNS i blokada adresów przed każdą wysyłką, `redirect: "manual"`, tylko `https` i port 443 (D43) | Eryk |
| **Z87** | Ktoś podszywa się pod nas u partnera albo odtwarza stare zdarzenie | HMAC z `X-Timestamp`, osobny sekret na webhook pokazany raz; `/docs`: porównanie stałoczasowe i najwyżej 5 min różnicy czasu | Eryk |
| **Z88** | Partner wyłącza cudzy webhook albo dostaje zdarzenia po `DELETE` | warunek `partnerId` → `404`; `DELETE` anuluje czekające dostawy, próba sprawdza `active` tuż przed wysyłką (D43) | Eryk |
| **Z89** | Wyciek danych: e-mail klienta, sekret webhooka, klucz, treść błędów | zdarzenia i odpowiedzi bez e-maila i imienia; sekret tylko w `201`; `lastError` tylko w bazie; `5xx` bez szczegółów | wszyscy |
| **Z90** | Prompt injection przez dane w wynikach MCP albo asystent rezerwujący z wymyślonymi danymi | narzędzia zwracają tylko dane kursów i rezerwacji tego partnera, nigdy cudzych klientów; opis `reserve_seat`: dane tylko od użytkownika; asystent nie płaci, więc najgorszy skutek to rezerwacja, która wygaśnie | Mateusz |
| **Z91** | Złe argumenty narzędzi MCP, nieznane narzędzie, zepsuty JSON-RPC, brak klucza | schematy `zod` → błąd narzędzia, nie `500`; zepsute żądanie → błąd JSON-RPC z `mcp-handler`; bez klucza HTTP `401` (D44) | Mateusz |
| **Z92** | Wykradziony albo źle napisany klient partnera rezerwuje wszystkie miejsca | najwyżej 30 nieopłaconych rezerwacji na partnera (D45) + limit 60/min; rezerwacje wygasają po TTL i wracają do puli | Kamil |
| **Z93** | Partner podaje `partnerId`, `channel` albo `amount` w body albo argumentach | ignorowane — `partnerId` tylko z klucza, kanał z endpointu, kwota z bazy (D40) | Kamil + Mateusz |
| **Z94** | Śmieci w API partnera: nie-JSON, za duże body, złe id, nieznana ścieżka | walidacja jak w Etapie I–II → `400`/`404` w formacie D35, nigdy `500` ani strona HTML | Kamil + Eryk |
| **Z95** | Zbyt wiele webhooków albo zdarzeń zalewa zegar | 5 webhooków na partnera; przebieg zegara ma limit dostaw i czasu (§3) | Eryk |
| **Z96** | Dokumentacja mówi co innego niż API | `/docs` jest częścią kontraktu (D46); atak (M3) wykonuje przykłady z `/docs`, w tym sprawdzanie podpisu | wszyscy (M3) |
