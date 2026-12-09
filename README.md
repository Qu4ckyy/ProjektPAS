# Pociąg — PAS S01

System rezerwacji miejsc w pociągach z płatnością Stripe (tryb testowy). Next.js 15 (App Router) + TypeScript + Tailwind + MongoDB Atlas + Stripe, wdrożenie na Vercel.

**Źródło prawdy: [CONTRACT.md](CONTRACT.md).** Prompty z wcześniejszych etapów: [PROMPTY-ETAP-1.md](PROMPTY-ETAP-1.md), [PROMPTY-ETAP-2.md](PROMPTY-ETAP-2.md). Wdrożenie: [DEPLOY.md](DEPLOY.md). Demo: [DEMO.md](DEMO.md).

## Uruchomienie

```bash
npm install
cp .env.example .env.local   # uzupełnij MONGODB_URI i swoją MONGODB_DB
npm run seed                 # kursy do kolekcji events (bezpiecznie puszczać wiele razy)
npm run dev                  # http://localhost:3000
```

Aplikacja wymaga bazy: bez `MONGODB_URI` w `.env.local` rozkład jazdy, mapa i całe API rezerwacji zwracają błąd.
Indeksy kolekcji `reservations` zakłada samo pierwsze połączenie (i `npm run seed`), więc w Atlasie nie trzeba nic robić ręcznie.

`npm test` też potrzebuje `MONGODB_URI` w `.env.local`, ale zawsze sam przełącza się na bazę `pociag_test` i ją czyści, więc nie rusza Twoich danych.

| Skrypt | Co robi |
|---|---|
| `npm run dev` | serwer deweloperski |
| `npm run build` | build produkcyjny |
| `npm run lint` | ESLint |
| `npm run seed` | wgrywa kursy do kolekcji `events` (Kamil) |
| `npm test` | testy vitest (Eryk), na bazie `pociag_test` |
| `npm run attack -- <URL> [--slow --ttl 120]` | atak na API wg CONTRACT.md §7 (Mateusz) |
| `npm run reset -- --yes` | czyści rezerwacje i wgrywa kursy od nowa (`--prod` dla bazy `pociag`) |
| `npm run partner:key -- <id> "<nazwa>"` | **[E5]** nowy klucz API partnera (wypisany raz; stary przestaje działać) |

## Stripe lokalnie (Etap II)

Płatności działają wyłącznie w trybie testowym. Klucz `sk_test_…` dostajesz od lidera, wpisujesz tylko do `.env.local`.

