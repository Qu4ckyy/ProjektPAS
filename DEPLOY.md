# DEPLOY.md — wdrożenie Etapu V (Vercel + MongoDB Atlas + Stripe + Voucherify + Resend + cron-job.org)

Checklista lidera. Odhaczaj po kolei. Atlas, Vercel, Stripe, Voucherify i Resend są skonfigurowane z Etapów I–III — w Etapie IV dochodzą lista oczekujących (nowe kursy i `waitlist-test`), webhook Resend i zegar co minutę na cron-job.org. **Kroki Etapu IV: §2c, §2d, §3a, §4a, §5a, §6b.** Etap V (API partnerów, webhooki partnerów, asystent MCP) dokłada drugie zadanie cron-job.org, kurs `partner-test` i klucze partnerów — **kroki Etapu V: §8 i §9.**

## 1. Kod

Po każdym merge na świeżym `master`:

```bash
npm ci
npm run build
npm run lint
npm test          # MONGODB_URI w .env.local; testy same używają bazy pociag_test i podnoszą limit ruchu
```

## 2. Stripe (tryb testowy / sandbox)

- [ ] Pracujesz w **sandboxie** (u góry panelu „Sandbox”/„Piaskownica”, klucze `pk_test_` / `sk_test_`). Na koncie live niczego nie konfiguruj.
- [ ] Developers → API keys → **Secret key** `sk_test_…` → do Vercela (punkt 3). Serwer odrzuca każdy inny klucz (D11).
- [ ] Developers → **Webhooks → Add endpoint**:
  - URL: `https://<adres>.vercel.app/api/webhooks/stripe`
  - zdarzenia: `checkout.session.completed` i `checkout.session.async_payment_succeeded`
  - po zapisaniu: **Signing secret** `whsec_…` → do Vercela jako `STRIPE_WEBHOOK_SECRET`.
- [ ] Settings → Team: Kamil i Eryk (Developer), **nauczyciel z rolą tylko do odczytu** (wymóg z PDF-u Etapu II).
- [ ] Opcjonalnie: Settings → Business → Public details → nazwa **Konduktor** (pokazuje się na stronie płatności zamiast „School sandbox”).
- [ ] Po projekcie: Developers → API keys → **Roll key** (klucz `sk_test_` krążył po Discordzie) i podmień go na Vercelu.

## 2a. Voucherify (punkty, sandbox) — [E3]

- [x] Konto, projekt **Sandbox**, region Europe (`https://api.voucherify.io`).
- [x] Loyalty Hub: program „Konduktor punkty” `lprg_1353662608979a6d4e` (ACTIVE), portfel „Punkty” `lcdef_135367367d579a1d98`: bez wygasania, **ujemne saldo niedozwolone**, punkty aktywne od razu. Jedyna reguła naliczania na nieużywane zdarzenie `konduktor_nieuzywane` — punkty dodaje nasz kod.
- [x] Project settings → **Application keys**: Application ID i Secret Key **serwerowe** (nie „Client-side”). Klucze z innego projektu albo klienckie dają `401 Unauthorized`.
- **Limit sandboxa: 100 wywołań na godzinę na cały projekt** (zespół, produkcja, atak i CEO razem). Po `429` aplikacja przestaje wołać Voucherify do końca blokady i płaci bez punktów jak w Etapie II.
- Sprawdzone na sandboxie 11 listopada 2026 (kod kart A i B): założenie karty z 1000 punktami (4 wywołania), pobranie zatwierdzone po ~0,25 s, pobranie ponad saldo → `REJECTED` (`NOT_ENOUGH_BALANCE`), saldo zgodne.

## 2b. Resend (mail z biletem) — [E3]

- [x] Konto (adres właściciela: Mateusz), API key z uprawnieniem **Sending access**.
- Bez własnej domeny nadawca to `onboarding@resend.dev`, a mail dochodzi tylko na adres właściciela konta i adresy testowe: `delivered@resend.dev` (doręczony), `bounced@resend.dev` (odrzucony), z dowolną etykietą po `+`. Inny adres → `403` od Resend, mail „failed”, **bilet działa normalnie** (D19).
- Status maili: Resend → **Emails** (klucz „Sending access” nie czyta maili przez API).
- [x] Sprawdzone 10 listopada 2026: wysyłka na `delivered+test@` i `bounced+test@` przyjęta za pierwszym razem, drugie wywołanie nic nie wysyła (Idempotency-Key).

## 2c. Resend — webhook odbić (Etap IV) — [E4]

- [ ] Resend → **Webhooks → Add endpoint**:
  - URL: `https://projekt-pas.vercel.app/api/webhooks/resend` (pełna ścieżka — w Etapie III Stripe dostawał stronę główną i pokazywał 0% błędów, a do kodu nie trafiało nic),
  - zdarzenia: **`email.bounced`** i **`email.failed`** (inne i tak ignorujemy),
  - po zapisaniu: **Signing secret** `whsec_…` → do Vercela jako `RESEND_WEBHOOK_SECRET` (§3a), a Kamilowi i Erykowi prywatnie (do testów lokalnych).
- [ ] Po redeployu: sprawdzenie bez podpisu (musi być `400`, nic się nie zmienia):

  ```bash
  curl -i -X POST https://projekt-pas.vercel.app/api/webhooks/resend -d '{"type":"email.bounced"}'
  # → 400 {"error":"INVALID_SIGNATURE",…}
  ```

- [ ] Resend → Webhooks → endpoint → zakładka zdarzeń: po teście ręcznym (§6b) `email.bounced` z odpowiedzią **200**.
- Budżet Resend: **100 maili dziennie** na zespół i CEO (bilety + oferty). Atak wysyła najwyżej 6 ofert na przebieg (`--slow`: 4, szybki: 0).

## 2d. cron-job.org — zegar listy oczekujących (Etap IV) — [E4]

Vercel Cron na darmowym planie działa najwyżej raz dziennie, a oferta wygasa po 2 minutach — bez zegara kolejka ruszałaby tylko, gdy ktoś odświeży stronę (Z69).

