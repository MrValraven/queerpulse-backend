import { setupTestEnv } from './db-safety';

// `setupFiles` runs in every worker BEFORE the test framework and before any
// e2e spec (and therefore before AppModule / TypeORM is imported). This both
// loads the test environment into `process.env` for that worker and re-asserts
// the DB is a test DB, so the guard holds even if a worker is spawned with an
// unexpected environment. globalSetup gives the fast up-front failure; this
// makes the guarantee per-worker.
setupTestEnv();

// Cinema is launched, so boot requires all five Mux variables. The e2e suite
// never calls Mux; these placeholders only satisfy env validation. They apply
// only when the variable is absent, and the Cinema suite assigns its own
// MUX_WEBHOOK_SECRET at the top of its spec file, which overrides the placeholder.
process.env.MUX_TOKEN_ID ??= 'e2e-mux-token-id';
process.env.MUX_TOKEN_SECRET ??= 'e2e-mux-token-secret';
process.env.MUX_WEBHOOK_SECRET ??= 'e2e-mux-webhook-secret';
process.env.MUX_SIGNING_KEY_ID ??= 'e2e-mux-signing-key-id';
process.env.MUX_SIGNING_PRIVATE_KEY ??= 'e2e-mux-signing-private-key';