```bash
brew install stripe/stripe-cli/stripe
stripe login
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

`stripe listen` wypisze `whsec_…` — to jest `STRIPE_WEBHOOK_SECRET` do `.env.local`. Zostaw to okno otwarte, gdy testujesz płatności.

| Karta testowa | Wynik |
|---|---|
| `4242 4242 4242 4242` | płatność udana |
| `4000 0000 0000 0002` | odmowa |
| `4000 0025 0000 3155` | 3D Secure (dodatkowe potwierdzenie) |

Data ważności: dowolna przyszła, CVC: dowolne trzy cyfry. Bilet pojawia się dopiero po webhooku `checkout.session.completed`.

## Punkty i maile lokalnie (Etap III)

Punkty prowadzi Voucherify (Loyalty Hub, program „Konduktor punkty”), maile wysyła Resend. Obie usługi mają tryb lokalny, który niczego nie wysyła:

| Zmienna | Lokalnie (domyślnie) | Prawdziwa usługa |
|---|---|---|
| `LOYALTY_PROVIDER` | `memory` — punkty w pamięci serwera, znikają po restarcie | `voucherify` (klucze od lidera) |
| `MAIL_PROVIDER` | `log` — treść maila w konsoli serwera | `resend` (klucz od lidera) |

- **Sandbox Voucherify przyjmuje 100 wywołań na godzinę na cały zespół.** Prawdziwy Voucherify włączaj tylko na krótkie sprawdzenie, nie odświeżaj strony w pętli i nie puszczaj na nim testów (testy same wymuszają `memory` i `log`).
- **Resend bez własnej domeny** dostarcza tylko na adres właściciela konta i adresy testowe: `delivered@resend.dev` (doręczony), `bounced@resend.dev` (odrzucony), z dowolną etykietą po `+`, np. `delivered+jan@resend.dev`. Inny adres → mail „failed”, bilet działa normalnie.
- Na Vercelu kod zawsze używa `voucherify` i `resend` — `memory` i `log` są tam ignorowane.

## Lista oczekujących lokalnie (Etap IV)

Kurs **`waitlist-test`** (R 10901 Warszawa Centralna → Warszawa Zachodnia) ma tylko dwa miejsca, `1-1` i `1-2`, więc łatwo go wyprzedać. Po `git pull` wgraj kursy od nowa: `npm run seed` (kursy przechodzą na czerwiec 2027, stare grudniowe znikają).

W `.env.local` ustaw krótki czas rezerwacji i sekret zegara:

```
RESERVATION_TTL_SECONDS=60
CRON_SECRET=dowolny-lokalny-ciag-min-32-znaki-1234567890
```

1. `npm run dev`, otwórz `/events/waitlist-test` i zarezerwuj `1-1` i `1-2` z dwóch różnych e-maili (np. `delivered+a@resend.dev`, `delivered+b@resend.dev`). Nie płać.
2. Odśwież `/events/waitlist-test` — zamiast mapy jest „Wszystkie miejsca zajęte” i formularz „Powiadom mnie”. Zapisz się, np. jako `delivered+w1@resend.dev`; trafisz na stronę kolejki `/waitlist/<id>` z pozycją. Drugi zapis (inny e-mail) dostaje pozycję 2.
3. Po TTL + 10 s (D27) odśwież stronę kolejki albo puść zegar ręcznie:

   ```bash
   curl -H "Authorization: Bearer $CRON_SECRET" localhost:3000/api/cron/waitlist
   ```

4. Strona kolejki pokazuje „Zwolniło się miejsce” i „Przejdź do płatności”, a w konsoli serwera jest mail z ofertą (`MAIL_PROVIDER=log`). Dalej płacisz jak zwykle (Stripe `4242 4242 4242 4242`).
5. „Wypisz mnie” w trakcie oferty oddaje miejsce następnej osobie, a gdy nikt nie czeka — wraca do puli (`soldOut: false`).

Zegar na produkcji to cron-job.org co minutę (`GET /api/cron/waitlist` z tym samym nagłówkiem) i zapasowy Vercel Cron raz dziennie.

## Partnerzy i asystent AI lokalnie (Etap V)

Dokumentacja dla partnerów: [`/docs`](http://localhost:3000/docs). Po `git pull`: `npm install` (nowe zależności MCP) i `npm run seed` (nowy kurs **`partner-test`**).

1. Lokalny klucz partnera (wypisany jeden raz — **nie wklejaj go do czatu z agentem ani do repo**):

   ```bash
   npm run partner:key -- partner-a "Partner A"
   export KONDUKTOR_KEY=<klucz z wyjścia>
   ```

2. API partnera:

   ```bash
   curl localhost:3000/api/partner/v1/events -H "Authorization: Bearer $KONDUKTOR_KEY"
   curl -X POST localhost:3000/api/partner/v1/reservations -H "Authorization: Bearer $KONDUKTOR_KEY" \
     -H "Idempotency-Key: test-1" \
     -d '{"eventId":"partner-test","seatId":"1-1","customerName":"Jan Partner","email":"jan@example.com"}'
   curl -X POST localhost:3000/api/partner/v1/reservations/<reservationId>/confirm -H "Authorization: Bearer $KONDUKTOR_KEY"
   ```

3. Webhooki: adres z [webhook.site](https://webhook.site) albo — z `PARTNER_WEBHOOK_ALLOW_LOCAL=1` w `.env.local` — `http://localhost:…`. Zegar zdarzeń:

   ```bash
   curl -H "Authorization: Bearer $CRON_SECRET" localhost:3000/api/cron/partner-events
   ```

4. MCP: `npx @modelcontextprotocol/inspector` (transport Streamable HTTP, adres `http://localhost:3000/api/mcp`, nagłówek `Authorization: Bearer <klucz>`) albo Claude Code: `claude mcp add --transport http konduktor http://localhost:3000/api/mcp --header "Authorization: Bearer $KONDUKTOR_KEY"`.

## Kto co zrobił (Etap I)

| Osoba | Karta | PR |
|---|---|---|
| Mateusz (lider) | szkielet, frontend kart B + C, nazwa i logo, atak i wdrożenie | #1, #4, #5, #6 |
| Kamil | A: rozkład jazdy i mapa wagonu (backend + frontend) | #2 |
| Eryk | B + C backend: rezerwacja, zakup, wygasanie, testy | #3 |

Pliki i ich właściciele: CONTRACT.md §6. Edytujesz tylko swoje — zmiana w cudzym pliku idzie przez lidera.

## Zasady

- Branch na kartę, PR do `master`, review robi lider.
- Conventional Commits: `feat:`, `fix:`, `test:`, `chore:`, `docs:`.
- Przed PR: `npm run build`, `npm run lint`, `npm test`.
