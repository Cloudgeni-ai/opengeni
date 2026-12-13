// Raw SQL row reads for packages that own their own tables (the Postgres
// orchestrator). Kept off the root barrel, which exposes only typed accessors.
export { rawRows } from "./database";
