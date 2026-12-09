// Dane przykładowe: 3 kursy, 2 wagony × 20 miejsc, ceny w groszach (CONTRACT.md §2, D4), [E4] daty w czerwcu 2027 (D32)
// i kurs waitlist-test z dwoma miejscami do sprawdzania listy oczekujących, [E5] kurs partner-test do potwierdzania
// sprzedaży przez partnera w ataku (D47). Właściciel: Kamil. Wgrywa je npm run seed.
import type { TrainEvent, Wagon } from "@/lib/types";

const WAGONS: Wagon[] = [
  { number: 1, seats: 20 },
  { number: 2, seats: 20 },
];

/** [E4] Jeden wagon z dwoma miejscami — dwie rezerwacje wyprzedają kurs (D32). */
const WAITLIST_WAGONS: Wagon[] = [{ number: 1, seats: 2 }];

/** [E4] _id kursu do testów listy oczekujących (D32) — używa go też scripts/attack.mjs. */
export const WAITLIST_TEST_EVENT_ID = "waitlist-test";

/** [E5] _id kursu, na którym atak potwierdza sprzedaż partnera (D47) — opłacone miejsce nie wraca do puli. */
export const PARTNER_TEST_EVENT_ID = "partner-test";

function seatsFor(wagons: Wagon[]): string[] {
  return wagons.flatMap((w) => Array.from({ length: w.seats }, (_, i) => `${w.number}-${i + 1}`));
}

// Godziny w UTC; w czerwcu Warszawa = UTC+2 (06:15Z = 08:15 w Warszawie). Godziny w Warszawie jak w Etapach I–III.
export const sampleEvents: TrainEvent[] = [
  {
    _id: "ic-1500-2027-06-04",
    title: "IC 1500 Warszawa Centralna → Kraków Główny",
    trainNumber: "IC 1500",
    price: 8900, // 89,00 zł
    from: "Warszawa Centralna",
    to: "Kraków Główny",
    startsAt: "2027-06-04T06:15:00.000Z",
    arrivesAt: "2027-06-04T08:42:00.000Z",
    wagons: WAGONS,
    seats: seatsFor(WAGONS),
  },
  {
    _id: "eip-5300-2027-06-04",
    title: "EIP 5300 Gdańsk Główny → Warszawa Centralna",
    trainNumber: "EIP 5300",
    price: 12900, // 129,00 zł
    from: "Gdańsk Główny",
    to: "Warszawa Centralna",
    startsAt: "2027-06-04T12:05:00.000Z",
    arrivesAt: "2027-06-04T14:52:00.000Z",
    wagons: WAGONS,
    seats: seatsFor(WAGONS),
  },
  {
    _id: "tlk-3820-2027-06-05",
    title: "TLK 3820 Wrocław Główny → Poznań Główny",
    trainNumber: "TLK 3820",
    price: 5900, // 59,00 zł
    from: "Wrocław Główny",
    to: "Poznań Główny",
    startsAt: "2027-06-05T15:30:00.000Z",
    arrivesAt: "2027-06-05T18:01:00.000Z",
    wagons: WAGONS,
    seats: seatsFor(WAGONS),
  },
  {
    _id: WAITLIST_TEST_EVENT_ID,
    title: "R 10901 Warszawa Centralna → Warszawa Zachodnia",
    trainNumber: "R 10901",
    price: 2900, // 29,00 zł
    from: "Warszawa Centralna",
    to: "Warszawa Zachodnia",
    startsAt: "2027-06-06T08:00:00.000Z", // 10:00 w Warszawie
    arrivesAt: "2027-06-06T08:08:00.000Z",
    wagons: WAITLIST_WAGONS,
    seats: seatsFor(WAITLIST_WAGONS), // ["1-1", "1-2"]
  },
  {
    _id: PARTNER_TEST_EVENT_ID,
    title: "R 10903 Warszawa Centralna → Warszawa Wschodnia",
    trainNumber: "R 10903",
    price: 1900, // 19,00 zł
    from: "Warszawa Centralna",
    to: "Warszawa Wschodnia",
    startsAt: "2027-06-06T10:00:00.000Z", // 12:00 w Warszawie
    arrivesAt: "2027-06-06T10:07:00.000Z",
    wagons: WAGONS,
    seats: seatsFor(WAGONS),
  },
];
