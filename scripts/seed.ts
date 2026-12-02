// Idempotentny seed kursów do kolekcji events. Nie rusza kolekcji reservations.
// [E4] Po upsertach usuwa kursy spoza listy (D32: grudniowe kursy z Etapów I–III → czerwiec 2027).
// Użycie: npm run seed (czyta .env.local)
import { config } from "dotenv";
import { sampleEvents } from "../src/data/events";
import { closeDb, getDb } from "../src/lib/db";
import { EVENTS_COLLECTION } from "../src/lib/events";
import type { TrainEvent } from "../src/lib/types";

config({ path: ".env.local", quiet: true });

async function main() {
  const db = await getDb();
  console.log(`Baza: ${db.databaseName}, kolekcja: ${EVENTS_COLLECTION}`);

  const events = db.collection<TrainEvent>(EVENTS_COLLECTION);
  for (const event of sampleEvents) {
    const result = await events.replaceOne({ _id: event._id }, event, { upsert: true });
    const action = result.upsertedCount ? "dodany" : result.modifiedCount ? "zaktualizowany" : "bez zmian";
    console.log(`  ${event._id}: ${action}`);
  }

  // [E4] Kursy, których nie ma już w src/data/events.ts — np. grudniowe _id sprzed D32.
  const keep = sampleEvents.map((event) => event._id);
  const stale = await events.find({ _id: { $nin: keep } }, { projection: { _id: 1 } }).toArray();
  if (stale.length > 0) {
    await events.deleteMany({ _id: { $in: stale.map((event) => event._id) } });
    for (const { _id } of stale) console.log(`  ${_id}: usunięty (nie ma go na liście)`);
  }
  console.log(`Gotowe: ${sampleEvents.length} kursy, usunięte: ${stale.length}.`);
}

main()
  .catch((err) => {
    console.error("Seed nie powiódł się:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(closeDb);
