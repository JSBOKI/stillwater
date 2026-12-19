import { closeDb, initDb } from "../server/db.js";

if (!process.env.DATABASE_URL?.trim()) {
  console.log("No DATABASE_URL set. Schema is applied to local SQLite when the server starts.");
} else {
  await initDb();
  await closeDb();
  console.log("Applied Stillwater migrations to DATABASE_URL.");
}
