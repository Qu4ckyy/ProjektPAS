// [E5] Nowy klucz API partnera (CONTRACT.md D34). Właściciel: Kamil (szkielet: Mateusz).
// Użycie: npm run partner:key -- partner-a "Partner A"   (czyta .env.local; MONGODB_URI decyduje o bazie)
//         npm run partner:key -- partner-a --disable    (wyłącza partnera: jego klucz dostaje 401, dane zostają)
// Wypisuje klucz JEDEN raz — w bazie zostaje tylko SHA-256 i 4 ostatnie znaki. Ponowne uruchomienie
// dla tego samego partnera daje nowy klucz, a stary przestaje działać od razu.
// Klucza nie wklejaj do repo, czatu z agentem ani logów — przekaż go partnerowi prywatnie.
import { randomBytes } from "node:crypto";
import { config } from "dotenv";
import { closeDb, getDb, PARTNERS_COLLECTION } from "../src/lib/db";
import { hashApiKey } from "../src/lib/partnerAuth";
import type { Partner } from "../src/lib/types";

config({ path: ".env.local", quiet: true });

const PARTNER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Wyłączenie partnera (np. wyciekł klucz): klucz od razu dostaje 401 (D34), rezerwacje i webhooki zostają. */
async function disable(partnerId: string) {
  const db = await getDb();
  const result = await db
    .collection<Partner>(PARTNERS_COLLECTION)
    .updateOne({ _id: partnerId }, { $set: { active: false, rotatedAt: new Date() } });
  if (result.matchedCount === 0) {
    console.error(`Baza: ${db.databaseName} — nie ma partnera ${partnerId}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Baza: ${db.databaseName}, partner: ${partnerId} wyłączony — jego klucz dostaje 401. Nowy klucz włącza go z powrotem.`);
}

async function main() {
  const [partnerId, name] = process.argv.slice(2);
  if (partnerId && name === "--disable") {
    if (!PARTNER_ID_PATTERN.test(partnerId)) {
      console.error("partnerId: małe litery, cyfry, „-”.");
      process.exitCode = 1;
      return;
    }
    return disable(partnerId);
  }
  if (!partnerId || !PARTNER_ID_PATTERN.test(partnerId) || !name?.trim()) {
    console.error('Użycie: npm run partner:key -- <partnerId> "<nazwa>"   (partnerId: małe litery, cyfry, „-”)');
    console.error("        npm run partner:key -- <partnerId> --disable");
    process.exitCode = 1;
    return;
  }
  const key = `knd_test_${randomBytes(16).toString("hex")}`;
  const now = new Date();
  const db = await getDb();
  const partners = db.collection<Partner>(PARTNERS_COLLECTION);
  const existing = await partners.findOne({ _id: partnerId }, { projection: { _id: 1 } });
  await partners.updateOne(
    { _id: partnerId },
    {
      $set: {
        name: name.trim(),
        keyHash: hashApiKey(key),
        keyLast4: key.slice(-4),
        active: true,
        ...(existing ? { rotatedAt: now } : {}),
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );
  console.log(
    `Baza: ${db.databaseName}, partner: ${partnerId} (${existing ? "nowy klucz, stary już nie działa" : "nowy partner"})`,
  );
  console.log("Klucz (pokazany jeden raz — zapisz go teraz):");
  console.log(key);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