- [ ] Darmowe konto na [cron-job.org](https://cron-job.org) (konto lidera).
- [ ] **Create cronjob**:
  - URL: `https://projekt-pas.vercel.app/api/cron/waitlist`,
  - harmonogram: **co minutę** (Every minute),
  - Advanced → **Headers**: `Authorization` = `Bearer <CRON_SECRET>` (ta sama wartość co na Vercelu, z §3),
  - metoda `GET`, timeout domyślny, powiadomienia o błędach na mail lidera.
- [ ] Po kilku minutach: zadanie → **History** — odpowiedzi **200** z treścią `{"events":…,"offered":…,"missed":…,"emails":…}`. `401` = zły nagłówek albo inny `CRON_SECRET`.
- [ ] Sprawdzenie bez sekretu:

  ```bash
  curl -i https://projekt-pas.vercel.app/api/cron/waitlist                                   # → 401
  curl -s -H "Authorization: Bearer $CRON_SECRET" https://projekt-pas.vercel.app/api/cron/waitlist  # → 200
  ```

- Zapas: `vercel.json` ma też `/api/cron/waitlist` raz dziennie (05:00 UTC). Gdy cron-job.org padnie, kolejka dalej rusza przy każdym odczycie kursu, kolejki i przy rezerwacji (D26).

## 3. Vercel — zmienne środowiskowe (Production)

| Zmienna | Wartość |
|---|---|
| `MONGODB_URI` | connection string z Atlasa (bez zmian) |
| `MONGODB_DB` | `pociag` |
| `RESERVATION_TTL_SECONDS` | **`120`** na testy CEO i demo (liczba całkowita 1–86400) |
| `STRIPE_SECRET_KEY` | `sk_test_…` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` z endpointu w panelu Stripe (NIE ten z `stripe listen`) |
| `APP_URL` | `https://<adres>.vercel.app` — bez `/` na końcu; z niego powstają adresy powrotu ze Stripe |
| `RATE_LIMIT_MAX` | `40` |
| `RATE_LIMIT_WINDOW_SECONDS` | `10` |
| **[E3]** `VOUCHERIFY_API_URL` | `https://api.voucherify.io` |
| **[E3]** `VOUCHERIFY_APP_ID` | Application ID (Sandbox) — uwaga na literówkę `VOUCHERYFY` |
| **[E3]** `VOUCHERIFY_SECRET_KEY` | Secret Key (Sandbox) |
| **[E3]** `VOUCHERIFY_PROGRAM_ID` | `lprg_1353662608979a6d4e` |
| **[E3]** `VOUCHERIFY_CARD_DEFINITION_ID` | `lcdef_135367367d579a1d98` |
| **[E3]** `RESEND_API_KEY` | `re_…` (Sending access) |
| **[E3]** `MAIL_FROM` | `Konduktor <onboarding@resend.dev>` |
| **[E3]** `CRON_SECRET` | losowy, np. `openssl rand -hex 32` |
| **[E3]** `LOYALTY_PROVIDER` / `MAIL_PROVIDER` | nie ustawiaj — na produkcji kod i tak używa `voucherify` i `resend` (D21) |
| **[E4]** `RESEND_WEBHOOK_SECRET` | `whsec_…` z endpointu w Resend → Webhooks (§2c) |

- [ ] Po zmianie zmiennych: **Deployments → … → Redeploy** (zmienne wchodzą dopiero w nowym deployu).
- [ ] Region funkcji `fra1` (bez zmian od Etapu I).
- Braki widać od razu: brak `APP_URL` albo klucza → „Zapłać” daje 503 i log `[checkout]`; brak `STRIPE_WEBHOOK_SECRET` → webhook daje 400 i log `[webhook]` (Stripe ponawia przez 3 dni, więc po poprawce płatności się dociągną).
- **[E3]** Brak albo zły klucz Voucherify → `GET /api/loyalty` i płatność z punktami dają `503 LOYALTY_UNAVAILABLE`, log `[voucherify] Brak konfiguracji` albo `HTTP 401`; płatność bez punktów działa. Brak `RESEND_API_KEY` → bilet jest, mail „failed”, log `[mail]`.
- [ ] **[E3] Cron:** po redeployu Settings → **Cron Jobs** pokazuje `/api/cron/settle` (codziennie 04:00 UTC). Sprawdzenie bez sekretu: `curl -i https://<adres>.vercel.app/api/cron/settle` → `401`.

### 3a. Etap IV na Vercelu — [E4]

- [ ] Dodaj `RESEND_WEBHOOK_SECRET` (§2c). Brak sekretu → webhook Resend zawsze `400` i log `[resend-webhook] Brak RESEND_WEBHOOK_SECRET`; oferty z odbitym mailem wygasają wtedy dopiero po TTL zamiast od razu.
- [ ] `APP_URL` musi być ustawiony — bez niego mail z ofertą nie wychodzi (`offerEmail: failed`, log `[mail] … brak APP_URL`), bo link do zapłaty byłby pusty.
- [ ] **Redeploy**, potem Settings → **Cron Jobs**: `/api/cron/settle` (04:00 UTC) i **`/api/cron/waitlist` (05:00 UTC)**.
- [ ] `RESERVATION_TTL_SECONDS=120` — oferta z kolejki trwa tyle samo co zwykła rezerwacja (D25).

## 4. Dane

```bash
# Lokalnie, z .env.local wskazującym na Atlas — ceny kursów (D4) i czyste rezerwacje:
MONGODB_DB=pociag npm run seed
MONGODB_DB=pociag npm run reset -- --yes --prod
```

- `reset` czyści `reservations`, `stripe_events`, `rate_limits` i **[E3]** `loyalty_members` (pamięć podręczna punktów) przez `deleteMany` (indeksy zostają). **Salda w Voucherify zostają** — atak i tak używa za każdym razem nowych e-maili.
- **[E3]** Skrypt ostrzega o rezerwacjach z pobranymi punktami bez zwrotu: po resecie te punkty nie wrócą same. Najpierw `curl -H "Authorization: Bearer $CRON_SECRET" https://<adres>.vercel.app/api/cron/settle`, potem reset.
- **Nie resetuj, gdy ktoś jest w trakcie płatności**: płatność za rezerwację, której nie ma już w bazie, nie dostaje automatycznego zwrotu. Skrypt ostrzega o otwartych sesjach Stripe; zwrot zrobisz wtedy ręcznie w panelu Stripe (Payments → Refund).

### 4a. Dane Etapu IV — [E4]

Kursy przechodzą na czerwiec 2027 (D32): grudniowe odjeżdżają 4–5 grudnia 2026, a potem każda rezerwacja dostałaby `409 EVENT_DEPARTED`.

```bash
MONGODB_DB=pociag npm run seed      # 4 kursy: ic-1500-2027-06-04, eip-5300-2027-06-04, tlk-3820-2027-06-05, waitlist-test
MONGODB_DB=pociag npm run reset -- --yes --prod
```

- [ ] `seed` wypisuje usunięte stare kursy (`ic-1500-2026-12-04: usunięty …`). Rezerwacje na stare kursy zostają w bazie, ale strona ich kursu daje 404 — po teście CEO Etapu III nie są potrzebne; `reset` je czyści.
- [ ] `reset` czyści też `waitlist`, `waitlist_state` i `resend_events` i **ostrzega o ofertach w trakcie** (ktoś dostał mail z linkiem do zapłaty) — wtedy poczekaj TTL.
- [ ] Sprawdzenie: `curl -s https://projekt-pas.vercel.app/api/events/waitlist-test` → `seats: ["1-1","1-2"]`, `takenSeats: []`, `soldOut: false`.

## 5. Atak

```bash
# Lokalnie, pełny (z podpisanymi webhookami; serwer musi mieć ten sam STRIPE_WEBHOOK_SECRET):
node scripts/attack.mjs http://localhost:3000 --slow --webhook-secret whsec_dowolny_lokalny

# Na produkcji (bez --webhook-secret — nigdy nie podpisujemy zdarzeń produkcyjnym sekretem):
node scripts/attack.mjs https://<adres>.vercel.app
node scripts/attack.mjs https://<adres>.vercel.app --slow --skip-b5
# Bez Voucherify (np. gdy limit 100/h jest blisko):
node scripts/attack.mjs https://<adres>.vercel.app --skip-loyalty
```

- **[E3] Budżet Voucherify:** część punktowa ataku to ~12 wywołań bez `--slow` i ~21 z `--slow` (skrypt wypisuje szacunek na końcu). Nie puszczaj ataku z punktami częściej niż 3–4 razy na godzinę, a w godzinie testu CEO — wcale przed jego wejściem.
- **[E3]** Każdy przebieg używa nowych klientów `delivered+atk-<przebieg>-<n>@resend.dev` (1000 punktów na start), więc wyniki nie zależą od poprzednich przebiegów.

- [ ] Same PASS. Na produkcji B5 dodatkowo sprawdza, że podrobiony `x-forwarded-for` NIE omija limitu.

### 5a. Atak Etapu IV (lista oczekujących) — [E4]

```bash
# Lokalnie (serwer z RESEND_WEBHOOK_SECRET=<ten sam sekret>; MAIL_PROVIDER=log nic nie odbija, więc odbicie podpisuje skrypt):
node scripts/attack.mjs http://localhost:3000 --slow --webhook-secret whsec_dowolny_lokalny --resend-webhook-secret whsec_<base64>

# Na produkcji — po §2c, §2d, §3a i §4a:
node scripts/attack.mjs https://projekt-pas.vercel.app
node scripts/attack.mjs https://projekt-pas.vercel.app --slow --skip-b5
```

- Sekcja „Lista oczekujących” działa tylko na **wolnym** `waitlist-test` (oba miejsca wolne, nikt nie czeka). Inaczej wypisuje `SKIP … zrób reset albo poczekaj TTL` i ją pomija — szybki przebieg zostawia dwie nieopłacone rezerwacje `waitlist-test` na czas TTL, więc **między przebiegami odczekaj 2 minuty**.
- Szybki przebieg: walidacja zapisu, złe id → 404, `soldOut`, 5 równoległych zapisów tego samego e-maila (różna wielkość liter) → jeden zapis (Z60), pozycje 1, 2, 3 (Z58), odpowiedź bez e-maila i imienia (Z62), wypisanie, webhook Resend bez podpisu / sfałszowany → 400 (Z66), `/api/cron/waitlist` bez sekretu → 401. **Zero maili z ofertą.**
- `--slow`: po TTL + 15 s oferty dla osób 1 i 3 (Z64), obcy na zwolnione miejsce → `409` z komunikatem kolejki (Z56), 5× równolegle GET → jedna oferta na osobę (Z57), wypisanie z ofertą → rezerwacja zamknięta i miejsce dla następnej osoby (Z63), `bounced+atk-…@resend.dev` z ofertą → `missed` (webhook Resend, Z65; skrypt wypisuje czas) i oferta dla następnej. **4 maile z ofertą** (budżet 6, skrypt sprawdza i wypisuje liczbę).
- Na koniec skrypt wypisuje wszystkie swoje zapisy (`DELETE`). Za miejsce `waitlist-test` **nigdy nie płaci** — opłacone miejsce nie wraca do puli.

Wynik lokalny Etapu IV (2 grudnia 2026, `next start`, MongoDB 7 w Dockerze, TTL 20 s, `MAIL_PROVIDER=log`, `LOYALTY_PROVIDER=memory`, **bez klucza Stripe**): sekcja listy oczekujących **30/30 PASS** z `--slow --resend-webhook-secret` (odbity mail → `missed` po 2,1 s, 4 maile z ofertą, każdy w logu dokładnie raz) i 33/33 PASS w szybkim przebiegu z B5. Cały przebieg 105/115 — wszystkie 10 FAIL to scenariusze płatności Etapów II–III (`checkout` → 503 i webhook Stripe → 500 bez `STRIPE_SECRET_KEY` na tej maszynie: C1, C2, Z27, Z38, D16, Z53, Z39, Z12). **Do powtórzenia z kluczem `sk_test_` i na produkcji.**
- [ ] B5 „drugi klient z innej sieci”: w trakcie ataku zarezerwuj miejsce z telefonu na LTE — ma przejść.
- [ ] Po ataku: `reset` (atak zajmuje do 40 miejsc na czas TTL i kupuje kilka lokalnie).

Wynik lokalny Etapu II (TTL 20 s, prawdziwy klucz testowy Stripe): **55/55 PASS** z `--slow --webhook-secret` (A1, A2, B1–B5, C1–C4, Z6, Z11, Z12, Z27–Z30).

Wynik lokalny Etapu III (11 listopada 2026, TTL 20 s, `LOYALTY_PROVIDER=memory`, `MAIL_PROVIDER=log`, prawdziwy klucz testowy Stripe): **84/84 PASS** z `--slow --webhook-secret`. Dochodzą: saldo nowego klienta 1000 i tylko `{ email, points }` (Z49, Z52), złe `points` → 400 (Z37), ponad połowę ceny → `POINTS_OVER_LIMIT`, ponad saldo → `INSUFFICIENT_POINTS` (Z36), 5× „Zapłać” z 1000 pkt → jeden url i jedno pobranie (Z38), `POINTS_LOCKED` (Z45), `{ amount: 100 }` ignorowane (Z53), płatność 79 zł → `pointsEarned` 790 i powtórka bez drugiego naliczenia (D18, Z41), nieopłacona rezerwacja z 500 pkt → punkty wracają, a „Zapłać” daje 410 (Z39, Z40). Mail z biletem w logu dokładnie raz.

Wynik na produkcji Etapu III (11 listopada 2026, prawdziwy Voucherify sandbox i Resend, TTL 120 s): **67/67 PASS** szybki przebieg (~10 wywołań Voucherify) i **71/71 PASS** z `--slow --skip-b5` (~19 wywołań): A2 1,0 s, B4 1,2 s, C2 5× jeden właściciel, C4 410, zwrot 500 pkt po wygaśnięciu (Z39) i 410 po zwrocie (Z40). Naliczenie punktów po płatności i mail — ręcznie, §6a.

Wynik na produkcji (3 listopada 2026, `68136cf`): **43/43 PASS** szybki przebieg (B5: podrobione nagłówki IP dostają 429 — Vercel nadpisuje je sam) i **45/45 PASS** z `--slow --skip-b5` (A2 1,7 s, B4 1,9 s, C2 5× jeden właściciel, C4 410). Uwaga: przebieg `--slow` czekał 897 s, czyli produkcja miała wtedy TTL 900, a nie 120 — sprawdź `RESERVATION_TTL_SECONDS` przed testem CEO.

## 6. Test kart (ręcznie, na produkcji, po skonfigurowaniu webhooka)

| Krok | Oczekiwane | Lokalnie (bez webhooka, przez synchronizację GET) |
|---|---|---|
| Rezerwacja → „Zapłać 89,00 zł” → `4242 4242 4242 4242` | strona Stripe z opisem miejsca i kwotą → powrót → „Płatność w toku…” → bilet | ✅ bilet `FYC8-7YKK` |
| `4000 0000 0000 0002` | Stripe: „Karta została odrzucona”, rezerwacja dalej `held` | ✅ |
| Strzałka „wróć” na stronie Stripe | `/payment/cancel`: „Nic nie pobraliśmy” + licznik + „Zapłać ponownie” → ta sama sesja Stripe | ✅ |
| `4000 0025 0000 3155` | okno „3D Secure 2 Test Page” → Complete → bilet | ✅ bilet `2ZHK-HMZU` |
| Otwórz stronę Stripe, odczekaj > 2 min (TTL 120), zapłać 4242 | `/payment/success` → „Rezerwacja wygasła… zwrócimy” (po ok. 20 s); w Stripe Dashboard → Payments: płatność ze zwrotem | do zrobienia na produkcji (wymaga webhooka) |
| Developers → Webhooks → endpoint → zdarzenia | `checkout.session.completed` z odpowiedzią 200 | do zrobienia na produkcji |

## 6a. Test punktów i maila (ręcznie, na produkcji) — [E3]

Klient: `delivered+demo<N>@resend.dev` (nowy adres na każdą próbę — 1000 punktów na start).

| Krok | Oczekiwane | Wynik |
|---|---|---|
| `/reserve` → wpisz e-mail | pod polem „Masz 1000 pkt (10,00 zł)…” | ✅ |
| Rezerwacja IC 1500 → „Użyj wszystkich” | pole 1000, przycisk „Zapłać 79,00 zł” | ✅ |
| „Zapłać” → `4242…` | strona Stripe 79,00 zł z „punkty: −10,00 zł” → bilet z podsumowaniem „kartą 79,00 zł · punktami 1000 pkt · +790 pkt” | ✅ bilet `XEAB-2P5R`: pobrane 1000, kartą 7900, naliczone 790; webhook 200 |
| Resend → Emails | jeden mail „Bilet XXXX-XXXX — IC 1500 …”, status Delivered | ✅ wysłany raz (`ticketEmail: sent`), w panelu Resend status Delivered |
| Ponownie `/reserve` tym samym e-mailem | „Masz 790 pkt (7,90 zł)”; w Voucherify (Loyalty Hub → Members) karta z 790 | ✅ w Voucherify saldo 790 (dodane 1790, odjęte 1000) |
| Zakup bez punktów (nowy e-mail) | bilet „kartą 89,00 zł · +890 pkt”, saldo 1890 | ✅ bilet `XV74-JQPC`, saldo 1890 (mail „failed”: wtedy brakowało `RESEND_API_KEY` na Vercelu) |
| Spóźniona płatność z punktami (otwórz Stripe, czekaj > 2 min, zapłać) | bez biletu, zwrot w Stripe, punkty wracają (saldo znów 1000) | ✅ 1 grudnia: płatność 79,00 zł 1:49 min po wygaśnięciu → strona „Rezerwacja wygasła”, zwrot 79,00 zł w Stripe (`reason: late`), `refund-<id>` +1000 w Voucherify (saldo 1000), rezerwacja `expired` bez kodu; powtórzone zdarzenie (`async_payment_succeeded`) nie zrobiło drugiego zwrotu |
| `bounced+demo@resend.dev` | bilet jest; w Resend status Bounced | ✅ 1 grudnia: bilet `2MYU-JZH8` (1000 pkt, kartą 79,00 zł, +790), Resend przyjął wysyłkę raz (`ticketEmail: sent`); w panelu Resend status Bounced (odrzucenie widać tylko tam) |
| `stripe trigger checkout.session.completed` (Stripe CLI, konto sandbox) | webhook 200 w Stripe → Webhooks, nic się nie zmienia (II.B2) | ✅ 2 grudnia: `evt_1UiApNJPA6jgqdp3WyJD8WtP` → 200, w `stripe_events` `outcome: ignored`, żadna rezerwacja nie zmieniona, brak zwrotu; część (1) B2 (bez podpisu / zły podpis → 400) sprawdza `attack.mjs` (Z27) |

Test ręczny 26 listopada 2026. Wyszły przy nim dwa błędy konfiguracji, oba poprawione:
- **Endpoint webhooka w Stripe wskazywał stronę główną** (`https://projekt-pas.vercel.app/`), a nie `/api/webhooks/stripe`. Stripe dostawał 200 od strony głównej i pokazywał 0% błędów, ale żadne zdarzenie nie trafiało do naszego kodu; bilety powstawały tylko przez dopytanie Stripe ze strony sukcesu. Po poprawce: ponowne wysłanie zdarzenia z panelu (II.B1) → 200, ten sam bilet, a nowa płatność → webhook 200.
- **Na Vercelu brakowało `RESEND_API_KEY`** → mail „failed”, bilet działał (D19).
- Wszystkie testy ręczne Etapu III zrobione.

## 6b. Test listy oczekujących (ręcznie, na produkcji) — [E4]

Robi lider po §2c, §2d, §3a i §4a. **Nikt nie odświeża stron w trakcie** — kolejkę ma przesuwać zegar (Z69). Godziny zapisuj z historii cron-job.org i z Resend → Emails.

| # | Krok | Oczekiwane | Wynik |
|---|---|---|---|
| 1 | `/events/waitlist-test` → zarezerwuj `1-1` (`delivered+zajety1@resend.dev`) i `1-2` (`delivered+zajety2@resend.dev`), **nie płać** | strona kursu: „Wszystkie miejsca zajęte” i formularz „Powiadom mnie” nad mapą | |
| 2 | „Powiadom mnie”: `delivered+kolejka1@resend.dev`, potem `bounced+kolejka@resend.dev`, potem `delivered+kolejka2@resend.dev` (każdy w osobnej karcie) | strony `/waitlist/<id>`: „1.”, „2.”, „3.” w kolejce | |
| 3 | Ten sam e-mail co w 2 (wielkimi literami) w nowej karcie | ten sam adres `/waitlist/<id>` co wcześniej (Z60) | |
| 4 | Czekaj 2–3 min, **nic nie odświeżaj** | cron-job.org → History: 200; Resend → Emails: mail z ofertą dla `kolejka1` i dla `bounced+kolejka` (dwa miejsca, dwie pierwsze osoby) | |
| 5 | Resend: mail do `bounced+kolejka` → status **Bounced**; Webhooks → `email.bounced` → 200 | w ciągu minuty strona kolejki `bounced+kolejka`: „Oferta przepadła”; Resend: mail z ofertą dla `kolejka2` | |
| 6 | Strona kolejki `kolejka1` → „Przejdź do płatności” → baner „Miejsce z listy oczekujących — czeka na Ciebie do HH:MM” → „Użyj wszystkich” → `4242…` | bilet „kartą 19,00 zł · punktami 1000 pkt · +190 pkt”; strona kolejki `kolejka1`: „Kupiłeś bilet” | |
| 7 | `kolejka2` **nie płaci**, czekaj TTL + 1 min | strona kolejki `kolejka2`: „Oferta przepadła”; `GET /api/events/waitlist-test` → `soldOut: false`, `takenSeats: ["1-1"]` (opłacone miejsce `kolejka1` zostaje) | |
| 8 | Nowy zapis po wypisaniu: jeszcze raz zajmij wolne miejsce, zapisz `delivered+kolejka3@resend.dev`, „Wypisz mnie” → potwierdź | „Wypisałeś się”, `soldOut` wraca do stanu z samych rezerwacji | |
| 9 | Po teście: `MONGODB_DB=pociag npm run reset -- --yes --prod` | `waitlist-test` znów wolny (opłacone miejsce z kroku 6 inaczej zostałoby zajęte na zawsze) | |

Budżet: test zużywa ~5 maili Resend (3 oferty, 1 odbicie, 1 bilet) i ~9 wywołań Voucherify (nowy klient z punktami).

## 7. Kontrakt CEO — curl-e do skopiowania

```bash
B=https://<adres>.vercel.app
E=ic-1500-2027-06-04

curl -s $B/api/events                      # kursy z price (grosze)
curl -s $B/api/events/$E                   # { event, takenSeats }
curl -s -X POST $B/api/reservations -H 'content-type: application/json' \
  -d '{"eventId":"'$E'","seatId":"2-14","customerName":"Jan Kowalski","email":"jan@example.com"}'
# → 201 { reservationId, expiresAt, amount }; to samo jeszcze raz → 200 z tą samą rezerwacją (B1)
curl -s -X POST $B/api/reservations/<reservationId>/checkout
# → 200 { url } (strona Stripe; ponownie ten sam url); po czasie 410; opłacona 409
curl -s $B/api/reservations/<reservationId>  # { status: held|paid|expired, amount, expiresAt, code? }
curl -s -X POST $B/api/webhooks/stripe -d '{}'  # → 400 INVALID_SIGNATURE
# [E3] punkty
curl -s "$B/api/loyalty?email=delivered%2Bjan%40resend.dev"   # → { email, points: 1000 }
curl -s -X POST $B/api/reservations/<reservationId>/checkout -H 'content-type: application/json' -d '{"points":1000}'
# → 200 { url, pointsUsed: 1000, cardAmount: 7900 }; inna liczba potem → 409 POINTS_LOCKED
curl -s $B/api/reservations/<reservationId>/points         # → { balance, maxPoints, pointsUsed, locked }
curl -s -i $B/api/cron/settle                               # → 401 bez sekretu
# [E4] lista oczekujących (waitlist-test: dwa miejsca — najpierw zajmij oba)
curl -s $B/api/events/waitlist-test                         # → { event, takenSeats, soldOut }
curl -s -X POST $B/api/events/waitlist-test/waitlist -H 'content-type: application/json' \
  -d '{"customerName":"Ola Kolejkowa","email":"delivered+ola@resend.dev"}'
# → 201 { waitlistId, position } (wolne miejsca → 409 EVENT_NOT_SOLD_OUT; ten sam e-mail → 200 i ten sam waitlistId)
curl -s $B/api/waitlist/<waitlistId>                        # → { waitlistId, eventId, status, position, reservationId?, offerExpiresAt? }
curl -s -X DELETE $B/api/waitlist/<waitlistId>              # → status left (po zakupie 409 ALREADY_PAID)
curl -s -i $B/api/cron/waitlist                             # → 401 bez sekretu
curl -s -i -X POST $B/api/webhooks/resend -d '{}'           # → 400 INVALID_SIGNATURE
# [E5] partnerzy (klucz w $KA z read -s, §8.5) — pełny opis: /docs
curl -s -i $B/api/partner/v1/events                         # → 401 UNAUTHORIZED, WWW-Authenticate: Bearer
curl -s -H "Authorization: Bearer $KA" $B/api/partner/v1/events   # → to samo co /api/events + X-RateLimit-*
curl -s -X POST $B/api/partner/v1/reservations -H "Authorization: Bearer $KA" -H 'Idempotency-Key: zam-1' \
  -H 'content-type: application/json' -d '{"eventId":"partner-test","seatId":"1-5","customerName":"Jan","email":"jan@example.com"}'
# → 201 { reservationId, expiresAt }; ten sam klucz → ta sama odpowiedź + Idempotent-Replayed: true; inna treść → 400 IDEMPOTENCY_KEY_REUSED
curl -s -X POST $B/api/partner/v1/reservations/<id>/confirm -H "Authorization: Bearer $KA"   # → 200 { code }
curl -s -X POST $B/api/partner/v1/webhooks -H "Authorization: Bearer $KA" -H 'content-type: application/json' \
  -d '{"url":"https://webhook.site/<uuid>"}'                # → 201 { webhookId, secret }; http://localhost → 400
curl -s -i $B/api/cron/partner-events                       # → 401 bez sekretu
curl -s -i -X POST $B/api/mcp                               # → 401 bez klucza (MCP: Streamable HTTP, Bearer)
```

## 8. Etap V — partnerzy, webhooki, asystent MCP — [E5]

Robi lider, po merge kart A, B, C i `npm run build` na świeżym `master` (§1). Kolejność: §8.1 → §8.6. Atlas, Vercel, `CRON_SECRET` i cron-job.org są z Etapu IV.

### 8.1 Dane: `partner-test` (D47)

```bash
MONGODB_DB=pociag npm run seed      # dochodzi kurs partner-test (40 miejsc, 19,00 zł) — tylko do potwierdzeń w ataku
MONGODB_DB=pociag npm run reset -- --yes --prod   # tylko gdy nikt nie płaci (§4)
```

- [ ] `reset` czyści `partner_idempotency`, `partner_webhooks`, `partner_events` i `webhook_deliveries`, a **kolekcję `partners` (klucze) zostawia** — wypisuje „Zachowani partnerzy (klucze API, D47): N”. Reset nie unieważnia kluczy, które ma CEO.
- [ ] Sprawdzenie: `curl -s https://projekt-pas.vercel.app/api/events/partner-test` → 40 miejsc, `takenSeats: []`.
- Każdy przebieg ataku kupuje (potwierdza) najwyżej 3 miejsca `partner-test` — opłacone nie wracają. Po ~10 przebiegach atak wypisze `SKIP … npm run reset`.

### 8.2 Klucze `partner-a` i `partner-b` (D34)

```bash
MONGODB_DB=pociag npm run partner:key -- partner-a "Partner A"
MONGODB_DB=pociag npm run partner:key -- partner-b "Partner B"
```

- [ ] Każde polecenie wypisuje klucz `knd_test_…` **jeden raz** — w bazie zostaje tylko SHA-256 i 4 ostatnie znaki. `MONGODB_DB=pociag` z wiersza poleceń wygrywa z `.env.local`; skrypt wypisuje nazwę bazy — sprawdź, że to `pociag`.
- [ ] Klucze przekaż CEO **prywatnie** (komunikator 1:1, nie kanał zespołu). **Nigdy** do repo, czatu z agentem, logów, zrzutów ekranu ani do opisu PR.
- [ ] Do ataku na produkcji klucze idą tylko przez env w Twoim terminalu (`ATTACK_PARTNER_KEY_A`, `ATTACK_PARTNER_KEY_B`, §8.5). Nie wpisuj ich w argumenty — zostają w historii powłoki; użyj `read -s`.
- [ ] **Rotacja po teście CEO:** to samo polecenie jeszcze raz → nowy klucz, stary od razu `401`. Wyciek klucza: `npm run partner:key -- partner-a --disable` (klucz `401`, dane zostają).

### 8.3 cron-job.org — drugie zadanie: zdarzenia partnerów (D41)

Bez zegara `reservation.expired` wyszłoby dopiero przy odczycie rezerwacji, a ponowienia nieudanych dostaw (1 min, 5 min, 15 min, 1 h, …) w ogóle by nie ruszyły.

- [ ] cron-job.org → **Create cronjob** (obok zadania listy oczekujących z §2d):
  - URL: `https://projekt-pas.vercel.app/api/cron/partner-events`,
  - harmonogram: **co minutę**,
  - Advanced → **Headers**: `Authorization` = `Bearer <CRON_SECRET>` (ta sama wartość co w §2d),
  - metoda `GET`, **timeout 30 s** (dostawa jednego zdarzenia ma 5 s timeoutu; reszta zostaje na kolejny przebieg), powiadomienia o błędach na mail lidera.
- [ ] Po kilku minutach: **History** — **200** z treścią `{"events":…,"delivered":…,"failed":…}`. `401` = zły nagłówek.
- [ ] Bez sekretu:

  ```bash
  curl -i https://projekt-pas.vercel.app/api/cron/partner-events                                       # → 401
  curl -s -H "Authorization: Bearer $CRON_SECRET" https://projekt-pas.vercel.app/api/cron/partner-events   # → 200
  ```

### 8.4 Vercel — sprawdzenie zmiennych

- [ ] **`PARTNER_WEBHOOK_ALLOW_LOCAL` NIE jest ustawione** w Production ani Preview (Settings → Environment Variables). Kod i tak je ignoruje, gdy jest `VERCEL_ENV`, ale nie zostawiamy go nigdzie poza `.env.local`.
- [ ] `APP_URL=https://projekt-pas.vercel.app` — bez niego `reserve_seat` w MCP odpowiada `INTERNAL_ERROR` (nie da linku do zapłaty).
- [ ] `RESERVATION_TTL_SECONDS=120` — rezerwacje partnera trwają tyle samo co zwykłe.
- [ ] Redeploy po każdej zmianie zmiennych.
- [ ] Sprawdzenie końcowe: `curl -s -o /dev/null -w "%{http_code}\n" https://projekt-pas.vercel.app/docs` → 200; `curl -i https://projekt-pas.vercel.app/api/partner/v1/events` → 401 z `WWW-Authenticate: Bearer`.

### 8.5 Atak Etapu V

```bash
read -s ATTACK_PARTNER_KEY_A && export ATTACK_PARTNER_KEY_A   # wklej klucz partner-a, Enter (nic się nie wyświetli)
read -s ATTACK_PARTNER_KEY_B && export ATTACK_PARTNER_KEY_B
node scripts/attack.mjs https://projekt-pas.vercel.app
node scripts/attack.mjs https://projekt-pas.vercel.app --slow --skip-b5
# sama sekcja partnerów (bez Voucherify i maili):
node scripts/attack.mjs https://projekt-pas.vercel.app --skip-b5 --skip-loyalty --skip-waitlist
```

- Sekcja „[E5] Partnerzy” (kod w `scripts/attack-partner.mjs`): auth (Z76), format błędów (D35), `events` == publiczne (D40), rezerwacje i walidacja (Z79), izolacja partnerów (Z77, Z93), `Idempotency-Key` (D39, Z80), confirm 5× równolegle (D38), `PARTNER_RESERVATION`, MCP (D44, Z91), webhook na nowy adres webhook.site z podpisem sprawdzonym kodem z `/docs` (D41, D42, Z84, Z89), SSRF (Z86), DELETE webhooka (D43), na końcu limit 65 żądań → 60 × 200 + 429, klucz B w tym czasie 200 (D36, Z78).
- `--slow`: rezerwacja partnera bez potwierdzenia → po TTL `reservation.expired` na webhook.site (skrypt wypisuje opóźnienie po `expiresAt`; na produkcji robi to zegar z §8.3 — do ~70 s), brak `ticket.purchased` dla niej (Z82), confirm po TTL + 5 s → `410`.
- Budżet na przebieg: **najwyżej 3 potwierdzenia** `partner-test` (skrypt sprawdza i wypisuje), **zero maili** (sprzedaż partnera nie wysyła biletu, MCP nie płaci), **jeden adres webhook.site**. Na końcu: liczba potwierdzeń, żądań na klucz i odebranych zdarzeń.
- Limit 60/min na klucz: sekcja liczy własne żądania i zwalnia przed limitem; test limitu jest ostatni i czeka na puste okno (~1 min).
- Bez kluczy w env sekcja wypisuje `SKIP` (reszta ataku bez zmian).

Wynik lokalny Etapu V (11 grudnia 2026, `next dev`, TTL 120 s, lokalne klucze `partner-a`/`partner-b`, prawdziwy webhook.site, bez `--webhook-secret`): sama sekcja partnerów **86/86 PASS** (2 potwierdzenia, 113 żądań kluczem A, 5 kluczem B, `ticket.purchased` z poprawnym podpisem od razu po confirm, 65 żądań → 60 × 200 + 5 × 429, `Retry-After` 60 s); pełny przebieg z `--slow` **163/163 PASS** (`reservation.expired` 5 s po `expiresAt` — lokalnie bez zegara wyzwolone odczytem rezerwacji; brak `ticket.purchased` dla wygasłej; confirm po TTL → `410`; ~19 wywołań Voucherify, 3 oferty w logu). **Do powtórzenia na produkcji** po §8.1–§8.4 — tam `reservation.expired` tworzy zegar, skrypt wypisze opóźnienie.

### 8.6 MCP Inspector na produkcji

```bash
npx @modelcontextprotocol/inspector
```

- [ ] Transport **Streamable HTTP**, URL `https://projekt-pas.vercel.app/api/mcp`, Authentication → Bearer, klucz `partner-b` (wklejany w okno Inspectora, nie w terminal).
- [ ] **Connect** → Tools → **List Tools**: `search_events`, `get_seats`, `reserve_seat`, `get_reservation`.
- [ ] `search_events` z `{"date":"2027-06-04"}` → IC 1500 i EIP 5300 z `departureLocal` i `priceLabel`.
- [ ] Bez klucza → `401`.

## 9. Test ręczny Etapu V (na produkcji) — [E5]

Robi lider po §8. Godziny zapisuj z webhook.site i historii cron-job.org. Klucze tylko w `read -s` (§8.5).

```bash
B=https://projekt-pas.vercel.app
read -s KA && export KA     # klucz partner-a
read -s KB && export KB     # klucz partner-b
```

| # | Krok | Oczekiwane | Wynik |
|---|---|---|---|
| 1 | webhook.site → skopiuj „Your unique URL” (karta A). `curl -s -X POST $B/api/partner/v1/webhooks -H "Authorization: Bearer $KA" -H 'content-type: application/json' -d '{"url":"<URL A>"}'` | `201 { webhookId, secret }` — sekret zapisz w pliku poza repo | |
| 2 | To samo dla partner-b na **drugi** adres webhook.site (karta B) | `201`, inny `webhookId` i `secret` | |
| 3 | `curl -s -X POST $B/api/partner/v1/reservations -H "Authorization: Bearer $KA" -H 'Idempotency-Key: demo-1' -H 'content-type: application/json' -d '{"eventId":"partner-test","seatId":"2-20","customerName":"Jan Partnerski","email":"delivered+partner@resend.dev"}'`, potem **to samo jeszcze raz** | `201 { reservationId, expiresAt }`; powtórka: ta sama odpowiedź + nagłówek `Idempotent-Replayed: true` (`curl -i`) | |
| 4 | `curl -s -X POST $B/api/partner/v1/reservations/<id>/confirm -H "Authorization: Bearer $KA"` | `200 { code }`; w ciągu kilku s na karcie A webhook.site `ticket.purchased` z `paidWith: "partner"`, bez e-maila; karta B — nic | |
| 5 | Podpis (do 5 min od wysłania): body z webhook.site (Raw content) do `body.json` poza repo, `read -s WEBHOOK_SECRET && export WEBHOOK_SECRET` (sekret z kroku 1), `node scripts/verify-webhook.mjs body.json <X-Timestamp> <X-Signature>` — kod przeklejony z `/docs` | `true` (zmień jeden znak body → `false`) | |
| 6 | Rezerwacja jak w 3 (nowy `Idempotency-Key`, `seatId` `2-19`), **bez confirm**; czekaj | po TTL (2 min) + do minuty: `reservation.expired` na karcie A; cron-job.org → History: 200; confirm tej rezerwacji → `410` | |
| 7 | Claude Code z serwerem MCP partner-b (`claude mcp add --transport http konduktor $B/api/mcp --header "Authorization: Bearer $KB"`): „znajdź mi wolne miejsce na piątek 4 czerwca do Krakowa” → „zarezerwuj miejsce przy oknie dla Ola Asystentka, delivered+asystent@resend.dev”. Klucz trafia do lokalnej konfiguracji Claude Code — usuń serwer po teście (krok 13) | Claude woła `search_events` → `get_seats` → `reserve_seat`, podaje link `…/reservations/<id>` | |
| 8 | Link z 7 w przeglądarce (bez banera partnera — rezerwację asystenta opłaca klient) → „Użyj wszystkich” punktów → `4242 4242 4242 4242` | bilet „kartą … · punktami 1000 pkt”; mail z biletem na `delivered+asystent@resend.dev` | |
| 9 | Karta B webhook.site | `ticket.purchased` z `channel: "mcp"`, `paidWith: "customer"`; karta A — **nic** | |
| 10 | „Sprawdź moją rezerwację” w Claude (`get_reservation`) | `paid` z kodem biletu | |
| 11 | `for i in $(seq 70); do curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $KA" $B/api/partner/v1/events; done \| sort \| uniq -c` | `60 200`, `10 429`; w tej samej minucie kluczem B → 200 | |
| 12 | `DELETE $B/api/partner/v1/webhooks/<webhookId A>` (z kluczem A), drugi raz, potem kluczem B | `200`, `200`, `404` | |
| 13 | Po teście: `claude mcp remove konduktor`, rotacja kluczy (§8.2), `reset` (§8.1) | stare klucze → `401`; `partner-test` znów wolny | |

Budżet: 1 mail Resend (bilet z kroku 8), ~9 wywołań Voucherify, 1 potwierdzenie `partner-test`.

## Znane zachowania (świadome)

- Zepsute `%`-kodowanie w ścieżce Next.js odrzuca przed naszym kodem: `400` jako HTML (CONTRACT.md §3).
- Lokalnie po 400 na body > 10 kB Node zamyka połączenie keep-alive; `attack.mjs` ponawia i pokazuje `UWAGA`. Na Vercelu połączenie trzyma proxy.
- Limit 40 / 10 s na IP liczy też złe żądania i działa przed walidacją: 41. checkout `abc` w oknie to 429, nie 404.
- Płatność potwierdzona do 10 s po `expiresAt` jest jeszcze przyjmowana (D8); strona sukcesu czeka 20 s po czasie, zanim powie o zwrocie.
- Na stronie Stripe są też BLIK i Klarna (metody płatności włączone w sandboxie). Webhook obsługuje płatności odroczone (`async_payment_succeeded`); na demo pokazuj kartę.
- **[E3]** Zwrot punktów rusza 30 s po wygaśnięciu (zapas na płatność potwierdzoną w ostatniej chwili, D8) — przy odczycie rezerwacji, odczycie salda tego e-maila, w webhooku spóźnionej płatności i raz dziennie w cronie.
- **[E3]** Punkty za zakup dochodzą po odpowiedzi (`after()`), zwykle w ciągu sekundy; `pointsEarned` jest w API od razu.
- **[E3]** `GET /api/loyalty` pozwala sprawdzić saldo dowolnego e-maila (wymóg PDF) — świadomie, odpowiedź ma tylko `email` i `points` (Z49).
- **[E4]** Miejsce po wygasłej rezerwacji trafia do kolejki 10 s po `expiresAt` (D27 — okno na spóźnioną płatność), a do pierwszego odczytu albo przebiegu zegara (najwyżej minuta). Oferta trwa tyle co rezerwacja (TTL), najpóźniej do odjazdu.
- **[E4]** Strona kolejki przy `missed` mówi jednym zdaniem „nie zdążyłeś zapłacić albo mail nie doszedł” — odpowiedź API nie ma powodu (`missedReason` jest tylko w bazie).
- **[E4]** Poprawny, ale cudzy adres e-mail na liście trzyma ofertę do końca TTL — tak samo jak zwykła rezerwacja z Etapu I (świadome ryzyko Z61). Odbity adres (`bounced@…`) oddaje miejsce od razu.
- **[E5]** Rezerwacja z API partnera wygasa (i dostaje `reservation.expired`) zaraz po `expiresAt`, a rezerwacja asystenta MCP 60 s po `expiresAt` — klient może jeszcze kończyć płatność kartą (D41). Zdarzenie tworzy zegar z §8.3 (najwyżej minuta) albo pierwszy odczyt rezerwacji.
- **[E5]** Odpowiedź `409 PARTNER_HOLD_LIMIT` z `Idempotency-Key` jest zapamiętana na 24 h jak każdy 409 (D39): partner, który powtórzy to samo zamówienie z tym samym kluczem, dostanie ten sam 409 — po zwolnieniu limitu trzeba nowego klucza.
- **[E5]** Metoda, której endpoint partnera nie ma (np. `GET /api/partner/v1/webhooks`), dostaje od Next.js puste `405` — bez formatu `{ error: { code, message } }` (zgłoszone właścicielom kart, PR Etapu V).
